/** `fly watch`: replay a program's live transactions (mainnet or devnet) against a candidate build as they confirm. */
import { resolve } from "node:path";
import { getAddressEncoder, isAddress } from "@solana/kit";
import { Rpc, RpcError, mapLimit } from "./rpc.js";
import { ArchiveState, LatestState, type RawAccount, SnapshotState, toRaw } from "./state.js";
import { type BlockTx, type EpochSchedule, LOADER_UPGRADEABLE, captureFixture, epochOf, epochStartTime, upgradeableProgramDataAddress } from "./capture.js";
import { fixturePath, saveFixture, tokenAmount, tokenBalances } from "./fixture.js";
import { LiveEngine, type ReadyTx } from "./live.js";
import { type LiveSource, displayEndpoint, yellowstoneSource } from "./yellowstone.js";
import { type Build, type Logger, type RunOutput, buildFromFile, checkCluster, evaluateFixture, settings } from "./runner.js";
import { type Cluster, envKey } from "./cluster.js";
import { type TxComparison } from "./compare.js";
import { type RunContext, rowStatus, summarize, writeReports } from "./report.js";

export type Keep = "breaking" | "changed" | "all" | "none";

export interface WatchOptions {
  program: string;
  candidate?: string;
  baseline?: string;
  /** Only transactions that also touch all of these accounts (a pool, say). */
  accounts?: string[];
  includeFailed?: boolean;
  /** Stop after this many replayed transactions. */
  maxTx?: number;
  /** Stop after this many seconds. */
  duration?: number;
  /** Which replays to save as fixtures for `fly replay`. */
  keep?: Keep;
  maxAccounts?: number;
  grpc?: string;
  rpc?: string;
  cluster?: Cluster;
  fixturesDir?: string;
  outDir?: string;
  signal?: AbortSignal;
  /** Called after each replay, for live output. */
  onResult?: (r: TxComparison, saved: string | null) => void;
  /** Test hooks: replace the network. */
  deps?: Partial<WatchDeps>;
}

export interface Seed {
  slot: number;
  accounts: Map<string, RawAccount | null>;
}

export interface WatchDeps {
  source: LiveSource;
  /** Read accounts at `processed` as of at least `minSlot`; may return several chunks at different slots. */
  seed(addresses: string[], minSlot: number, signal?: AbortSignal): Promise<Seed[]>;
  /** State for accounts the stream can't vouch for yet: "archive" = end of slot − 1, "latest" = now. */
  fallback: { kind: "archive" | "latest"; describe: string; get(addresses: string[], slot: number, signal?: AbortSignal): Promise<Map<string, RawAccount | null>> };
  epochSchedule: EpochSchedule;
  epochStart(slot: number): Promise<number | null>;
}

export const MAX_WATCH_TX = 500;
const QUEUE_LIMIT = 64;
const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const WSOL = "So11111111111111111111111111111111111111112";
const ALT_PROGRAM = "AddressLookupTab1e1111111111111111111111111";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** getMultipleAccounts at processed, not older than minSlot (retried until the node catches up). */
export function rpcSeeder(rpc: Rpc) {
  return async (addresses: string[], minSlot: number, signal?: AbortSignal): Promise<Seed[]> => {
    const chunks: string[][] = [];
    for (let i = 0; i < addresses.length; i += 100) chunks.push(addresses.slice(i, i + 100));
    return mapLimit(chunks, 4, async (chunk) => {
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await rpc.call(
            "getMultipleAccounts",
            [chunk, { encoding: "base64", commitment: "processed", minContextSlot: minSlot }],
            3,
            120_000,
            { signal },
          );
          if (!Array.isArray(res?.value) || res.value.length !== chunk.length) throw new Error("Incomplete RPC account response");
          return { slot: Number(res.context.slot), accounts: new Map(chunk.map((a, i) => [a, toRaw(res.value[i])])) };
        } catch (e) {
          // -32016: the RPC node is behind the gRPC stream. Wait for it.
          if (!(e instanceof RpcError && e.code === -32016) || attempt >= 10) throw e;
          await sleep(400);
        }
      }
    });
  };
}

/** A classic SPL token account rebuilt from the transaction's recorded pre-balance (the account is closed now). */
function synthesizeTokenAccount(mint: string, owner: string, amount: bigint, lamports: bigint, enc: (a: string) => Uint8Array): RawAccount {
  const d = Buffer.alloc(165);
  Buffer.from(enc(mint)).copy(d, 0);
  Buffer.from(enc(owner)).copy(d, 32);
  d.writeBigUInt64LE(amount, 64);
  d[108] = 1; // initialized
  if (mint === WSOL) {
    d.writeUInt32LE(1, 109); // is_native: Some(rent reserve)
    d.writeBigUInt64LE(lamports - amount, 113);
  }
  return { lamports, owner: TOKEN, executable: false, data: new Uint8Array(d), rentEpoch: 0n };
}

/**
 * Accounts read from current state hold the transaction's result, not its input. Undo what the
 * transaction's own metadata lets us undo: lamports, token amounts, accounts it created or closed.
 * Returns null when an account the transaction wrote can't be rebuilt that way.
 */
export function rebuildFromLatest(
  tx: BlockTx,
  latest: Map<string, RawAccount | null>,
  enc: (a: string) => Uint8Array,
): { accounts: Map<string, RawAccount | null>; unresolved: string[] } {
  const out = new Map<string, RawAccount | null>();
  const unresolved: string[] = [];
  const pre = tokenBalances(tx.accountKeys, tx.meta.preTokenBalances ?? []);
  for (const [addr, v] of latest) {
    const i = tx.accountKeys.indexOf(addr);
    const preLamports = i >= 0 ? BigInt(tx.meta.preBalances[i]) : null;
    if (preLamports === 0n) {
      out.set(addr, null); // created by this transaction
      continue;
    }
    const written = i >= 0 && tx.writable[i];
    if (!written && v && (v.executable || v.owner === LOADER_UPGRADEABLE || v.owner === ALT_PROGRAM)) {
      // Program code and lookup tables: this transaction can't change them, and later ones rarely do.
      out.set(addr, preLamports === null ? v : { ...v, lamports: preLamports });
      continue;
    }
    // Anything else may have been changed since, by this transaction or a later one. Only data the
    // transaction's metadata fully describes can be rebuilt: wallets and token balances.
    if (v && v.owner === SYSTEM && v.data.length === 0 && preLamports !== null) {
      out.set(addr, { ...v, lamports: preLamports! });
      continue;
    }
    const b = preLamports === null ? undefined : pre.find((t) => t.address === addr);
    if (b && v && tokenAmount(v, b) !== null) {
      const data = Buffer.from(v.data);
      data.writeBigUInt64LE(BigInt(b.amount), 64);
      out.set(addr, { ...v, lamports: preLamports!, data: new Uint8Array(data) });
      continue;
    }
    if (b && !v && b.program === TOKEN) {
      out.set(addr, synthesizeTokenAccount(b.mint, b.owner, BigInt(b.amount), preLamports!, enc));
      continue;
    }
    unresolved.push(addr);
  }
  return { accounts: out, unresolved };
}

function shouldKeep(keep: Keep, r: TxComparison): boolean {
  if (keep === "none") return false;
  if (keep === "all") return true;
  const v = r.diff?.verdict;
  if (keep === "breaking") return v === "BREAKING";
  return r.fidelity.verdict === "DIVERGED" || (v !== undefined && v !== "IDENTICAL");
}

async function defaultDeps(o: WatchOptions, log: Logger): Promise<WatchDeps> {
  {
    const s = settings({ rpc: o.rpc, cluster: o.cluster });
    const url = o.grpc || s.grpcUrl;
    if (!url) {
      const on = s.cluster === "mainnet" ? "" : ` on ${s.cluster}`;
      throw new Error(
        `fly watch needs a Yellowstone gRPC endpoint${on}. Add ${envKey(s.cluster, "GRPC_URL")} (and ${envKey(s.cluster, "GRPC_TOKEN")} if your provider uses an x-token) to ~/.config/fly/env. Providers include Triton One, Helius LaserStream, QuickNode and Shyft.`,
      );
    }
    const rpc = new Rpc(s.rpcUrl);
    await checkCluster(rpc, s.cluster, log, o.signal);
    if (s.cluster !== "mainnet") log("info", `${s.cluster}: seeding accounts from ${rpc.displayUrl}`);
    const es: any = await rpc.call("getEpochSchedule", [], 5, 60_000, { signal: o.signal });
    const epochSchedule: EpochSchedule = { slotsPerEpoch: es.slotsPerEpoch, firstNormalEpoch: es.firstNormalEpoch, firstNormalSlot: es.firstNormalSlot };
    const starts = new Map<number, Promise<number | null>>();
    const archive = s.archiveUrl ? new Rpc(s.archiveUrl, "archive") : null;
    if (!archive) log("info", "no archive configured: accounts first seen mid-stream are rebuilt from current state and the transaction's own balances");
    return {
      source: await yellowstoneSource({ url, token: s.grpcToken, program: o.program, accountRequired: o.accounts, includeFailed: o.includeFailed }),
      seed: rpcSeeder(rpc),
      fallback: archive
        ? { kind: "archive", describe: `archive ${archive.displayUrl}`, get: (a, slot, signal) => new ArchiveState(archive).getAccounts(a, slot, signal) }
        : { kind: "latest", describe: `current state at ${rpc.displayUrl}`, get: (a, slot, signal) => new LatestState(rpc).getAccounts(a, slot, signal) },
      epochSchedule,
      epochStart: (slot) => {
        const epoch = epochOf(slot, epochSchedule);
        let p = starts.get(epoch);
        if (!p) starts.set(epoch, (p = epochStartTime(rpc, slot, epochSchedule, o.signal)));
        return p;
      },
    };
  }
}

export async function runWatch(o: WatchOptions, log: Logger): Promise<RunOutput> {
  if (!isAddress(o.program)) throw new Error(`Not a valid program id: ${o.program}`);
  for (const a of o.accounts ?? []) if (!isAddress(a)) throw new Error(`Not a valid account: ${a}`);
  const maxTx = o.maxTx ?? 25;
  if (!Number.isSafeInteger(maxTx) || maxTx < 1 || maxTx > MAX_WATCH_TX) throw new Error(`--max-tx must be an integer from 1 to ${MAX_WATCH_TX}`);
  if (o.duration !== undefined && !(Number.isFinite(o.duration) && o.duration > 0)) throw new Error("--duration must be a positive number of seconds");
  const keep = o.keep ?? "changed";
  const cluster = settings({ rpc: o.rpc, cluster: o.cluster }).cluster;
  const candidate: Build | null = buildFromFile(o.candidate, "--candidate");
  const baseline: Build | null = buildFromFile(o.baseline, "--baseline");
  const fixturesDir = resolve(o.fixturesDir ?? ".fly/fixtures");
  const startedAt = new Date();

  const d = o.deps ?? {};
  const complete = d.source && d.seed && d.fallback && d.epochSchedule && d.epochStart;
  const base = { ...(complete ? {} : await defaultDeps(o, log)), ...d } as WatchDeps;
  const { source, fallback } = base;
  const addrEnc = getAddressEncoder();
  const enc = (a: string) => addrEnc.encode(a as any) as Uint8Array;

  const results: TxComparison[] = [];
  const skipped: RunContext["skipped"] = [];
  const counts = { warming: 0, backlog: 0, seen: 0 };
  let lastSlot = 0;
  let fatal: Error | null = null;
  let finished!: () => void;
  const done = new Promise<void>((r) => (finished = r));
  const stop = () => finished();

  // --- seeding: subscribe to new accounts, then read them once over RPC -----------------------------
  let toSeed = new Set<string>();
  let seeding = false;
  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();
  const later = (fn: () => void, ms: number) => {
    if (stopped) return;
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };
  const flushSeeds = async () => {
    if (stopped || seeding || !toSeed.size) return;
    seeding = true;
    const batch = [...toSeed];
    toSeed = new Set();
    try {
      await source.track(engine.trackedAddresses);
      const chunks = await base.seed(batch, engine.highestSeen, o.signal);
      for (const c of chunks) engine.seeded(c.slot, c.accounts);
    } catch (e) {
      if (stopped || o.signal?.aborted) return;
      log("warn", `could not seed ${batch.length} account(s): ${(e as Error).message}; retrying`);
      for (const a of batch) toSeed.add(a);
      await sleep(1000);
    } finally {
      seeding = false;
      if (toSeed.size) later(flushSeeds, 0);
    }
  };

  // --- replay queue -------------------------------------------------------------------------------
  const queue: ReadyTx[] = [];
  let working = false;
  const work = async () => {
    if (working) return;
    working = true;
    try {
      while (queue.length && results.length < maxTx && !o.signal?.aborted) {
        await replay(queue.shift()!);
        await new Promise((r) => setImmediate(r)); // let the stream drain between replays
      }
    } finally {
      working = false;
    }
    if (results.length >= maxTx) stop();
  };

  const replay = async (ready: ReadyTx) => {
    const { tx, slot } = ready;
    const short = `${tx.signature.slice(0, 16)}…`;
    try {
      const accounts = new Map(ready.exact);
      const notes: string[] = [];
      let missing = ready.missing;
      for (let round = 0; missing.length && round < 2; round++) {
        const fetched = await fallback.get(missing, slot, o.signal);
        let filled = fetched;
        if (fallback.kind === "latest") {
          const rebuilt = rebuildFromLatest(tx, fetched, enc);
          if (rebuilt.unresolved.length) {
            counts.warming++;
            log("step", `slot ${slot}: ${short} skipped while warming up (${rebuilt.unresolved.length} account(s) not tracked yet)`);
            return;
          }
          filled = rebuilt.accounts;
        }
        for (const [a, v] of filled) accounts.set(a, v);
        notes.push(
          fallback.kind === "archive"
            ? `${missing.length} account(s) were not tracked by the stream yet and come from the archive as of slot ${slot - 1}; earlier transactions in this slot are not applied to them.`
            : `${missing.length} account(s) were not tracked by the stream yet; they come from current state, with lamports and token amounts reset from this transaction's recorded pre-balances.`,
        );
        // Program accounts point at ProgramData, which capture reads next.
        missing = programDataMissing(accounts);
      }
      const exactCount = ready.exact.size;
      const state = new SnapshotState(
        accounts,
        `${source.describe}: state just before the transaction (${exactCount} of ${accounts.size} accounts from the stream${accounts.size > exactCount ? `, the rest from ${fallback.describe}` : ""})`,
        notes,
      );
      const { path, fx } = await captureFixture({
        program: o.program,
        block: { slot, blockTime: ready.blockTime, totalTxs: 0, matched: [], skipped: [] },
        tx,
        cluster,
        state,
        epochSchedule: base.epochSchedule,
        epochStartTimestamp: await base.epochStart(slot),
        fixturesDir,
        save: false,
        signal: o.signal,
      });
      const r = evaluateFixture(fx, resolve(path, ".."), path, baseline, candidate);
      let saved: string | null = null;
      if (shouldKeep(keep, r)) {
        saveFixture(fixturePath(fixturesDir, fx), fx);
        saved = path;
      }
      results.push(r);
      lastSlot = Math.max(lastSlot, slot);
      const { comparison } = rowStatus(r);
      log("info", `slot ${slot}: ${short} fidelity ${r.fidelity.verdict}${comparison ? `, verdict ${comparison}` : ""}${saved ? " (saved)" : ""}`);
      o.onResult?.(r, saved);
    } catch (e) {
      if (o.signal?.aborted) return;
      skipped.push({ slot, incomplete: true, signature: tx.signature, reason: (e as Error).message });
      log("warn", `slot ${slot}: ${short} ${(e as Error).message}`);
    }
  };

  const engine = new LiveEngine({
    program: o.program,
    includeFailed: o.includeFailed,
    maxAccounts: o.maxAccounts ?? 5000,
    onTrack: (addrs) => {
      for (const a of addrs) toSeed.add(a);
      later(flushSeeds, 300); // each batch opens a new subscription, so gather a few

    },
    onSkip: (s) => {
      if (skipped.length < 200) skipped.push(s);
    },
    onReady: (ready) => {
      counts.seen++;
      if (results.length + queue.length >= maxTx) return;
      if (queue.length >= QUEUE_LIMIT) {
        counts.backlog++;
        return;
      }
      queue.push(ready);
      void work();
    },
  });

  // --- stream -------------------------------------------------------------------------------------
  const onAbort = () => stop();
  o.signal?.addEventListener("abort", onAbort);
  const timer = o.duration ? setTimeout(stop, o.duration * 1000) : null;
  const status = setInterval(() => {
    log("step", `watching ${o.program.slice(0, 8)}…: slot ${engine.lastProcessed}, ${results.length}/${maxTx} replayed, ${engine.trackedCount} accounts tracked, ${counts.warming} warming up`);
  }, 2000);
  try {
    log("info", `streaming from ${source.describe}`);
    log("info", `state: rebuilt just before each transaction; accounts not tracked yet come from ${fallback.describe}`);
    await source.start({
      onEvent: (e) => engine.handle(e),
      onReset: (reason) => {
        log("warn", `gRPC stream reconnected (${reason}); re-reading tracked accounts`);
        for (const a of engine.reset()) toSeed.add(a);
        void flushSeeds();
      },
      onFatal: (e) => {
        fatal = e;
        stop();
      },
    });
    await done;
    // Let a replay already in progress finish.
    while (working) await sleep(50);
  } finally {
    stopped = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    source.close();
    clearInterval(status);
    if (timer) clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
  if (fatal && !results.length) throw fatal;
  if (fatal) skipped.push({ slot: lastSlot, incomplete: true, reason: (fatal as Error).message });

  if (counts.warming) skipped.push({ slot: lastSlot, reason: `${counts.warming} transaction(s) skipped while the stream warmed up: they wrote accounts Fly had not tracked yet` });
  if (counts.backlog) skipped.push({ slot: lastSlot, reason: `${counts.backlog} transaction(s) dropped because replays fell behind the stream` });
  const ctx: RunContext = {
    cluster,
    program: o.program,
    slots: [...new Set(results.map((r) => r.slot))],
    baselineLabel: baseline?.label ?? "build running on chain at each transaction",
    candidateLabel: candidate?.label ?? null,
    stateSource: `live ${source.describe}, state rebuilt just before each transaction`,
    skipped,
    startedAt,
  };
  const report = writeReports(resolve(o.outDir ?? "reports"), ctx, results);
  return { ctx, results, summary: summarize(results, ctx), report };
}

/** ProgramData accounts of upgradeable programs in the snapshot that it doesn't hold yet. */
function programDataMissing(accounts: Map<string, RawAccount | null>): string[] {
  const out = new Set<string>();
  for (const v of accounts.values()) {
    const pd = v && v.executable && v.owner === LOADER_UPGRADEABLE ? upgradeableProgramDataAddress(v) : null;
    if (pd && !accounts.has(pd)) out.add(pd);
  }
  return [...out];
}
