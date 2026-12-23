/**
 * Rebuild the exact state each transaction saw from a live Yellowstone gRPC stream.
 *
 * The stream runs at `processed` commitment, so it delivers every account write, each tagged with the
 * transaction that made it and a global write version. Fly buffers a slot until it is confirmed, then
 * replays its program transactions in block order. For each account a transaction uses, the state it saw
 * is the account's last write in the same slot that came before the transaction's own writes, or else the
 * cached state at the end of the previous slot. Slots on abandoned forks never confirm and are dropped.
 *
 * Fly only learns which accounts matter when it first sees them in a transaction. It then subscribes to
 * them and reads each once over RPC (the seed). An account is exact for transactions in slots after its
 * seed. Earlier transactions report it as missing, and the caller decides how to fill it in.
 */
import { type BlockTx, LOADER_UPGRADEABLE, classifyTx, isSkipped, upgradeableProgramDataAddress } from "./capture.js";
import type { RawAccount } from "./state.js";

export type SlotStatusName = "processed" | "confirmed" | "finalized" | "dead" | "other";

export type LiveEvent =
  | { type: "account"; slot: number; pubkey: string; account: RawAccount | null; writeVersion: bigint; txnSignature: string | null }
  /** `entry` is RPC-shaped: { transaction: [base64, "base64"], meta, version }. */
  | { type: "tx"; slot: number; index: number; entry: any }
  /** A transaction the stream delivered but could not decode. */
  | { type: "txError"; slot: number; index: number; signature: string; reason: string }
  | { type: "slot"; slot: number; parent?: number; status: SlotStatusName }
  | { type: "blockMeta"; slot: number; parent?: number; blockTime: number | null };

export interface ReadyTx {
  slot: number;
  blockTime: number | null;
  tx: BlockTx;
  /** State just before the transaction, for every account the stream could vouch for. */
  exact: Map<string, RawAccount | null>;
  /** Accounts the stream can't vouch for yet: first seen in this transaction, or seeded after its slot. */
  missing: string[];
}

export interface EngineOptions {
  program: string;
  includeFailed?: boolean;
  /** Stop subscribing to new accounts past this many; later accounts are reported as missing. */
  maxAccounts?: number;
  onReady(tx: ReadyTx): void;
  onSkip(s: { slot: number; signature?: string; reason: string }): void;
  /** Newly discovered accounts to subscribe to and seed. */
  onTrack(addresses: string[]): void;
}

interface Write {
  slot: number;
  pubkey: string;
  account: RawAccount | null;
  wv: bigint;
  sig: string | null;
}

interface Tracked {
  /** Slot whose end state the seed holds; null until the seed arrives. */
  seedSlot: number | null;
  /** State at the end of max(seedSlot, last processed slot). */
  value: RawAccount | null;
  /** Writes from slots processed while the seed was in flight, applied once it lands. */
  early: Write[];
}

type Classified = { tx?: BlockTx; skipped?: { signature: string; reason: string } } | null;

interface SlotBuf {
  writes: Write[];
  txs: { index: number; c: Classified }[];
  blockTime?: number | null;
  /** Updates already buffered, so a second subscription overlapping the first adds nothing twice. */
  seen: Set<string>;
}

/** How many unconfirmed slots to hold before dropping the oldest (about a minute of chain time). */
const MAX_PENDING_SLOTS = 150;

const programDataOf = (a: RawAccount | null) =>
  a && a.executable && a.owner === LOADER_UPGRADEABLE ? upgradeableProgramDataAddress(a) : null;

export class LiveEngine {
  private tracked = new Map<string, Tracked>();
  private pending = new Map<number, SlotBuf>();
  private parents = new Map<number, number>();
  /** Highest confirmed slot handled so far. */
  lastProcessed = 0;
  /** Highest slot any stream message mentioned. */
  highestSeen = 0;
  readonly stats = { slotsProcessed: 0, slotsDropped: 0, programTxs: 0, chainGaps: 0 };

  constructor(private opts: EngineOptions) {}

  get trackedCount() {
    return this.tracked.size;
  }

  get trackedAddresses() {
    return [...this.tracked.keys()];
  }

  private buf(slot: number): SlotBuf {
    let b = this.pending.get(slot);
    if (!b) {
      b = { writes: [], txs: [], seen: new Set() };
      this.pending.set(slot, b);
      if (this.pending.size > MAX_PENDING_SLOTS) {
        const oldest = Math.min(...this.pending.keys());
        this.pending.delete(oldest);
        this.stats.slotsDropped++;
      }
    }
    return b;
  }

  /** Start tracking addresses; returns the ones that are new. */
  private track(addresses: Iterable<string>): string[] {
    const added: string[] = [];
    const max = this.opts.maxAccounts ?? Infinity;
    for (const a of addresses) {
      if (this.tracked.has(a) || isSkipped(a)) continue;
      if (this.tracked.size >= max) break;
      this.tracked.set(a, { seedSlot: null, value: null, early: [] });
      added.push(a);
    }
    if (added.length) this.opts.onTrack(added);
    return added;
  }

  handle(e: LiveEvent) {
    if ("slot" in e && e.slot > this.highestSeen) this.highestSeen = e.slot;
    switch (e.type) {
      case "account": {
        if (e.slot <= this.lastProcessed || !this.tracked.has(e.pubkey)) return;
        const ab = this.buf(e.slot);
        const key = `a${e.pubkey}:${e.writeVersion}`;
        if (ab.seen.has(key)) return;
        ab.seen.add(key);
        ab.writes.push({ slot: e.slot, pubkey: e.pubkey, account: e.account, wv: e.writeVersion, sig: e.txnSignature });
        return;
      }
      case "tx": {
        if (e.slot <= this.lastProcessed) return;
        const tb = this.buf(e.slot);
        if (tb.seen.has(`t${e.index}`)) return;
        const c = classifyTx(e.entry, e.index, this.opts.program, { includeFailed: this.opts.includeFailed });
        if (!c) return;
        tb.seen.add(`t${e.index}`);
        tb.txs.push({ index: e.index, c });
        // Subscribe now, while the slot is still unconfirmed, so later transactions find these accounts warm.
        if (c.tx) this.track([...c.tx.accountKeys, ...c.tx.lookupTables]);
        return;
      }
      case "txError": {
        if (e.slot <= this.lastProcessed) return;
        const eb = this.buf(e.slot);
        if (eb.seen.has(`t${e.index}`)) return;
        eb.seen.add(`t${e.index}`);
        eb.txs.push({ index: e.index, c: { skipped: { signature: e.signature, reason: e.reason } } });
        return;
      }
      case "blockMeta": {
        if (e.parent !== undefined) this.parents.set(e.slot, e.parent);
        if (e.slot > this.lastProcessed) this.buf(e.slot).blockTime = e.blockTime;
        return;
      }
      case "slot": {
        if (e.parent !== undefined) this.parents.set(e.slot, e.parent);
        if (e.status === "dead") {
          if (this.pending.delete(e.slot)) this.stats.slotsDropped++;
        } else if (e.status === "confirmed" || e.status === "finalized") {
          this.confirm(e.slot);
        }
        return;
      }
    }
  }

  /** A seed read over RPC: the accounts' state at the end of `slot`. */
  seeded(slot: number, accounts: Map<string, RawAccount | null>) {
    const discovered: string[] = [];
    for (const [addr, value] of accounts) {
      const t = this.tracked.get(addr);
      if (!t) continue;
      if (t.seedSlot !== null && t.seedSlot >= slot) continue; // already hold something newer
      t.value = value;
      t.seedSlot = slot;
      for (const w of t.early.sort((a, b) => (a.wv < b.wv ? -1 : 1))) if (w.slot > slot) t.value = w.account;
      t.early = [];
      const pd = programDataOf(t.value);
      if (pd) discovered.push(pd);
    }
    this.track(discovered);
  }

  /** The stream broke: everything cached may be stale. Keep the subscriptions, forget their state. Returns them for re-seeding. */
  reset(): string[] {
    this.pending.clear();
    for (const t of this.tracked.values()) {
      t.seedSlot = null;
      t.value = null;
      t.early = [];
    }
    return this.trackedAddresses;
  }

  private confirm(slot: number) {
    if (slot <= this.lastProcessed) return;
    // Walk the confirmed slot's ancestors back to what we processed last, so abandoned forks are skipped.
    const chain: number[] = [];
    let s: number | undefined = slot;
    let broken = false;
    while (s !== undefined && s > this.lastProcessed) {
      if (this.pending.has(s)) chain.push(s);
      const p = this.parents.get(s);
      if (p === undefined) {
        broken = s > this.lastProcessed + 1;
        break;
      }
      s = p;
    }
    // The first confirmation only sets the starting point: nothing before it is seeded yet.
    const first = this.lastProcessed === 0;
    for (const k of chain.sort((a, b) => a - b)) this.processSlot(k);
    for (const k of this.pending.keys()) {
      if (k <= slot) {
        if (!chain.includes(k)) this.stats.slotsDropped++;
        this.pending.delete(k);
      }
    }
    for (const k of this.parents.keys()) if (k < slot - 512) this.parents.delete(k);
    this.lastProcessed = slot;
    if (broken && !first) {
      // A gap in the ancestry: slots we couldn't place may have held writes on the confirmed chain,
      // so nothing cached can be trusted. Never guess which fork they belonged to; read everything again.
      this.stats.chainGaps++;
      const all = this.reset();
      if (all.length) this.opts.onTrack(all);
    }
  }

  private processSlot(slot: number) {
    const b = this.pending.get(slot)!;
    this.stats.slotsProcessed++;
    const writes = b.writes.sort((x, y) => (x.wv < y.wv ? -1 : x.wv > y.wv ? 1 : 0));
    const position = new Map<string, bigint>(); // tx signature → its first write version
    const byAccount = new Map<string, Write[]>();
    for (const w of writes) {
      if (w.sig && !position.has(w.sig)) position.set(w.sig, w.wv);
      const list = byAccount.get(w.pubkey);
      if (list) list.push(w);
      else byAccount.set(w.pubkey, [w]);
    }

    for (const { c } of b.txs.sort((x, y) => x.index - y.index)) {
      if (!c) continue;
      if (c.skipped) {
        this.opts.onSkip({ slot, ...c.skipped });
        continue;
      }
      const tx = c.tx!;
      this.stats.programTxs++;
      const pos = position.get(tx.signature);
      const exact = new Map<string, RawAccount | null>();
      const missing: string[] = [];
      const resolve = (addr: string) => {
        if (exact.has(addr) || missing.includes(addr)) return;
        const t = this.tracked.get(addr);
        if (!t || t.seedSlot === null || t.seedSlot >= slot) return void missing.push(addr);
        const ws = byAccount.get(addr);
        if (ws?.length) {
          // Same-slot writes: only usable if we know where this transaction sits among them.
          if (pos === undefined) return void missing.push(addr);
          let value = t.value;
          for (const w of ws) if (w.wv < pos) value = w.account;
          exact.set(addr, value);
        } else {
          exact.set(addr, t.value);
        }
      };
      for (const a of new Set([...tx.accountKeys, ...tx.lookupTables])) if (!isSkipped(a)) resolve(a);
      // Upgradeable programs keep their code in a separate ProgramData account.
      const programDatas = [...exact.values()].map(programDataOf).filter((p): p is string => !!p);
      this.track(programDatas);
      for (const pd of programDatas) resolve(pd);
      this.opts.onReady({ slot, blockTime: b.blockTime ?? null, tx, exact, missing });
    }

    for (const w of writes) {
      const t = this.tracked.get(w.pubkey);
      if (!t) continue;
      if (t.seedSlot === null) t.early.push(w);
      else if (w.slot > t.seedSlot) t.value = w.account;
    }
  }
}
