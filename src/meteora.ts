import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { tokenBalances, type Fixture, type TokenBalance } from "./fixture.js";
import type { Rpc } from "./rpc.js";

const PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const address = getBase58Decoder();
const bytes = getBase58Encoder();

// DAMM v2 bc7c433, state/pool.rs and event.rs. Offsets include the account
// discriminator, or the Anchor event-CPI prefix followed by the event tag.
const POOL = "f19a6d0411b16dbc";
const SWAP = "e445a52e51cb9a1dbd4233a826507599";
const CLAIM = "e445a52e51cb9a1dc6b6b734610c3138";
const u128 = (data: Buffer, offset: number) =>
  data.readBigUInt64LE(offset) + (data.readBigUInt64LE(offset + 8) << 64n);

interface HistoryEntry { signature: string; slot: number; err: unknown }
interface PriorTransaction {
  slot: number;
  transaction: { signatures: string[]; message: { accountKeys: string[] } };
  meta: {
    err: unknown;
    loadedAddresses?: { writable: string[]; readonly: string[] };
    innerInstructions?: { instructions?: { programIdIndex: number; data: string }[] }[] | null;
    preTokenBalances: unknown[];
    postTokenBalances: unknown[];
  };
}

const poolData = (base64: string) => {
  const data = Buffer.from(base64, "base64");
  return data.length === 1112 && data.toString("hex", 0, 8) === POOL;
};

/** Instructions DAMM v2 itself ran, from its own log line right after each invocation. */
function programInstructions(logs: string[]): string[] {
  const out: string[] = [];
  logs.forEach((line, i) => {
    if (!line.startsWith(`Program ${PROGRAM} invoke [`)) return;
    // Anchor emits events through a self-call that logs nothing and returns at once.
    if (!line.endsWith("[1]") && logs[i + 1]?.startsWith(`Program ${PROGRAM} consumed `)) return;
    const m = logs[i + 1]?.match(/^Program log: Instruction: (\w+)$/);
    out.push(m ? m[1] : "?");
  });
  return out;
}

/** A plain deposit: it adds liquidity (optionally opening the position) and does nothing else to the pool. */
export function isDeposit(logs: string[]): boolean {
  const names = programInstructions(logs);
  return names.includes("AddLiquidity") && names.every(n => n === "AddLiquidity" || n === "CreatePosition");
}

/** Recover one input from earlier finalized history, never the deposit's expected output.
 * The current snapshot remains approximate and still goes through the normal fidelity checks. */
export async function restoreMeteoraPrice(fx: Fixture, pre: TokenBalance[], rpc: Pick<Rpc, "call">, writable: Set<string>) {
  if (fx.program !== PROGRAM || fx.state.kind !== "latest" || fx.onchain.err || !isDeposit(fx.onchain.logs)) return;
  // Exactly one DAMM v2 pool in the snapshot, and the transaction writes to it: the pool the deposit went into.
  const pools = fx.accounts.filter(a => a.owner === PROGRAM && poolData(a.data));
  if (pools.length !== 1 || !writable.has(pools[0].address)) return;
  const account = pools[0];
  const pool = account.address;
  const data = Buffer.from(account.data, "base64");
  if (data[484] > 1) return;
  const key = (offset: number) => address.decode(data.subarray(offset, offset + 32));
  const vaults = [0, 32].map(i => ({ address: key(232 + i), mint: key(168 + i) }));
  const balances = (rows: TokenBalance[]) => vaults.map(v =>
    rows.find(b => b.address === v.address && b.mint === v.mint));
  let next = balances(pre);
  if (next.some(b => !b)) return;

  // At most three optional RPC calls. Only cross an intervening position fee
  // claim if both vault balances also reconcile across that transaction.
  try {
    const history = await rpc.call<HistoryEntry[]>("getSignaturesForAddress",
      [pool, { before: fx.signature, limit: 4, commitment: "finalized" }], 1, 3000);
    if (history.some(e => e.err === undefined)) return;
    let beforeSlot = fx.slot;
    for (const entry of history.filter(e => e.err === null).slice(0, 2)) {
      if (!Number.isSafeInteger(entry.slot) || entry.slot < 1 || entry.slot >= beforeSlot || entry.signature === fx.signature) return;
      // An address history page cannot establish order between swaps in one slot.
      if (history.some(other => other !== entry && other.slot === entry.slot && other.err === null)) return;
      const tx = await rpc.call<PriorTransaction>("getTransaction",
        [entry.signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 1 }], 1, 3000);
      if (!tx || tx.slot !== entry.slot || tx.transaction.signatures[0] !== entry.signature || tx.meta?.err !== null) return;
      const loaded = tx.meta.loadedAddresses;
      const keys = [...tx.transaction.message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
      const post = balances(tokenBalances(keys, tx.meta.postTokenBalances));
      if (post.some((b, i) => !b || b.amount !== next[i]?.amount || b.owner !== next[i]?.owner || b.program !== next[i]?.program)) return;
      const instructions = (tx.meta.innerInstructions ?? []).flatMap(group => group.instructions ?? [])
        .filter(ix => keys[ix.programIdIndex] === PROGRAM);
      if (instructions.some(ix => ix.data.length > 300)) return;
      const events = instructions
        .map(ix => Buffer.from(bytes.encode(ix.data)))
        .filter(d => d.length >= 48 && d.toString("hex", 0, 8) === SWAP.slice(0, 16) && address.decode(d.subarray(16, 48)) === pool);
      if (events.length !== 1) return;
      const event = events[0];
      const tag = event.toString("hex", 0, 16);
      if (tag === CLAIM && event.length === 128) {
        next = balances(tokenBalances(keys, tx.meta.preTokenBalances));
        if (next.some(b => !b)) return;
        beforeSlot = tx.slot;
        continue;
      }
      if (tag !== SWAP || event.length !== 196 || event[49] !== data[484]) return;
      const price = u128(event, 100);
      if (!price || price < u128(data, 424) || price > u128(data, 440)) return;
      event.copy(data, 456, 100, 116);
      account.data = data.toString("base64");
      fx.notes.push(`Restored Meteora pool square-root price from finalized swap at slot ${tx.slot} (${entry.signature}). Both vault balances matched. Other pool fields remain approximate.`);
      return;
    }
  } catch {
    fx.notes.push("Prior Meteora swap history was unavailable. The pool price remains approximate.");
  }
}
