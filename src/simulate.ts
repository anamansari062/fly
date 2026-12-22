/** Execute a fixture's transaction in LiteSVM with a chosen build of the target program. */
import { resolve } from "node:path";
import { Clock, LiteSVM } from "litesvm";
import { address, getAddressCodec } from "@solana/kit";
import { type Fixture, type FixtureProgram, readProgramElf, sha256 } from "./fixture.js";
import { IX_ERRORS, TX_ERRORS } from "./litesvm-enums.js";
import { LOADER_UPGRADEABLE } from "./capture.js";

const addrCodec = getAddressCodec();
const MAX_ELF_CACHE = 64;
const elfCache = new Map<string, Uint8Array>();

function cachedProgramElf(fixtureDir: string, p: FixtureProgram): Uint8Array {
  const key = `${resolve(fixtureDir)}\0${p.file}\0${p.sha256}`;
  const hit = elfCache.get(key);
  if (hit) return hit;
  const bytes = readProgramElf(fixtureDir, p);
  if (elfCache.size >= MAX_ELF_CACHE) {
    const oldest = elfCache.keys().next().value;
    if (oldest !== undefined) elfCache.delete(oldest);
  }
  elfCache.set(key, bytes);
  return bytes;
}

export interface PostAccount {
  lamports: bigint;
  owner: string;
  data: Uint8Array;
}

export interface RunResult {
  label: string;
  programSha: string;
  ok: boolean;
  err: string | null;
  computeUnits: number;
  logs: string[];
  returnData: { programId: string; data: string } | null;
  /** Post-state of every account the tx loaded (only on success). */
  post: Map<string, PostAccount>;
  setupError?: string;
}

/**
 * LiteSVM error → canonical string. Canonical forms (shared with formatOnchainError):
 *   "AccountNotFound"                       fieldless
 *   "Instruction 2: Custom(6034 / 0x1792)"  instruction errors
 *   "DuplicateInstruction(3)"               index-carrying errors
 *   "InsufficientFundsForRent(account 2)"   account-index errors
 */
export function formatTxError(err: any): string {
  if (err === null || err === undefined) return "unknown error";
  if (typeof err === "number") return TX_ERRORS[err] ?? `TransactionError(${err})`;
  if (typeof err.err === "function" && typeof err.index === "number") {
    const ie = err.err();
    const inner =
      typeof ie === "number"
        ? (IX_ERRORS[ie] ?? `InstructionError(${ie})`)
        : typeof ie?.code === "number"
          ? `Custom(${ie.code} / 0x${ie.code.toString(16)})`
          : String(ie);
    return `Instruction ${err.index}: ${inner}`;
  }
  const name = String(err.constructor?.name ?? "").replace(/^TransactionError/, "");
  if (name && typeof err.index === "number") return `${name}(${err.index})`;
  if (name && typeof err.accountIndex === "number") return `${name}(account ${err.accountIndex})`;
  return String(err);
}

/** On-chain error (JSON from RPC) → same canonical string as formatTxError. */
export function formatOnchainError(err: any): string | null {
  if (!err) return null;
  if (typeof err === "string") return err;
  if (err.InstructionError) {
    const [index, ie] = err.InstructionError;
    const inner =
      typeof ie === "string" ? ie : ie?.Custom !== undefined ? `Custom(${ie.Custom} / 0x${Number(ie.Custom).toString(16)})` : JSON.stringify(ie);
    return `Instruction ${index}: ${inner}`;
  }
  const keys = Object.keys(err);
  if (keys.length === 1) {
    const [k] = keys;
    const v = err[k];
    if (typeof v === "number") return `${k}(${v})`;
    if (v && typeof v.account_index === "number") return `${k}(account ${v.account_index})`;
  }
  return JSON.stringify(err);
}

function buildSvm(fx: Fixture, fixtureDir: string, targetElf: Uint8Array): LiteSVM {
  const svm = new LiteSVM().withSigverify(false).withBlockhashCheck(false).withTransactionHistory(0n);
  svm.warpToSlot(BigInt(fx.clock.slot));
  svm.setClock(
    new Clock(
      BigInt(fx.clock.slot),
      BigInt(fx.clock.epochStartTimestamp),
      BigInt(fx.clock.epoch),
      BigInt(fx.clock.leaderScheduleEpoch),
      BigInt(fx.clock.unixTimestamp),
    ),
  );

  for (const a of fx.accounts) {
    svm.setAccount({
      address: address(a.address),
      lamports: BigInt(a.lamports) as any,
      programAddress: address(a.owner),
      executable: false,
      data: new Uint8Array(Buffer.from(a.data, "base64")),
      space: 0n,
    } as any);
  }

  // Programs go in after plain accounts so a snapshot of a programdata account can't clobber them.
  const loadProgram = (programId: string, loader: string, elf: Uint8Array) => {
    if (loader === LOADER_UPGRADEABLE || loader.startsWith("LoaderV4")) svm.addProgram(address(programId), elf);
    else svm.addProgramWithLoader(address(programId), elf, address(loader));
  };
  const loadedElfs = new Map<string, Uint8Array>();
  for (const p of fx.programs) {
    if (p.programId === fx.program) continue;
    const elf = cachedProgramElf(fixtureDir, p);
    loadedElfs.set(p.programId, elf);
    loadProgram(p.programId, p.loader, elf);
  }
  const targetLoader = fx.programs.find((p) => p.programId === fx.program)?.loader ?? LOADER_UPGRADEABLE;
  loadProgram(fx.program, targetLoader, targetElf);

  // LiteSVM synthesizes ProgramData (no authority, current slot). Put the original header back,
  // followed by whichever ELF is loaded, so programs that check their own upgrade authority still pass.
  for (const p of fx.programs) {
    if (!p.programData) continue;
    const elf = p.programId === fx.program ? targetElf : (loadedElfs.get(p.programId) ?? cachedProgramElf(fixtureDir, p));
    const header = Buffer.from(p.programData.header, "base64");
    const data = new Uint8Array(header.length + elf.length);
    data.set(header);
    data.set(elf, header.length);
    svm.setAccount({
      address: address(p.programData.address),
      lamports: BigInt(p.programData.lamports) as any,
      programAddress: address(LOADER_UPGRADEABLE),
      executable: false,
      data,
      space: 0n,
    } as any);
  }
  return svm;
}

export function runFixture(fx: Fixture, fixtureDir: string, targetElf: Uint8Array, label: string): RunResult {
  const programSha = sha256(targetElf);
  const empty = { label, programSha, computeUnits: 0, logs: [], returnData: null, post: new Map() };
  let svm: LiteSVM;
  try {
    svm = buildSvm(fx, fixtureDir, targetElf);
  } catch (e) {
    return { ...empty, ok: false, err: `setup failed: ${(e as Error).message}`, setupError: (e as Error).message };
  }

  const wire = new Uint8Array(Buffer.from(fx.transaction, "base64"));
  const inner = (svm as any).inner;
  const res = inner.simulateVersionedTransaction(wire);

  // FailedTransactionMetadata has err(); SimulatedTransactionInfo has postAccounts().
  const failed = typeof res.err === "function";
  const meta = res.meta();
  const rd = meta.returnData();
  const rdData: Uint8Array = rd?.data() ?? new Uint8Array();
  const returnData = rdData.length ? { programId: addrCodec.decode(rd.programId()), data: Buffer.from(rdData).toString("base64") } : null;

  const post = new Map<string, PostAccount>();
  if (!failed) {
    for (const aa of res.postAccounts()) {
      const acc = aa.account();
      post.set(addrCodec.decode(aa.address), { lamports: acc.lamports(), owner: addrCodec.decode(acc.owner()), data: acc.data() });
    }
  }
  return {
    label,
    programSha,
    ok: !failed,
    err: failed ? formatTxError(res.err()) : null,
    computeUnits: Number(meta.computeUnitsConsumed()),
    logs: meta.logs(),
    returnData,
    post,
  };
}

export function baselineElf(fx: Fixture, fixtureDir: string): Uint8Array {
  const p = fx.programs.find((p) => p.programId === fx.program);
  if (!p) throw new Error(`Fixture has no recorded build of ${fx.program}; pass --baseline <file.so>`);
  return cachedProgramElf(fixtureDir, p);
}
