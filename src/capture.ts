/** Pull a block, pick the transactions that touch the program, and snapshot their inputs into fixtures. */
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { Rpc } from "./rpc.js";
import { restoreMeteoraPrice } from "./meteora.js";
import type { RawAccount, StateProvider } from "./state.js";
import type { MarketEvent } from "./coingecko.js";
import type { Cluster } from "./cluster.js";
import {
  type Fixture,
  type FixtureAccount,
  type FixtureProgram,
  fixturePath,
  relativizePrograms,
  saveFixture,
  storeProgram,
  trimElf,
  alignLamportsToChain, alignTokenAmounts, tokenBalances,
  previousMarkets,
} from "./fixture.js";

export const LOADER_UPGRADEABLE = "BPFLoaderUpgradeab1e11111111111111111111111";
export const LOADER_V2 = "BPFLoader2111111111111111111111111111111111";
export const LOADER_V1 = "BPFLoader1111111111111111111111111111111111";
export const LOADER_V4 = "LoaderV411111111111111111111111111111111111";
const BPF_LOADERS = new Set([LOADER_UPGRADEABLE, LOADER_V2, LOADER_V1, LOADER_V4]);

/** Builtins / precompiles / sysvars LiteSVM provides itself; never fetched. */
const BUILTIN = new Set([
  "11111111111111111111111111111111",
  "ComputeBudget111111111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
  "Stake11111111111111111111111111111111111111",
  "Config1111111111111111111111111111111111111",
  "AddressLookupTab1e1111111111111111111111111",
  "NativeLoader1111111111111111111111111111111",
  "KeccakSecp256k11111111111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "Secp256r1SigVerify1111111111111111111111111",
  "ZkE1Gama1Proof11111111111111111111111111111",
  ...BPF_LOADERS,
]);
export const isSkipped = (a: string) => BUILTIN.has(a) || a.startsWith("Sysvar");

const b58 = getBase58Decoder();
const txDecoder = getTransactionDecoder();
const msgDecoder = getCompiledTransactionMessageDecoder();

export interface BlockTx {
  signature: string;
  index: number;
  version: number | "legacy";
  wire: Uint8Array;
  meta: any;
  accountKeys: string[];
  lookupTables: string[];
  /** Per account key: whether the transaction may write it (from the message header and lookup tables). */
  writable: boolean[];
}

export interface BlockInfo {
  slot: number;
  blockTime: number | null;
  totalTxs: number;
  matched: BlockTx[];
  skipped: { signature: string; reason: string }[];
}

function firstSignature(wire: Uint8Array): string {
  // shortvec count (always < 128 signatures → 1 byte), then 64-byte signatures.
  if (wire.length < 65 || wire[0] < 1) throw new Error("Invalid wire transaction: missing signature");
  return b58.decode(wire.subarray(1, 65));
}

/**
 * One RPC-shaped transaction entry ({transaction: [base64, "base64"], meta, version}), from getBlock or a
 * Yellowstone stream. Returns null when it does not call the program (or wasn't requested), a skip reason
 * when it can't be tested, or the decoded transaction.
 */
export function classifyTx(
  t: any,
  index: number,
  program: string,
  opts: { signatures?: string[]; includeFailed?: boolean },
): { tx?: BlockTx; skipped?: { signature: string; reason: string } } | null {
  let wire: Uint8Array;
  let signature: string;
  try {
    wire = new Uint8Array(Buffer.from(t.transaction[0], "base64"));
    signature = firstSignature(wire);
  } catch {
    return null; // unreadable entry: can't even name it
  }
  const meta = t.meta;

  let accountKeys: string[] = [];
  let lookupTables: string[] = [];
  let writable: boolean[] = [];
  let decodeError: string | null = null;
  try {
    const msg = msgDecoder.decode(txDecoder.decode(wire).messageBytes) as any;
    lookupTables = (msg.addressTableLookups ?? []).map((l: any) => l.lookupTableAddress);
    const loaded = meta?.loadedAddresses;
    if (lookupTables.length && !loaded) throw new Error("RPC returned no loadedAddresses for a lookup-table transaction");
    accountKeys = [...msg.staticAccounts, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
    const h = msg.header;
    const n = msg.staticAccounts.length;
    writable = accountKeys.map((_, i) =>
      i < h.numSignerAccounts
        ? i < h.numSignerAccounts - h.numReadonlySignerAccounts
        : i < n
          ? i < n - h.numReadonlyNonSignerAccounts
          : i < n + (loaded?.writable?.length ?? 0),
    );
  } catch (e) {
    decodeError = (e as Error).message;
  }

  // Logs show CPI invocations too; fall back to account keys when logs are missing or truncated.
  const logs: string[] | null = meta?.logMessages ?? null;
  const truncated = !logs || logs.includes("Log truncated");
  const invoked = logs?.some((l) => l.startsWith(`Program ${program} invoke`)) ?? false;
  const touches = invoked || (truncated && accountKeys.includes(program));
  if (!touches) return null;
  if (opts.signatures?.length && !opts.signatures.includes(signature)) return null;
  if (!meta) return { skipped: { signature, reason: "RPC returned no transaction metadata" } };
  if (t.version !== "legacy" && t.version !== 0) {
    return { skipped: { signature, reason: `transaction version ${t.version} not supported by LiteSVM yet` } };
  }
  if (decodeError) return { skipped: { signature, reason: `could not decode: ${decodeError}` } };
  if (meta.err && !opts.includeFailed) return { skipped: { signature, reason: "failed on-chain (use --include-failed to test it)" } };
  return { tx: { signature, index, version: t.version, wire, meta, accountKeys, lookupTables, writable } };
}

export async function fetchBlock(
  rpc: Rpc,
  slot: number,
  program: string,
  opts: { signatures?: string[]; includeFailed?: boolean; signal?: AbortSignal },
): Promise<BlockInfo> {
  const block = await rpc.call(
    "getBlock",
    [slot, { encoding: "base64", maxSupportedTransactionVersion: 1, transactionDetails: "full", rewards: false, commitment: "finalized" }],
    5,
    60_000,
    { signal: opts.signal },
  );
  if (!block) throw new Error(`Slot ${slot}: no block (skipped slot or not available from this RPC)`);

  const matched: BlockTx[] = [];
  const skipped: BlockInfo["skipped"] = [];
  (block.transactions ?? []).forEach((t: any, index: number) => {
    const c = classifyTx(t, index, program, opts);
    if (c?.tx) matched.push(c.tx);
    else if (c?.skipped) skipped.push(c.skipped);
  });

  return { slot, blockTime: block.blockTime ?? null, totalTxs: block.transactions?.length ?? 0, matched, skipped };
}

/** Extract the executable ELF for a program account (and its programdata account, if upgradeable). */
function programElf(acct: RawAccount, programData: RawAccount | null | undefined): Uint8Array | null {
  switch (acct.owner) {
    case LOADER_UPGRADEABLE:
      // ProgramData layout: u32 tag(3) | u64 slot | Option<Pubkey> (1 + 32) | ELF...
      return programData ? programData.data.subarray(45) : null;
    case LOADER_V4:
      // LoaderV4State: u64 slot | Pubkey authority | u64 status | ELF...
      return acct.data.subarray(48);
    case LOADER_V2:
    case LOADER_V1:
      return acct.data;
    default:
      return null;
  }
}

export function upgradeableProgramDataAddress(acct: RawAccount): string | null {
  if (acct.owner !== LOADER_UPGRADEABLE || acct.data.length < 36 || acct.data[0] !== 2) return null;
  return b58.decode(acct.data.subarray(4, 36));
}

export interface EpochSchedule {
  slotsPerEpoch: number;
  firstNormalEpoch: number;
  firstNormalSlot: number;
}

export function firstSlotOfEpoch(epoch: number, s: EpochSchedule) {
  return s.firstNormalSlot + (epoch - s.firstNormalEpoch) * s.slotsPerEpoch;
}

/** Unix time of the first produced block of the slot's epoch (first slots may be skipped). */
export async function epochStartTime(rpc: Rpc, slot: number, s: EpochSchedule, signal?: AbortSignal): Promise<number | null> {
  try {
    const start = firstSlotOfEpoch(epochOf(slot, s), s);
    const blocks: number[] = await rpc.call("getBlocks", [start, start + 50, { commitment: "finalized" }], 5, 60_000, { signal });
    if (!blocks?.length) return null;
    return (await rpc.call<number | null>("getBlockTime", [blocks[0]], 5, 60_000, { signal })) ?? null;
  } catch {
    return null;
  }
}

export function epochOf(slot: number, s: EpochSchedule) {
  if (slot < s.firstNormalSlot) return 0; // warmup not modelled; mainnet and devnet have none
  return s.firstNormalEpoch + Math.floor((slot - s.firstNormalSlot) / s.slotsPerEpoch);
}

/** Snapshot all inputs of one transaction and write the fixture. Returns its path. */
export async function captureFixture(params: {
  program: string;
  block: BlockInfo;
  tx: BlockTx;
  state: StateProvider;
  epochSchedule: EpochSchedule;
  /** Unix time of the epoch's first block, if known. */
  epochStartTimestamp?: number | null;
  /** The CoinGecko event this tx executed, if the scenario came from a pool. */
  markets?: MarketEvent[];
  historyRpc?: Rpc;
  /** Recorded in the fixture so replays are labelled with the right cluster. Default mainnet. */
  cluster?: Cluster;
  fixturesDir: string;
  /** Write the fixture JSON (program ELFs are always stored, replays load them). Default true. */
  save?: boolean;
  signal?: AbortSignal;
}): Promise<{ path: string; fx: Fixture }> {
  const { program, block, tx, state, epochSchedule, fixturesDir, signal } = params;
  const notes: string[] = [];

  const wanted = [...new Set([...tx.accountKeys, ...tx.lookupTables])].filter((a) => !isSkipped(a));
  const accounts = await state.getAccounts(wanted, block.slot, signal);

  // Second round: programdata for upgradeable programs.
  const pdByProgram = new Map<string, string>();
  for (const [addr, acct] of accounts) {
    const pd = acct && acct.executable ? upgradeableProgramDataAddress(acct) : null;
    if (pd) pdByProgram.set(addr, pd);
  }
  const pdMissing = [...new Set(pdByProgram.values())].filter((a) => !accounts.has(a));
  const programDatas = pdMissing.length ? await state.getAccounts(pdMissing, block.slot, signal) : new Map();
  const lookup = (a: string) => accounts.get(a) ?? programDatas.get(a);

  const fxAccounts: FixtureAccount[] = [];
  const omitted = new Set(tx.accountKeys.filter(isSkipped));
  const programs: (FixtureProgram & { absPath: string })[] = [];
  for (const [addr, acct] of accounts) {
    if (!acct) continue; // did not exist before the block (e.g. created by this tx)
    if (acct.executable && BPF_LOADERS.has(acct.owner)) {
      const pd = pdByProgram.get(addr);
      const raw = programElf(acct, pd ? lookup(pd) : null);
      const elf = raw ? trimElf(raw) : null;
      if (!elf || elf.length === 0) {
        notes.push(`Program ${addr}: could not read its ELF (closed or unsupported loader)`);
        continue;
      }
      if (acct.owner === LOADER_V4) {
        notes.push(`Program ${addr} uses loader v4; LiteSVM loads it under the upgradeable loader, so code that inspects its program account may behave differently.`);
      }
      const stored = storeProgram(fixturesDir, elf);
      const pdAcct = pd ? lookup(pd) : null;
      programs.push({
        programId: addr,
        loader: acct.owner,
        sha256: stored.sha,
        file: "",
        absPath: stored.path,
        bytes: elf.length,
        ...(pd && pdAcct
          ? { programData: { address: pd, lamports: pdAcct.lamports.toString(), header: Buffer.from(pdAcct.data.subarray(0, 45)).toString("base64") } }
          : {}),
      });
      continue;
    }
    if (acct.executable) {
      omitted.add(addr); // native program
      continue;
    }
    fxAccounts.push({
      address: addr,
      lamports: acct.lamports.toString(),
      owner: acct.owner,
      executable: false,
      rentEpoch: acct.rentEpoch.toString(),
      data: Buffer.from(acct.data).toString("base64"),
    });
  }

  if (!programs.some((p) => p.programId === program)) {
    notes.push(`Target program ${program} has no loadable ELF in the snapshot; supply --baseline.`);
  }
  if (state.kind === "latest") {
    notes.push("Account state is the chain's LATEST state, not the state before this slot. Divergence from on-chain results is expected for busy accounts.");
  }
  if (params.epochStartTimestamp == null) {
    notes.push("Epoch start time unknown; Clock.epoch_start_timestamp is set to the block time.");
  }
  if (tx.index > 0 && state.kind === "archive") {
    notes.push(
      `State is taken at the start of slot ${block.slot}; this tx was #${tx.index} in the block, so earlier txs in the same slot are not applied.`,
    );
  }

  const epoch = epochOf(block.slot, epochSchedule);
  const unix = block.blockTime ?? Math.floor(Date.now() / 1000);
  const fxBase = { program, slot: block.slot, signature: tx.signature };
  const path = fixturePath(fixturesDir, fxBase);
  const fx: Fixture = {
    version: 1,
    createdAt: new Date().toISOString(),
    ...fxBase,
    cluster: params.cluster ?? "mainnet",
    blockTime: block.blockTime,
    state: { kind: state.kind, source: state.describe(block.slot) },
    clock: { slot: block.slot, epoch, leaderScheduleEpoch: epoch + 1, unixTimestamp: unix, epochStartTimestamp: params.epochStartTimestamp ?? unix },
    transaction: Buffer.from(tx.wire).toString("base64"),
    accountKeys: tx.accountKeys,
    onchain: {
      err: tx.meta.err ?? null,
      computeUnits: tx.meta.computeUnitsConsumed ?? null,
      logs: tx.meta.logMessages ?? [],
      fee: Number(tx.meta.fee),
      preBalances: tx.meta.preBalances.map(String),
      postBalances: tx.meta.postBalances.map(String),
      postTokens: tokenBalances(tx.accountKeys, tx.meta.postTokenBalances ?? []),
    },
    accounts: fxAccounts,
    programs: relativizePrograms(path, programs),
    omitted: [...omitted],
    ...(params.markets?.length ? { markets: params.markets } : {}),
    notes,
  };
  if (state.kind === "latest") {
    const note = alignLamportsToChain(fx);
    if (note) fx.notes.push(note);
    const pre = tokenBalances(tx.accountKeys, tx.meta.preTokenBalances ?? []);
    alignTokenAmounts(fx, pre);
    if (params.historyRpc) await restoreMeteoraPrice(fx, pre, params.historyRpc);
  }
  // Re-capturing the same transaction manually must not erase the CoinGecko events a pool run recorded.
  if (!fx.markets) {
    const previous = previousMarkets(path, fx.signature);
    if (previous) fx.markets = previous;
  }
  if (state.notes) fx.notes.push(...state.notes(tx.signature));
  if (params.save !== false) saveFixture(path, fx);
  return { path, fx };
}
