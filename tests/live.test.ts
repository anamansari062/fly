import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddressEncoder, getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { LiveEngine, type LiveEvent, type ReadyTx } from "../src/live.js";
import { rebuildFromLatest, runWatch, type WatchDeps } from "../src/watch.js";
import { type Fixture, loadFixture, readProgramElf } from "../src/fixture.js";
import { classifyTx, LOADER_UPGRADEABLE } from "../src/capture.js";
import type { RawAccount } from "../src/state.js";
import type { LiveSource } from "../src/yellowstone.js";
import { runReplay } from "../src/runner.js";

const quiet = () => {};
const b58 = getBase58Decoder();
const addr = getAddressEncoder();
const METEORA = "examples/meteora/fixtures";
const METEORA_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const MEMO = "examples/memo/fixtures/MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

/** The RPC-shaped entry a Yellowstone stream would deliver for a fixture's transaction. */
function entryOf(fx: Fixture): any {
  const wire = Buffer.from(fx.transaction, "base64");
  const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(wire).messageBytes) as any;
  const n = msg.staticAccounts.length;
  const writableLoaded = (msg.addressTableLookups ?? []).reduce((s: number, l: any) => s + l.writableIndexes.length, 0);
  const loaded = fx.accountKeys.slice(n);
  return {
    transaction: [fx.transaction, "base64"],
    version: msg.version === "legacy" ? "legacy" : msg.version,
    meta: {
      err: fx.onchain.err ?? null,
      fee: fx.onchain.fee,
      preBalances: fx.onchain.preBalances.map(Number),
      postBalances: fx.onchain.postBalances.map(Number),
      logMessages: fx.onchain.logs,
      computeUnitsConsumed: fx.onchain.computeUnits,
      preTokenBalances: [],
      postTokenBalances: [],
      loadedAddresses: { writable: loaded.slice(0, writableLoaded), readonly: loaded.slice(writableLoaded) },
    },
  };
}

/** Every account the fixture's transaction saw, as raw chain accounts (programs and ProgramData included). */
function rawAccounts(fx: Fixture, dir: string): Map<string, RawAccount | null> {
  const out = new Map<string, RawAccount | null>();
  for (const a of fx.accounts) {
    out.set(a.address, { lamports: BigInt(a.lamports), owner: a.owner, executable: false, data: new Uint8Array(Buffer.from(a.data, "base64")), rentEpoch: BigInt(a.rentEpoch) });
  }
  for (const p of fx.programs) {
    const elf = readProgramElf(dir, p);
    if (p.programData) {
      const ptr = new Uint8Array(36);
      ptr[0] = 2;
      ptr.set(addr.encode(p.programData.address as any), 4);
      out.set(p.programId, { lamports: 1_141_440n, owner: LOADER_UPGRADEABLE, executable: true, data: ptr, rentEpoch: 0n });
      const header = Buffer.from(p.programData.header, "base64");
      out.set(p.programData.address, { lamports: BigInt(p.programData.lamports), owner: LOADER_UPGRADEABLE, executable: false, data: new Uint8Array(Buffer.concat([header, elf])), rentEpoch: 0n });
    } else {
      out.set(p.programId, { lamports: 1n, owner: p.loader, executable: true, data: elf, rentEpoch: 0n });
    }
  }
  // Accounts the transaction created did not exist before it.
  fx.accountKeys.forEach((k, i) => {
    if (!out.has(k) && fx.onchain.preBalances[i] === "0") out.set(k, null);
  });
  return out;
}

/**
 * A recorded stream: the transaction first appears in a slot that dies (which makes Fly subscribe to and seed
 * its accounts), then for real in `fx.slot`, with other writes around it.
 */
function recordedDeps(fx: Fixture, dir: string): { deps: WatchDeps; tracked: () => string[] } {
  const state = rawAccounts(fx, dir);
  let tracked: string[] = [];
  // Seeding can take a few rounds (programs lead to their ProgramData): go on once it has been quiet for a moment.
  let seeded!: () => void;
  const seededOnce = new Promise<void>((r) => (seeded = r));
  let quietTimer: NodeJS.Timeout | null = null;
  const entry = entryOf(fx);
  const S = fx.slot;
  const source: LiveSource = {
    describe: "recorded stream",
    async start({ onEvent }) {
      const emit = (e: LiveEvent) => onEvent(e);
      emit({ type: "slot", slot: S - 2, status: "processed" });
      emit({ type: "slot", slot: S - 1, parent: S - 2, status: "processed" });
      emit({ type: "tx", slot: S - 1, index: 0, entry });
      emit({ type: "slot", slot: S - 1, status: "dead" });
      void seededOnce.then(() => {
        // An unrelated write to a tracked account in the same slot, *after* the transaction: must not leak in.
        const payer = fx.accountKeys[0];
        emit({ type: "tx", slot: S, index: 3, entry });
        emit({ type: "account", slot: S, pubkey: payer, account: state.get(payer)!, writeVersion: 100n, txnSignature: fx.signature });
        emit({ type: "account", slot: S, pubkey: payer, account: { ...state.get(payer)!, lamports: 1n }, writeVersion: 101n, txnSignature: "1".repeat(64) });
        emit({ type: "blockMeta", slot: S, parent: S - 2, blockTime: fx.blockTime });
        emit({ type: "slot", slot: S, parent: S - 2, status: "processed" });
        emit({ type: "slot", slot: S, parent: S - 2, status: "confirmed" });
      });
    },
    async track(a) {
      tracked = a;
    },
    close() {},
  };
  return {
    tracked: () => tracked,
    deps: {
      source,
      async seed(addresses) {
        const accounts = new Map(addresses.filter((a) => state.has(a)).map((a) => [a, state.get(a)!]));
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(seeded, 200);
        return [{ slot: S - 2, accounts }];
      },
      fallback: { kind: "archive", describe: "test archive", get: async (a) => new Map(a.map((k) => [k, state.get(k) ?? null])) },
      epochSchedule: { slotsPerEpoch: 432_000, firstNormalEpoch: 0, firstNormalSlot: 0 },
      epochStart: async () => fx.clock.epochStartTimestamp,
    },
  };
}

test("watch: a recorded stream replays each Meteora deposit like its saved fixture", async () => {
  const dir = join(METEORA, METEORA_PROGRAM);
  const candidate = "examples/meteora/minimum-deposit.so";
  const expected = await runReplay({ fixtures: [METEORA], candidate, outDir: mkdtempSync(join(tmpdir(), "fly-live-")) }, quiet);
  const tmp = mkdtempSync(join(tmpdir(), "fly-live-"));
  try {
    for (const file of readdirSync(dir)) {
      const { fx, dir: fdir } = loadFixture(join(dir, file));
      const { deps, tracked } = recordedDeps(fx, fdir);
      const out = await runWatch(
        { program: METEORA_PROGRAM, candidate, maxTx: 1, duration: 20, keep: "all", fixturesDir: join(tmp, "fx"), outDir: join(tmp, "reports"), deps },
        quiet,
      );
      const want = expected.results.find((r) => r.signature === fx.signature)!;
      assert.equal(out.results.length, 1, `${file}: one replay`);
      const got = out.results[0];
      assert.equal(got.slot, fx.slot);
      assert.equal(got.stateKind, "stream");
      assert.equal(got.fidelity.verdict, want.fidelity.verdict, `${file}: fidelity`);
      assert.equal(got.diff?.verdict, want.diff?.verdict, `${file}: candidate verdict`);
      assert.deepEqual(got.fidelity.staleAccounts, [], `${file}: every account matches its recorded pre-balance`);
      assert.ok(tracked().includes(METEORA_PROGRAM), "subscribed to the program's accounts");
      assert.ok(!got.notes.some((n) => /not tracked/.test(n)), `${file}: all state came from the stream`);
    }
    const saved = readdirSync(join(tmp, "fx", METEORA_PROGRAM));
    assert.equal(saved.length, 3, "kept fixtures for fly replay");
    const again = await runReplay({ fixtures: [join(tmp, "fx")], candidate, outDir: join(tmp, "reports") }, quiet);
    assert.deepEqual(again.results.map((r) => r.diff?.verdict).sort(), expected.results.map((r) => r.diff?.verdict).sort(), "saved fixtures replay offline");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function memo() {
  const file = readdirSync(MEMO).sort()[0];
  return loadFixture(join(MEMO, file)).fx;
}

const sys = (lamports: bigint): RawAccount => ({ lamports, owner: "11111111111111111111111111111111", executable: false, data: new Uint8Array(), rentEpoch: 0n });

test("live engine: a transaction sees same-slot writes made before it, not after, and dead forks are dropped", () => {
  const fx = memo();
  const entry = entryOf(fx);
  const payer = fx.accountKeys[0];
  const ready: ReadyTx[] = [];
  const trackedBatches: string[][] = [];
  const engine = new LiveEngine({ program: fx.program, onReady: (r) => ready.push(r), onSkip: () => {}, onTrack: (a) => trackedBatches.push(a) });

  engine.handle({ type: "tx", slot: 8, index: 0, entry });
  assert.ok(trackedBatches.flat().includes(payer), "accounts are subscribed when first seen");
  engine.handle({ type: "slot", slot: 8, parent: 7, status: "confirmed" });
  assert.equal(ready.length, 1);
  assert.ok(ready[0].missing.includes(payer), "not seeded yet: the stream can't vouch for it");

  engine.seeded(9, new Map([[payer, sys(1000n)]]));
  const other = "1".repeat(64);
  engine.handle({ type: "account", slot: 10, pubkey: payer, account: sys(2000n), writeVersion: 5n, txnSignature: other });
  engine.handle({ type: "tx", slot: 10, index: 4, entry });
  engine.handle({ type: "account", slot: 10, pubkey: payer, account: sys(1500n), writeVersion: 6n, txnSignature: fx.signature });
  engine.handle({ type: "account", slot: 10, pubkey: payer, account: sys(3000n), writeVersion: 7n, txnSignature: other });
  engine.handle({ type: "slot", slot: 10, parent: 9, status: "confirmed" });
  assert.equal(ready.length, 2);
  assert.equal(ready[1].exact.get(payer)?.lamports, 2000n, "the write before the transaction, not after");
  assert.ok(!ready[1].missing.includes(payer));

  // Slot 11 forks off and dies quietly; 12 (also a child of 10) confirms.
  engine.handle({ type: "account", slot: 11, pubkey: payer, account: sys(9999n), writeVersion: 8n, txnSignature: other });
  engine.handle({ type: "slot", slot: 11, parent: 10, status: "processed" });
  engine.handle({ type: "slot", slot: 12, parent: 10, status: "processed" });
  engine.handle({ type: "tx", slot: 13, index: 0, entry });
  engine.handle({ type: "slot", slot: 13, parent: 12, status: "processed" });
  engine.handle({ type: "slot", slot: 13, parent: 12, status: "confirmed" });
  assert.equal(ready.length, 3);
  assert.equal(ready[2].exact.get(payer)?.lamports, 3000n, "state carries over from slot 10; the dead fork is ignored");
  assert.equal(engine.stats.slotsDropped, 1);
});

test("live engine: a seed newer than the slot means the stream can't vouch for that slot yet", () => {
  const fx = memo();
  const payer = fx.accountKeys[0];
  const ready: ReadyTx[] = [];
  const engine = new LiveEngine({ program: fx.program, onReady: (r) => ready.push(r), onSkip: () => {}, onTrack: () => {} });
  engine.handle({ type: "tx", slot: 5, index: 0, entry: entryOf(fx) });
  engine.seeded(5, new Map([[payer, sys(1n)]]));
  engine.handle({ type: "slot", slot: 5, status: "confirmed" });
  assert.ok(ready[0].missing.includes(payer));
  // Writes made while the seed was in flight are applied once it lands.
  const engine2 = new LiveEngine({ program: fx.program, onReady: (r) => ready.push(r), onSkip: () => {}, onTrack: () => {} });
  engine2.handle({ type: "tx", slot: 5, index: 0, entry: entryOf(fx) });
  engine2.handle({ type: "account", slot: 6, pubkey: payer, account: sys(77n), writeVersion: 1n, txnSignature: null });
  engine2.handle({ type: "slot", slot: 6, parent: 5, status: "confirmed" });
  engine2.seeded(5, new Map([[payer, sys(1n)]]));
  engine2.handle({ type: "tx", slot: 7, index: 0, entry: entryOf(fx) });
  engine2.handle({ type: "slot", slot: 7, parent: 6, status: "confirmed" });
  assert.equal(ready.at(-1)!.exact.get(payer)?.lamports, 77n);
});

test("rebuildFromLatest undoes what the transaction's metadata records, and refuses the rest", () => {
  const fx = memo();
  const tx = classifyTx(entryOf(fx), 0, fx.program, {})!.tx!;
  const payer = fx.accountKeys[0];
  const enc = (a: string) => addr.encode(a as any) as Uint8Array;
  const pre = BigInt(fx.onchain.preBalances[0]);
  const r = rebuildFromLatest(tx, new Map([[payer, sys(5n)]]), enc);
  assert.deepEqual(r.unresolved, []);
  assert.equal(r.accounts.get(payer)?.lamports, pre, "wallet lamports come from the recorded pre-balance");
  const pda: RawAccount = { lamports: 5n, owner: fx.program, executable: false, data: new Uint8Array(8), rentEpoch: 0n };
  assert.deepEqual(rebuildFromLatest(tx, new Map([[payer, pda]]), enc).unresolved, [payer], "program data written by the tx can't be rebuilt");
  assert.equal(b58.decode(enc(payer)), payer);
});

test("watch asks for a gRPC endpoint when none is configured", async () => {
  const saved = process.env.FLY_GRPC_URL;
  delete process.env.FLY_GRPC_URL;
  try {
    await assert.rejects(runWatch({ program: METEORA_PROGRAM, maxTx: 1 }, quiet), /FLY_GRPC_URL/);
  } finally {
    if (saved !== undefined) process.env.FLY_GRPC_URL = saved;
  }
});


test("yellowstone adapter: protobuf updates become engine events (native encoder round trip)", async () => {
  const { toEvent } = await import("../src/yellowstone.js");
  const m: any = await import("@triton-one/yellowstone-grpc");
  const lib = m.txEncode ? m : m.default;
  for (const file of readdirSync(join(METEORA, METEORA_PROGRAM))) {
    const { fx } = loadFixture(join(METEORA, METEORA_PROGRAM, file));
    const wire = Buffer.from(fx.transaction, "base64");
    const decoded = getTransactionDecoder().decode(wire);
    const msg = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes) as any;
    const sig = (decoded.signatures as any)[msg.staticAccounts[0]] as Uint8Array;
    const n = msg.staticAccounts.length;
    const writableLoaded = (msg.addressTableLookups ?? []).reduce((s: number, l: any) => s + l.writableIndexes.length, 0);
    const loaded = fx.accountKeys.slice(n).map((k) => addr.encode(k as any));
    const info = {
      signature: sig,
      isVote: false,
      index: "7",
      transaction: {
        signatures: msg.staticAccounts.slice(0, msg.header.numSignerAccounts).map((k: string) => (decoded.signatures as any)[k]),
        message: {
          header: { numRequiredSignatures: msg.header.numSignerAccounts, numReadonlySignedAccounts: msg.header.numReadonlySignerAccounts, numReadonlyUnsignedAccounts: msg.header.numReadonlyNonSignerAccounts },
          accountKeys: msg.staticAccounts.map((k: string) => addr.encode(k as any)),
          recentBlockhash: addr.encode(msg.lifetimeToken),
          instructions: msg.instructions.map((ix: any) => ({ programIdIndex: ix.programAddressIndex, accounts: new Uint8Array(ix.accountIndices ?? []), data: ix.data ?? new Uint8Array() })),
          versioned: msg.version !== "legacy",
          addressTableLookups: (msg.addressTableLookups ?? []).map((l: any) => ({ accountKey: addr.encode(l.lookupTableAddress), writableIndexes: new Uint8Array(l.writableIndexes), readonlyIndexes: new Uint8Array(l.readonlyIndexes) })),
        },
      },
      meta: {
        err: undefined, fee: String(fx.onchain.fee), preBalances: fx.onchain.preBalances, postBalances: fx.onchain.postBalances,
        innerInstructions: [], innerInstructionsNone: false, logMessages: fx.onchain.logs, logMessagesNone: false,
        preTokenBalances: [], postTokenBalances: [], rewards: [],
        loadedWritableAddresses: loaded.slice(0, writableLoaded), loadedReadonlyAddresses: loaded.slice(writableLoaded),
        returnDataNone: true, computeUnitsConsumed: String(fx.onchain.computeUnits),
      },
    };
    const e: any = toEvent(lib, { filters: ["fly"], transaction: { transaction: info, slot: String(fx.slot), bankId: "0" } });
    assert.equal(e.type, "tx");
    assert.equal(e.slot, fx.slot);
    assert.equal(e.index, 7);
    const c = classifyTx(e.entry, e.index, METEORA_PROGRAM, {})!;
    assert.equal(c.tx?.signature, fx.signature, "the re-encoded wire transaction keeps its signature");
    assert.equal(Buffer.from(c.tx!.wire).toString("base64"), fx.transaction, "and its exact bytes");
    assert.deepEqual(c.tx!.accountKeys, fx.accountKeys);
    assert.deepEqual(c.tx!.meta.preBalances.map(String), fx.onchain.preBalances);
  }
  const payer = new Uint8Array(32).fill(3);
  const acct: any = toEvent(lib, { filters: ["fly"], account: { slot: "9", isStartup: false, account: { pubkey: payer, lamports: "0", owner: new Uint8Array(32), executable: false, rentEpoch: "0", data: new Uint8Array(), writeVersion: "12", txnSignature: new Uint8Array(64).fill(1) } } });
  assert.equal(acct.type, "account");
  assert.equal(acct.account, null, "zero lamports = closed");
  assert.equal(acct.writeVersion, 12n);
  const slot: any = toEvent(lib, { filters: ["fly"], slot: { slot: "10", parent: "9", status: lib.SlotStatus.SLOT_CONFIRMED } });
  assert.deepEqual(slot, { type: "slot", slot: 10, parent: 9, status: "confirmed" });
});

test("live engine: a gap in slot ancestry drops the cache instead of guessing the fork", () => {
  const fx = memo();
  const payer = fx.accountKeys[0];
  const ready: ReadyTx[] = [];
  const reseeds: string[][] = [];
  const engine = new LiveEngine({ program: fx.program, onReady: (r) => ready.push(r), onSkip: () => {}, onTrack: (a) => reseeds.push(a) });
  engine.handle({ type: "tx", slot: 5, index: 0, entry: entryOf(fx) });
  engine.handle({ type: "slot", slot: 5, status: "confirmed" });
  engine.seeded(5, new Map([[payer, sys(1n)]]));
  // Two forks write the payer; the confirmed slot 103 arrives with no parent link.
  const other = "1".repeat(64);
  engine.handle({ type: "account", slot: 101, pubkey: payer, account: sys(111n), writeVersion: 1n, txnSignature: other });
  engine.handle({ type: "account", slot: 102, pubkey: payer, account: sys(222n), writeVersion: 2n, txnSignature: other });
  reseeds.length = 0;
  engine.handle({ type: "slot", slot: 103, status: "confirmed" });
  assert.equal(engine.stats.chainGaps, 1);
  assert.ok(reseeds.flat().includes(payer), "every tracked account is read again");
  engine.handle({ type: "tx", slot: 104, index: 0, entry: entryOf(fx) });
  engine.handle({ type: "slot", slot: 104, parent: 103, status: "confirmed" });
  assert.ok(ready.at(-1)!.missing.includes(payer), "neither fork's write is trusted");
});

test("rebuildFromLatest refuses read-only program state, which a later transaction may have changed", () => {
  const fx = memo();
  const tx = classifyTx(entryOf(fx), 0, fx.program, {})!.tx!;
  const enc = (a: string) => addr.encode(a as any) as Uint8Array;
  const readonlyIdx = tx.writable.findIndex((w) => !w);
  assert.ok(readonlyIdx >= 0);
  const key = tx.accountKeys[readonlyIdx];
  const state: RawAccount = { lamports: 5n, owner: "SomeProgram1111111111111111111111111111111", executable: false, data: new Uint8Array(8), rentEpoch: 0n };
  assert.deepEqual(rebuildFromLatest(tx, new Map([[key, state]]), enc).unresolved, [key]);
  const code: RawAccount = { ...state, executable: true };
  assert.deepEqual(rebuildFromLatest(tx, new Map([[key, code]]), enc).unresolved, [], "program code is fine");
});

test("live engine: updates repeated by an overlapping subscription count once", () => {
  const fx = memo();
  const payer = fx.accountKeys[0];
  const ready: ReadyTx[] = [];
  const engine = new LiveEngine({ program: fx.program, onReady: (r) => ready.push(r), onSkip: () => {}, onTrack: () => {} });
  engine.handle({ type: "tx", slot: 5, index: 0, entry: entryOf(fx) });
  engine.handle({ type: "slot", slot: 5, status: "confirmed" });
  engine.seeded(5, new Map([[payer, sys(1n)]]));
  const w = { type: "account" as const, slot: 6, pubkey: payer, account: sys(2n), writeVersion: 3n, txnSignature: "1".repeat(64) };
  for (let i = 0; i < 2; i++) {
    engine.handle(w);
    engine.handle({ type: "tx", slot: 6, index: 1, entry: entryOf(fx) });
  }
  engine.handle({ type: "slot", slot: 6, parent: 5, status: "confirmed" });
  assert.equal(ready.length, 2, "the repeated transaction is replayed once");
  assert.equal(engine.stats.programTxs, 2);
});
