/** The pipeline shared by the CLI and the web UI: capture → run baseline & candidate → compare → report. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { isAddress } from "@solana/kit";
import { Rpc, mapLimit } from "./rpc.js";
import { type Cluster, GENESIS, PUBLIC_RPC, envKey, parseCluster } from "./cluster.js";
import { ArchiveState, LatestState, type StateProvider } from "./state.js";
import { type EpochSchedule, captureFixture, epochOf, epochStartTime, fetchBlock } from "./capture.js";
import { type Fixture, loadFixture, sha256 } from "./fixture.js";
import { baselineElf, runFixture } from "./simulate.js";
import { type TxComparison, compare } from "./compare.js";
import { type RunContext, type ScenarioInfo, rowStatus, summarize, writeReports } from "./report.js";
import { type MarketEvent, type Rank, liquidityEvents, poolInfo, selectEvents, toMarketEvent, usd } from "./coingecko.js";

export { CLUSTERS, type Cluster, PUBLIC_RPC, envKey, parseCluster } from "./cluster.js";

export type Logger = (level: "info" | "warn" | "step", msg: string) => void;

const ALLOWED_ENV_KEY = /^(?:FLY_[A-Z0-9_]+|ALCHEMY_API_KEY|COINGECKO_API_KEY)$/;

/** Load keys from a file outside the project: $FLY_ENV_FILE or ~/.config/fly/env. Real env vars win. */
export function loadUserEnv() {
  const file = process.env.FLY_ENV_FILE ?? join(homedir(), ".config", "fly", "env");
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    const [, key, rawVal] = m;
    if (!ALLOWED_ENV_KEY.test(key) || process.env[key] !== undefined) continue;
    const trimmed = rawVal.trim();
    const quoted = trimmed.match(/^"([^"]*)"(?:\s+#.*)?$/) ?? trimmed.match(/^'([^']*)'(?:\s+#.*)?$/);
    const val = quoted ? quoted[1] : trimmed.replace(/\s+#.*$/, "").trim();
    process.env[key] = val;
  }
}

export interface Settings {
  cluster: Cluster;
  rpcUrl: string;
  archiveUrl: string | null;
  coingeckoKey: string | null;
  /** Yellowstone gRPC endpoint for `fly watch`, and its x-token if the provider uses one. */
  grpcUrl: string | null;
  grpcToken: string | null;
}

/**
 * Endpoints for one cluster. Each cluster has its own keys (FLY_RPC_URL vs FLY_DEVNET_RPC_URL), so a
 * mainnet endpoint is never used for a devnet run. ALCHEMY_API_KEY only derives the mainnet archive.
 */
export function settings(overrides: { rpc?: string; cluster?: Cluster } = {}): Settings {
  const cluster = overrides.cluster ?? parseCluster(process.env.FLY_CLUSTER, "FLY_CLUSTER") ?? "mainnet";
  const env = (name: string) => process.env[envKey(cluster, name)] || null;
  const alchemy = cluster === "mainnet" ? process.env.ALCHEMY_API_KEY : undefined;
  return {
    cluster,
    rpcUrl: overrides.rpc || env("RPC_URL") || PUBLIC_RPC[cluster],
    archiveUrl: env("ARCHIVE_URL") || (alchemy ? `https://solana-mainnet.g.alchemy.com/v2/${alchemy}` : null),
    coingeckoKey: process.env.COINGECKO_API_KEY || null,
    grpcUrl: env("GRPC_URL"),
    grpcToken: env("GRPC_TOKEN"),
  };
}

/** Refuse to run when the RPC serves a different cluster than requested (e.g. a mainnet URL on a devnet run). */
export async function checkCluster(rpc: Rpc, cluster: Cluster, log: Logger, signal?: AbortSignal): Promise<void> {
  let hash: string;
  try {
    hash = await rpc.call<string>("getGenesisHash", [], 3, 30_000, { signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    log("warn", `could not confirm that ${rpc.displayUrl} is on ${cluster}: ${(e as Error).message}`);
    return;
  }
  const actual = GENESIS[hash];
  if (actual === cluster) return;
  if (!actual) {
    log("warn", `${rpc.displayUrl} is not a known mainnet or devnet RPC (genesis ${hash.slice(0, 8)}…); results are labelled ${cluster}`);
    return;
  }
  throw new Error(
    `${rpc.displayUrl} is a ${actual} RPC, but this run is for ${cluster}. ` +
      (cluster === "mainnet" ? "Pass --rpc, set FLY_RPC_URL to a mainnet RPC, or use --cluster " + actual + "." : `Set ${envKey(cluster, "RPC_URL")} to a ${cluster} RPC or pass --rpc.`),
  );
}

export type StateMode = "auto" | "archive" | "latest";

export function stateProvider(mode: StateMode, s: Settings, log: Logger): StateProvider {
  if (mode === "archive" || (mode === "auto" && s.archiveUrl)) {
    if (!s.archiveUrl) {
    throw new Error(
      s.cluster === "mainnet"
        ? "--state archive needs ALCHEMY_API_KEY or FLY_ARCHIVE_URL (see .env.example)"
        : `--state archive on ${s.cluster} needs ${envKey(s.cluster, "ARCHIVE_URL")} (an RPC that serves historical getAccountInfo)`,
    );
  }
    return new ArchiveState(new Rpc(s.archiveUrl, "archive"));
  }
  if (mode === "auto") {
    const key = s.cluster === "mainnet" ? "ALCHEMY_API_KEY" : envKey(s.cluster, "ARCHIVE_URL");
    log("warn", `No archive provider configured: using LATEST account state. Results are approximate; set ${key} for historical state.`);
  }
  return new LatestState(new Rpc(s.rpcUrl, "rpc"));
}

export const MAX_ELF_BYTES = 20 * 1024 * 1024;

export function isSolanaElf(b: Uint8Array): boolean {
  if (b.length < 64) return false;
  if (b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46) return false;
  if (b[4] !== 2 || b[5] !== 1) return false;
  const machine = b[18] | (b[19] << 8);
  return machine === 247 || machine === 263;
}

export function readElf(path: string, what: string): Uint8Array {
  const p = resolve(path);
  if (!existsSync(p)) throw new Error(`${what}: ${path} not found`);
  if (statSync(p).size > MAX_ELF_BYTES) throw new Error(`${what}: ${path} exceeds ${MAX_ELF_BYTES} byte limit`);
  const b = new Uint8Array(readFileSync(p));
  if (!isSolanaElf(b)) throw new Error(`${what}: ${path} is not a valid 64-bit sBPF ELF (.so) file`);
  return b;
}

function toSlot(text: string): number {
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Slot out of range: ${text}`);
  return n;
}

export function parseSlots(input: string | string[]): number[] {
  const parts = (Array.isArray(input) ? input : [input]).flatMap((s) => s.split(/[\s,]+/)).filter(Boolean);
  const out = new Set<number>();
  const add = (s: number) => {
    out.add(s);
    if (out.size > 50) throw new Error("Too many slots: at most 50 slots per run");
  };
  for (const p of parts) {
    const range = p.match(/^(\d+)-(\d+)$/);
    if (range) {
      const [a, b] = [toSlot(range[1]), toSlot(range[2])];
      if (b < a || b - a + 1 > 50) throw new Error(`Slot range ${p}: must be ascending and at most 50 slots`);
      for (let s = a; s <= b; s++) add(s);
    } else if (/^\d+$/.test(p)) add(toSlot(p));
    else throw new Error(`Not a slot number: ${p}`);
  }
  if (!out.size) throw new Error("Give at least one slot");
  return [...out];
}

export interface Build {
  label: string;
  elf: Uint8Array;
}

export function buildFromFile(path: string | undefined, what: string): Build | null {
  if (!path) return null;
  const elf = readElf(path, what);
  return { label: `${basename(path)} (sha256 ${sha256(elf).slice(0, 12)}…)`, elf };
}

/** Run baseline (+ candidate) for one fixture and compare. */
export function evaluateFixture(fx: Fixture, fixtureDir: string, fixtureFile: string, baseline: Build | null, candidate: Build | null): TxComparison {
  const baseElf = baseline?.elf ?? baselineElf(fx, fixtureDir);
  const base = runFixture(fx, fixtureDir, baseElf, "baseline");
  const cand = candidate ? runFixture(fx, fixtureDir, candidate.elf, "candidate") : null;
  return compare(fx, fixtureFile, base, cand);
}

export interface TestOptions {
  program: string;
  slots: number[];
  signatures?: string[];
  candidate?: string;
  baseline?: string;
  maxTx?: number;
  includeFailed?: boolean;
  state?: StateMode;
  rpc?: string;
  cluster?: Cluster;
  fixturesDir?: string;
  outDir?: string;
  signal?: AbortSignal;
}

export interface RunOutput {
  ctx: RunContext;
  results: TxComparison[];
  summary: ReturnType<typeof summarize>;
  report: { dir: string; md: string; json: string };
}

/** One block to test: either up to maxTx program transactions, or exactly the listed signatures. */
interface Target {
  slot: number;
  signatures?: string[];
  /** CoinGecko events per signature, attached to the fixture and the report row. */
  market?: Map<string, MarketEvent[]>;
}

interface CoreOptions {
  program: string;
  targets: Target[];
  candidate?: string;
  baseline?: string;
  maxTx: number;
  includeFailed?: boolean;
  state?: StateMode;
  rpc?: string;
  cluster?: Cluster;
  fixturesDir?: string;
  outDir?: string;
  scenario?: ScenarioInfo;
  signal?: AbortSignal;
}

async function runTargets(opts: CoreOptions, log: Logger): Promise<RunOutput> {
  if (!isAddress(opts.program)) throw new Error(`Not a valid program id: ${opts.program}`);
  if (!opts.targets.length) throw new Error("Nothing to test");
  const s = settings({ rpc: opts.rpc, cluster: opts.cluster });
  const rpc = new Rpc(s.rpcUrl);
  const candidate = buildFromFile(opts.candidate, "--candidate");
  const baseline = buildFromFile(opts.baseline, "--baseline");
  await checkCluster(rpc, s.cluster, log, opts.signal);
  const state = stateProvider(opts.state ?? "auto", s, log);
  const fixturesDir = resolve(opts.fixturesDir ?? ".fly/fixtures");
  const startedAt = new Date();
  const slots = opts.targets.map((t) => t.slot);

  log("info", `${s.cluster === "mainnet" ? "" : `${s.cluster}: `}blocks from ${rpc.displayUrl}`);
  log("info", `state: ${state.describe(slots[0])}`);
  const es: any = await rpc.call("getEpochSchedule", [], 5, 60_000, { signal: opts.signal });
  const epochSchedule: EpochSchedule = { slotsPerEpoch: es.slotsPerEpoch, firstNormalEpoch: es.firstNormalEpoch, firstNormalSlot: es.firstNormalSlot };

  const epochStarts = new Map<number, Promise<number | null>>();
  const getEpochStart = (slot: number) => {
    const epoch = epochOf(slot, epochSchedule);
    let p = epochStarts.get(epoch);
    if (!p) {
      p = epochStartTime(rpc, slot, epochSchedule, opts.signal);
      epochStarts.set(epoch, p);
    }
    return p;
  };
  const requested = new Map<string, number>();
  for (const { slot, signatures } of opts.targets) {
    for (const sig of signatures ?? []) requested.set(sig, slot);
  }

  const perTarget = await mapLimit(opts.targets, 3, async ({ slot, signatures, market }) => {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("Aborted");
    const tResults: TxComparison[] = [];
    const tSkipped: RunContext["skipped"] = [];
    const tLocated: string[] = [];
    log("step", `slot ${slot}: fetching block`);
    let block;
    try {
      block = await fetchBlock(rpc, slot, opts.program, { signatures, includeFailed: opts.includeFailed, signal: opts.signal });
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      for (const sig of signatures?.length ? signatures : [undefined]) {
        if (sig) tLocated.push(sig); // already accounted for by the RPC error
        tSkipped.push({ slot, incomplete: true, signature: sig, reason: (e as Error).message });
      }
      log("warn", `slot ${slot}: ${(e as Error).message}`);
      return { results: tResults, skipped: tSkipped, located: tLocated };
    }
    for (const k of block.skipped) tSkipped.push({ slot, ...(signatures?.length ? { incomplete: true } : {}), ...k });
    const picked = signatures?.length ? block.matched : block.matched.slice(0, opts.maxTx);
    log("info", `slot ${slot}: ${block.totalTxs} txs in block, ${block.matched.length} ${signatures?.length ? "requested" : "call the program"}, testing ${picked.length}`);
    if (signatures?.length) {
      // A signature may belong to any one of the requested manual slots.
      for (const tx of [...block.matched, ...block.skipped]) tLocated.push(tx.signature);
    } else {
      if (block.matched.length > picked.length) {
        tSkipped.push({ slot, reason: `${block.matched.length - picked.length} more matching tx(s) not tested (raise --max-tx)` });
      }
      if (!picked.length) tSkipped.push({ slot, reason: "no testable transaction for this program in the block" });
    }

    for (const tx of picked) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("Aborted");
      log("step", `slot ${slot}: ${tx.signature.slice(0, 16)}… snapshot ${tx.accountKeys.length} accounts`);
      try {
        const epochStartTimestamp = await getEpochStart(slot);
        const { path, fx } = await captureFixture({
          program: opts.program,
          block,
          tx,
          state,
          epochSchedule,
          epochStartTimestamp,
          markets: market?.get(tx.signature),
          historyRpc: rpc,
          cluster: s.cluster,
          fixturesDir,
          signal: opts.signal,
        });
        log("step", `slot ${slot}: ${tx.signature.slice(0, 16)}… replaying`);
        const r = evaluateFixture(fx, resolve(path, ".."), path, baseline, candidate);
        tResults.push(r);
        const { comparison } = rowStatus(r);
        log("info", `slot ${slot}: ${tx.signature.slice(0, 16)}… fidelity ${r.fidelity.verdict}${comparison ? `, verdict ${comparison}` : ""}`);
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        tSkipped.push({ slot, incomplete: true, signature: tx.signature, reason: (e as Error).message });
        log("warn", `slot ${slot}: ${tx.signature.slice(0, 16)}… ${(e as Error).message}`);
      }
    }
    return { results: tResults, skipped: tSkipped, located: tLocated };
  });

  const results: TxComparison[] = [];
  const skipped: RunContext["skipped"] = [];
  const located = new Set<string>();
  for (const t of perTarget) {
    results.push(...t.results);
    skipped.push(...t.skipped);
    for (const sig of t.located) located.add(sig);
  }

  for (const [signature, slot] of requested) {
    if (!located.has(signature)) skipped.push({
      slot, signature, incomplete: true, reason: `not found in the requested slots as a call to ${opts.program.slice(0, 8)}…`,
    });
  }
  const ctx: RunContext = {
    cluster: s.cluster,
    program: opts.program,
    slots,
    baselineLabel: baseline?.label ?? (state.kind === "archive" ? "on-chain build before each slot" : "current on-chain build"),
    candidateLabel: candidate?.label ?? null,
    stateSource: state.describe(slots[0]).replace(/slot \d+/, "slot − 1"),
    ...(opts.scenario ? { scenario: opts.scenario } : {}),
    skipped,
    startedAt,
  };
  const report = writeReports(resolve(opts.outDir ?? "reports"), ctx, results);
  return { ctx, results, summary: summarize(results, ctx), report };
}

/** Test a program on chosen slots (optionally only some transactions in them). */
export async function runTest(opts: TestOptions, log: Logger): Promise<RunOutput> {
  const targets = opts.slots.map((slot) => ({ slot, signatures: opts.signatures?.length ? opts.signatures : undefined }));
  return runTargets({ ...opts, targets, maxTx: opts.maxTx ?? 3 }, log);
}

export interface PoolTestOptions {
  pool: string;
  network?: string;
  /** Which events: withdrawals (default), deposits, or both. */
  kind?: "remove" | "add" | "any";
  minUsd?: number;
  /** How many events to test. */
  limit?: number;
  /** How many recent events to fetch before ranking. */
  scan?: number;
  rank?: Rank;
  cluster?: Cluster;
  /** Override the program under test (default: the pool account's owner). */
  program?: string;
  candidate?: string;
  baseline?: string;
  state?: StateMode;
  rpc?: string;
  fixturesDir?: string;
  outDir?: string;
  signal?: AbortSignal;
}

/**
 * Shared by the CLI and the web API: explicit values must be valid (no silent defaults or clamping);
 * only omitted values get defaults.
 */
export function poolOptions(o: Pick<PoolTestOptions, "pool" | "program" | "kind" | "minUsd" | "limit" | "scan" | "rank">) {
  if (!isAddress(o.pool)) throw new Error(`Not a valid pool address: ${o.pool}`);
  if (o.program !== undefined && !isAddress(o.program)) throw new Error(`Not a valid program id: ${o.program}`);
  const kind = o.kind ?? "remove";
  if (!["remove", "add", "any"].includes(kind)) throw new Error(`--kind must be remove, add or any (got ${kind})`);
  const rank: Rank = o.rank ?? "volume";
  if (!["volume", "recent"].includes(rank)) throw new Error(`--rank must be volume or recent (got ${rank})`);
  if (o.minUsd !== undefined && !(Number.isFinite(o.minUsd) && o.minUsd > 0)) throw new Error(`--min-usd must be a positive number (got ${o.minUsd})`);
  const limit = o.limit ?? 10;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error(`--limit must be an integer from 1 to 50 (got ${o.limit})`);
  const scan = o.scan ?? Math.max(100, limit);
  if (!Number.isSafeInteger(scan) || scan < limit || scan > 500) throw new Error(`--scan must be an integer from --limit (${limit}) to 500 (got ${o.scan})`);
  return { kind, rank, minUsd: o.minUsd, limit, scan };
}

/** The pool account's owner is the AMM program that executes its liquidity events. */
async function poolProgram(rpc: Rpc, pool: string, signal?: AbortSignal): Promise<string> {
  const res = await rpc.call(
    "getAccountInfo",
    [pool, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }],
    5,
    60_000,
    { signal },
  );
  const owner = res?.value?.owner;
  if (!owner) throw new Error(`Pool ${pool} not found on chain; pass --program explicitly`);
  return owner;
}

/**
 * CoinGecko-driven test: fetch the pool's real liquidity events, rank them (biggest first), and replay
 * each event's exact transaction against the baseline and candidate builds of the pool's program.
 */
export async function runPoolTest(opts: PoolTestOptions, log: Logger): Promise<RunOutput> {
  const { kind, rank, limit, scan } = poolOptions(opts);
  const s = settings({ rpc: opts.rpc, cluster: opts.cluster });
  if (s.cluster !== "mainnet") throw new Error(`CoinGecko pool scenarios are mainnet only (cluster is ${s.cluster}). Use --cluster mainnet, or test devnet with --program and --slot`);
  if (!s.coingeckoKey) throw new Error("Set COINGECKO_API_KEY (Analyst plan or above) in ~/.config/fly/env or the environment");

  log("step", `CoinGecko: fetching up to ${scan} ${kind === "any" ? "liquidity" : kind === "remove" ? "withdrawal" : "deposit"} events for pool ${opts.pool}`);
  const [events, pool] = await Promise.all([
    liquidityEvents({
      apiKey: s.coingeckoKey,
      pool: opts.pool,
      network: opts.network,
      kind: kind === "any" ? undefined : kind,
      minUsd: opts.minUsd,
      limit: scan,
      signal: opts.signal,
    }),
    poolInfo(s.coingeckoKey, opts.pool, opts.network, opts.signal),
  ]);
  const chosen = selectEvents(events, { limit, rank });
  if (!chosen.length) throw new Error(`CoinGecko returned no ${kind === "any" ? "" : `${kind} `}events for this pool${opts.minUsd ? ` above $${opts.minUsd}` : ""}`);
  const usdSelected = chosen.reduce((sum, e) => sum + e.volumeUsd, 0);
  log("info", `CoinGecko: ${events.length} event${events.length === 1 ? "" : "s"} fetched${pool.name ? ` for ${pool.name}` : ""}; testing the ${chosen.length} ${rank === "volume" ? "largest" : "most recent"} (${usd(usdSelected)} total)`);

  const program = opts.program ?? (await poolProgram(new Rpc(s.rpcUrl), opts.pool, opts.signal));
  log("info", `program under test: ${program}${opts.program ? "" : " (owner of the pool account)"}${pool.dex ? ` · ${pool.dex}` : ""}`);

  // Group events by slot, keeping the ranking order of each slot's first event.
  const bySlot = new Map<number, Target>();
  for (const e of chosen) {
    const t = bySlot.get(e.slot) ?? { slot: e.slot, signatures: [], market: new Map<string, MarketEvent[]>() };
    // Several events can share one transaction: replay it once, keep every event.
    const list = t.market!.get(e.signature);
    if (list) list.push(toMarketEvent(e, pool));
    else {
      t.signatures!.push(e.signature);
      t.market!.set(e.signature, [toMarketEvent(e, pool)]);
    }
    bySlot.set(e.slot, t);
  }

  return runTargets(
    {
      program,
      targets: [...bySlot.values()],
      candidate: opts.candidate,
      baseline: opts.baseline,
      maxTx: limit,
      includeFailed: true, // CoinGecko lists executed events; never filter them out
      state: opts.state,
      rpc: opts.rpc,
      cluster: "mainnet",
      fixturesDir: opts.fixturesDir,
      outDir: opts.outDir,
      signal: opts.signal,
      scenario: {
        source: "coingecko",
        pool: opts.pool,
        poolName: pool.name,
        dex: pool.dex,
        kind,
        minUsd: opts.minUsd ?? null,
        rank,
        eventsFetched: events.length,
        eventsSelected: chosen.length,
        usdSelected,
      },
    },
    log,
  );
}

const SKIP_FIXTURE_DIRS = new Set(["programs", "node_modules", ".git"]);

/** Expand fixture arguments: files, or directories searched recursively for *.json fixtures. */
export function findFixtures(inputs: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return; // never follow links out of the fixture tree
    if (st.isDirectory()) {
      for (const e of readdirSync(p)) if (!SKIP_FIXTURE_DIRS.has(e)) walk(join(p, e));
    } else if (p.endsWith(".json")) out.push(resolve(p));
  };
  for (const i of inputs) {
    if (!existsSync(i)) throw new Error(`${i} not found`);
    walk(realpathSync(i));
  }
  // Overlapping inputs (a folder plus a file inside it) must not replay, or count, a fixture twice.
  return [...new Set(out)].sort();
}

export interface ReplayOptions {
  fixtures: string[];
  /** Only replay fixtures for this program. Required when builds are overridden and fixtures span several programs. */
  program?: string;
  candidate?: string;
  baseline?: string;
  outDir?: string;
}

export async function runReplay(opts: ReplayOptions, log: Logger): Promise<RunOutput> {
  if (opts.program && !isAddress(opts.program)) throw new Error(`Not a valid program id: ${opts.program}`);
  const files = findFixtures(opts.fixtures);
  if (!files.length) throw new Error("No fixture files found");
  const candidate = buildFromFile(opts.candidate, "--candidate");
  const baseline = buildFromFile(opts.baseline, "--baseline");

  // A build override replaces whatever program each fixture targets, so it only makes sense for one program.
  const loaded: { file: string; fx?: Fixture; dir?: string; error?: string }[] = files.map((file) => {
    try {
      return { file, ...loadFixture(file) };
    } catch (e) {
      return { file, error: (e as Error).message };
    }
  });
  const selected = loaded.filter((l) => !l.fx || !opts.program || l.fx.program === opts.program);
  const targets = new Set(selected.flatMap((l) => (l.fx ? [l.fx.program] : [])));
  if ((candidate || baseline) && targets.size > 1) {
    throw new Error(
      `These fixtures cover ${targets.size} programs (${[...targets].map((t) => t.slice(0, 8)).join(", ")}…); a --candidate/--baseline build would replace all of them. Pass --program <id> or point at one program's fixture folder.`,
    );
  }
  const results: TxComparison[] = [];
  const skipped: RunContext["skipped"] = [];
  const programs = new Set<string>();
  const kinds = new Set<string>();
  const clusters = new Set<Cluster>();
  for (const l of selected) {
    const fx = l.fx;
    try {
      if (!fx) throw new Error(l.error);
      programs.add(fx.program);
      kinds.add(fx.state.kind);
      clusters.add(fx.cluster ?? "mainnet");
      log("step", `replaying ${fx.slot} ${fx.signature.slice(0, 16)}…`);
      results.push(evaluateFixture(fx, l.dir!, l.file, baseline, candidate));
    } catch (e) {
      skipped.push({ incomplete: true, slot: fx?.slot ?? 0, signature: fx?.signature, reason: `${basename(l.file)}: ${(e as Error).message}` });
      log("warn", `${basename(l.file)}: ${(e as Error).message}`);
    }
  }
  const ctx: RunContext = {
    cluster: clusters.size === 1 ? [...clusters][0] : clusters.size ? "chain" : "mainnet",
    program: [...programs].join(", "),
    slots: [...new Set(results.map((r) => r.slot))],
    baselineLabel: baseline?.label ?? "build recorded in each fixture",
    candidateLabel: candidate?.label ?? null,
    stateSource: `fixtures (${[...kinds].join(", ")} state), offline`,
    skipped,
    startedAt: new Date(),
  };
  const report = writeReports(resolve(opts.outDir ?? "reports"), ctx, results);
  return { ctx, results, summary: summarize(results, ctx), report };
}
