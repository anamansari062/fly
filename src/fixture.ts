/** Fixture = everything needed to re-run one historical transaction offline (CI-friendly). */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { getBase58Decoder } from "@solana/kit";
import { AMOUNT, isUsd, type MarketEvent } from "./coingecko.js";

export interface FixtureAccount {
  address: string;
  lamports: string;
  owner: string;
  executable: boolean;
  rentEpoch: string;
  data: string; // base64
}

export interface FixtureProgram {
  programId: string;
  loader: string;
  sha256: string;
  /** Path to the ELF, relative to the fixture JSON. */
  file: string;
  bytes: number;
  /** Upgradeable programs: the original ProgramData account, so replays keep its authority and deploy slot. */
  programData?: { address: string; lamports: string; header: string };
}

export interface Fixture {
  version: 1;
  createdAt: string;
  program: string;
  slot: number;
  blockTime: number | null;
  signature: string;
  state: { kind: "archive" | "latest"; source: string };
  clock: { slot: number; epoch: number; leaderScheduleEpoch: number; unixTimestamp: number; epochStartTimestamp: number };
  /** Original wire transaction, base64. Signatures are kept but not verified on replay. */
  transaction: string;
  /** Static keys followed by lookup-table-loaded keys (writable, then readonly): runtime order. */
  accountKeys: string[];
  onchain: {
    err: unknown;
    computeUnits: number | null;
    logs: string[];
    fee: number;
    preBalances: string[];
    postBalances: string[];
    postTokens?: TokenBalance[];
  };
  accounts: FixtureAccount[];
  programs: FixtureProgram[];
  /** Keys deliberately not snapshotted (builtins, sysvars, native programs): LiteSVM supplies them. */
  omitted?: string[];
  /** The CoinGecko liquidity event this transaction executed, when the scenario came from a pool. */
  /** CoinGecko liquidity events this transaction executed (usually one). */
  markets?: MarketEvent[];
  notes: string[];
}

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/**
 * Latest-state snapshots carry today's balances. The transaction's own metadata records every
 * account's lamports just before it ran, so use that: correct lamports, and drop accounts that
 * didn't exist yet (pre-balance 0). SPL token amounts are handled separately.
 * Returns a note, or null if nothing changed.
 */
export function alignLamportsToChain(fx: Fixture): string | null {
  const pre = new Map(fx.accountKeys.map((k, i) => [k, fx.onchain.preBalances[i]]));
  let fixed = 0;
  let dropped = 0;
  fx.accounts = fx.accounts.flatMap((a) => {
    const chain = pre.get(a.address);
    if (chain === undefined || chain === a.lamports) return [a];
    if (chain === "0") {
      dropped++;
      return [];
    }
    fixed++;
    return [{ ...a, lamports: chain }];
  });
  if (!fixed && !dropped) return null;
  return `Latest state: lamports of ${fixed} account(s) set to the chain's recorded pre-transaction balance${dropped ? `, ${dropped} account(s) that did not exist yet removed` : ""}. Other state may still be stale.`;
}

export interface TokenBalance {
  address: string;
  program: string;
  mint: string;
  owner: string;
  amount: string;
}

const tokenPrograms = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const isTokenBalance = (b: TokenBalance) => b && tokenPrograms.has(b.program) && isAddr(b.address) && isAddr(b.mint) &&
  isAddr(b.owner) && isUint(b.amount) && b.amount.length <= 20 && BigInt(b.amount) <= 0xffffffffffffffffn;

export function tokenBalances(keys: string[], rows: any[] = []): TokenBalance[] {
  return rows.map((r) => ({
    address: keys[r.accountIndex], program: r.programId, mint: r.mint, owner: r.owner, amount: r.uiTokenAmount?.amount,
  })).filter(isTokenBalance);
}

const b58 = getBase58Decoder();
// Both SPL token programs share the base account layout. Never patch a different mint, authority or account type.
export function tokenAmount(a: {owner: string; data: Uint8Array}, b: TokenBalance): string | null {
  const d = a.data;
  if (a.owner !== b.program || d.length < 165 || (d.length > 165 && d[165] !== 2) ||
      ![1, 2].includes(d[108]) || b58.decode(d.subarray(0, 32)) !== b.mint || b58.decode(d.subarray(32, 64)) !== b.owner) return null;
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(64, true).toString();
}

export function alignTokenAmounts(fx: Fixture, pre: TokenBalance[]) {
  if (fx.state.kind !== "latest") return;
  const accounts = new Map(fx.accounts.map(a => [a.address, a]));
  let fixed = 0;
  for (const b of pre) {
    const account = accounts.get(b.address);
    if (!account || !isTokenBalance(b)) continue;
    const data = Buffer.from(account.data, "base64");
    const amount = tokenAmount({ owner: account.owner, data }, b);
    if (amount === null || amount === b.amount) continue;
    data.writeBigUInt64LE(BigInt(b.amount), 64);
    account.data = data.toString("base64");
    fixed++;
  }
  if (fixed) fx.notes.push(`Restored ${fixed} SPL token balance(s) from transaction metadata. Pool data and other account fields remain approximate.`);
}

/** Writes an ELF into <dir>/programs/<sha>.so (deduplicated) and returns its sha. */
export function storeProgram(fixturesDir: string, elf: Uint8Array): { sha: string; path: string } {
  const sha = sha256(elf);
  const path = join(fixturesDir, "programs", `${sha}.so`);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, elf);
  }
  return { sha, path };
}

export function fixturePath(fixturesDir: string, fx: Pick<Fixture, "program" | "slot" | "signature">) {
  return join(fixturesDir, fx.program, `${fx.slot}-${fx.signature.slice(0, 12)}.json`);
}

export function saveFixture(path: string, fx: Fixture) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(fx, null, 2));
}

/** Makes program file paths relative to the fixture JSON so the folder can be committed and moved. */
export function relativizePrograms(fixtureJsonPath: string, programs: (FixtureProgram & { absPath: string })[]): FixtureProgram[] {
  return programs.map(({ absPath, ...p }) => ({ ...p, file: relative(dirname(fixtureJsonPath), absPath) }));
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const isAddr = (v: unknown) => typeof v === "string" && v.length >= 32 && v.length <= 44 && BASE58.test(v);
const isInt = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isUint = (v: unknown) => typeof v === "string" && /^\d+$/.test(v);
/** Program ELFs live in the fixture tree's programs/ folder, named by hash. Nothing else is accepted. */
const PROGRAM_FILE = /^(\.\.\/)?programs\/[0-9a-f]{64}\.so$/;

const isStrOrNull = (v: unknown, max = 120) => v === null || (typeof v === "string" && v.length <= max);
/** Display text: bounded, and no control characters (terminal escapes, line breaks). */
const isText = (v: unknown, max: number) => typeof v === "string" && v.length <= max && !/[\p{Cc}\p{Cf}]/u.test(v);
const isTextOrNull = (v: unknown, max = 120) => v === null || isText(v, max);
const isAddrOrEmpty = (v: unknown) => v === "" || isAddr(v);

function validateMarket(m: any, fail: (what: string) => never) {
  if (!m || m.source !== "coingecko") fail("market.source");
  if (!isText(m.id, 200) || !m.id) fail("market.id");
  if (!isAddr(m.pool) || !isTextOrNull(m.poolName) || !isTextOrNull(m.dex)) fail("market pool");
  if (m.kind !== "add" && m.kind !== "remove") fail("market.kind");
  if (!isUsd(m.volumeUsd)) fail("market.volumeUsd");
  if (!isText(m.timestamp, 40) || !isAddrOrEmpty(m.from)) fail("market time/from");
  for (const side of [m.base, m.quote]) {
    if (!side || !isAddrOrEmpty(side.token) || !isTextOrNull(side.symbol, 40)) fail("market token");
    if (typeof side.amount !== "string" || !AMOUNT.test(side.amount) || !Number.isFinite(Number(side.amount))) fail("market amount");
    if (!(side.priceUsd === null || isUsd(side.priceUsd))) fail("market price");
  }
}

/** Fixtures can come from anywhere (a PR, a teammate), so check every field before trusting it. */
export function validateFixture(fx: any): asserts fx is Fixture {
  const fail = (what: string): never => {
    throw new Error(`invalid fixture: ${what}`);
  };
  if (!fx || typeof fx !== "object") fail("not an object");
  if (fx.version !== 1) fail(`unsupported version ${fx.version}`);
  if (!isAddr(fx.program)) fail("program");
  if (!isInt(fx.slot)) fail("slot");
  if (typeof fx.signature !== "string" || !BASE58.test(fx.signature) || fx.signature.length > 90) fail("signature");
  if (!fx.state || !["archive", "latest"].includes(fx.state.kind) || typeof fx.state.source !== "string") fail("state");
  const c = fx.clock;
  if (!c || ![c.slot, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp, c.epochStartTimestamp].every(isInt)) fail("clock");
  if (typeof fx.transaction !== "string") fail("transaction");
  if (!Array.isArray(fx.accountKeys) || !fx.accountKeys.every(isAddr)) fail("accountKeys");
  const o = fx.onchain;
  if (!o || !Array.isArray(o.logs) || !o.logs.every((l: unknown) => typeof l === "string")) fail("onchain.logs");
  if (!(o.computeUnits === null || isInt(o.computeUnits))) fail("onchain.computeUnits");
  if (![o.preBalances, o.postBalances].every((b) => Array.isArray(b) && b.every(isUint))) fail("onchain balances");
  if (o.postTokens !== undefined && (!Array.isArray(o.postTokens) || !o.postTokens.every(isTokenBalance))) fail("postTokens");
  if (!Array.isArray(fx.accounts)) fail("accounts");
  for (const a of fx.accounts) {
    if (!isAddr(a?.address) || !isAddr(a.owner) || !isUint(a.lamports) || typeof a.data !== "string") fail(`account ${a?.address}`);
  }
  if (!Array.isArray(fx.programs)) fail("programs");
  for (const p of fx.programs) {
    if (!isAddr(p?.programId) || !isAddr(p.loader) || !/^[0-9a-f]{64}$/.test(p.sha256) || !PROGRAM_FILE.test(p.file)) fail(`program ${p?.programId}`);
    if (p.file !== `${p.file.replace(/[^/]+$/, "")}${p.sha256}.so`) fail(`program ${p.programId}: file name must be its sha256`);
    const pd = p.programData;
    if (pd !== undefined && (!isAddr(pd.address) || !isUint(pd.lamports) || typeof pd.header !== "string")) fail(`program ${p.programId} programData`);
  }
  if (fx.omitted !== undefined && !(Array.isArray(fx.omitted) && fx.omitted.every(isAddr))) fail("omitted");
  if (fx.markets !== undefined) {
    if (!Array.isArray(fx.markets) || fx.markets.length > 50) fail("markets");
    for (const m of fx.markets) validateMarket(m, fail);
  }
  if (!Array.isArray(fx.notes) || !fx.notes.every((n: unknown) => typeof n === "string")) fail("notes");
}

/** CoinGecko events saved in an existing, valid fixture for the same transaction, if any. */
export function previousMarkets(path: string, signature: string): MarketEvent[] | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const old = JSON.parse(readFileSync(path, "utf8"));
    validateFixture(old);
    return old.signature === signature && old.markets?.length ? old.markets : undefined;
  } catch {
    return undefined;
  }
}

export function loadFixture(path: string): { fx: Fixture; dir: string } {
  let fx: unknown;
  try {
    fx = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`not valid JSON (${(e as Error).message})`);
  }
  validateFixture(fx);
  return { fx, dir: dirname(resolve(path)) };
}

export function readProgramElf(fixtureDir: string, p: FixtureProgram): Uint8Array {
  const bytes = new Uint8Array(readFileSync(join(fixtureDir, p.file)));
  if (sha256(bytes) !== p.sha256) throw new Error(`Program ${p.programId}: ${p.file} does not match its recorded sha256`);
  return bytes;
}

/**
 * Programdata accounts are usually allocated larger than the ELF (room for upgrades), leaving
 * zero padding after it. Cut the ELF at its real end, computed from its headers, so builds hash
 * the same whether they came from chain or from `cargo build-sbf`.
 */
export function trimElf(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 64 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46 || bytes[4] !== 2) return bytes;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u64 = (o: number) => Number(v.getBigUint64(o, true));
  const u32 = (o: number) => v.getUint32(o, true);
  const u16 = (o: number) => v.getUint16(o, true);
  try {
    const phoff = u64(0x20), shoff = u64(0x28);
    const phentsize = u16(0x36), phnum = u16(0x38), shentsize = u16(0x3a), shnum = u16(0x3c);
    let end = Math.max(64, phoff + phnum * phentsize, shoff + shnum * shentsize);
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize;
      end = Math.max(end, u64(o + 8) + u64(o + 32)); // p_offset + p_filesz
    }
    for (let i = 0; i < shnum; i++) {
      const o = shoff + i * shentsize;
      if (u32(o + 4) === 8) continue; // SHT_NOBITS occupies no file space
      end = Math.max(end, u64(o + 24) + u64(o + 32)); // sh_offset + sh_size
    }
    if (end > bytes.length) return bytes;
    // Only trim if what we cut is pure padding.
    for (let i = end; i < bytes.length; i++) if (bytes[i] !== 0) return bytes;
    return bytes.subarray(0, end);
  } catch {
    return bytes;
  }
}
