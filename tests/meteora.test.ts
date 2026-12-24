import assert from "node:assert/strict";
import { test } from "node:test";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { loadFixture, tokenBalances } from "../src/fixture.js";
import { restoreMeteoraPrice } from "../src/meteora.js";

const base58 = getBase58Decoder();
const encode = getBase58Encoder();
const file = "examples/meteora/fixtures/cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG/481555430-23spuRW593Hz.json";

// Use the saved pool layout and synthesize a prior event. The RPC stub has
// no access to the deposit's logs, output balances or expected verdict.
function setup() {
  const { fx } = loadFixture(file);
  const account = fx.accounts.find(a => a.owner === fx.program && Buffer.from(a.data, "base64").length === 1112)!;
  const pool = account.address;
  const original = account.data;
  const data = Buffer.from(original, "base64");
  const event = Buffer.alloc(196);
  event.write("e445a52e51cb9a1dbd4233a826507599", "hex");
  event.set(encode.encode(pool), 16);
  event[49] = data[484];
  data.copy(event, 100, 456, 472);
  data.fill(0, 456, 472);
  account.data = data.toString("base64");
  const vaults = [232, 264].map(i => base58.decode(data.subarray(i, i + 32)));
  const keys = [...vaults, fx.program];
  const balances = vaults.map((address, accountIndex) => {
    const vault = fx.accounts.find(a => a.address === address)!;
    const bytes = Buffer.from(vault.data, "base64");
    return { accountIndex, programId: vault.owner, mint: base58.decode(bytes.subarray(0, 32)),
      owner: base58.decode(bytes.subarray(32, 64)), uiTokenAmount: { amount: bytes.readBigUInt64LE(64).toString() } };
  });
  const pre = tokenBalances(keys, balances);
  const history = [{ slot: fx.slot - 2, signature: "prior", err: null }];
  const calls: string[] = [];
  const rpc = { async call(method: string, params: unknown[]): Promise<any> {
    calls.push(method);
    if (method === "getSignaturesForAddress") {
      assert.equal(params[0], pool);
      assert.equal((params[1] as any).before, fx.signature);
      return history;
    }
    const entry = history.find(e => e.signature === params[0])!;
    const payload = entry.signature === "claim" ? Buffer.from(event.subarray(0, 128)) : event;
    if (entry.signature === "claim") payload.write("c6b6b734610c3138", 8, "hex");
    return {
      slot: entry.slot,
      transaction: { signatures: [entry.signature], message: { accountKeys: vaults } },
      meta: { err: null, loadedAddresses: { writable: [], readonly: [fx.program] },
        innerInstructions: [{ instructions: [{ programIdIndex: 2, data: base58.decode(payload) }] }],
        preTokenBalances: balances, postTokenBalances: balances },
    };
  }};
  const writable = new Set([pool]);
  return { fx, account, original, event, pre, history, rpc, calls, writable };
}

test("Meteora restores the prior swap price across a verified fee claim without changing expected results", async () => {
  const { fx, account, original, pre, history, rpc, calls, writable } = setup();
  const recorded = structuredClone(fx.onchain);
  history.unshift({ slot: fx.slot - 1, signature: "claim", err: null });
  await restoreMeteoraPrice(fx, pre, rpc, writable);
  assert.equal(account.data, original);
  assert.deepEqual(fx.onchain, recorded);
  assert.match(fx.notes.at(-1)!, /finalized swap.*prior/);
  assert.deepEqual(calls, ["getSignaturesForAddress", "getTransaction", "getTransaction"]);
});

test("Meteora leaves unknown, inconsistent or ambiguous history alone", async () => {
  for (const change of [
    ({ pre }) => { pre[1].amount = "999999999"; },
    ({ event }) => { event[8] ^= 1; },
    ({ event }) => { event[16] ^= 1; },
    ({ event }) => { event.fill(0, 100, 116); },
    ({ history, fx }) => { history[0].slot = fx.slot; },
    ({ history }) => { history.push({ ...history[0], signature: "other" }); },
    ({ rpc }) => { rpc.call = async () => { throw new Error("unavailable"); }; },
  ] as Array<(sample: ReturnType<typeof setup>) => void>) {
    const sample = setup();
    change(sample);
    const before = sample.account.data;
    await restoreMeteoraPrice(sample.fx, sample.pre, sample.rpc, sample.writable);
    assert.equal(sample.account.data, before);
  }
});

test("read-only pools, archive captures, non-deposits and ambiguous pools require no extra RPC calls", async () => {
  const { fx, account, pre, rpc, calls, writable } = setup();
  await restoreMeteoraPrice(fx, pre, rpc, new Set());
  fx.state.kind = "archive";
  await restoreMeteoraPrice(fx, pre, rpc, writable);
  fx.state.kind = "latest";
  const logs = fx.onchain.logs;
  fx.onchain.logs = logs.map(l => l.replace("Instruction: AddLiquidity", "Instruction: RemoveLiquidity"));
  await restoreMeteoraPrice(fx, pre, rpc, writable);
  fx.onchain.logs = logs.map(l => l.replace("Instruction: AddLiquidity", "Instruction: Swap"));
  await restoreMeteoraPrice(fx, pre, rpc, writable);
  fx.onchain.logs = logs;
  fx.accounts.push({ ...account, address: "11111111111111111111111111111112" });
  await restoreMeteoraPrice(fx, pre, rpc, writable);
  assert.deepEqual(calls, []);
});

test("Meteora tolerates missing innerInstructions and short instruction data", async () => {
  for (const patch of [
    (tx: any) => { tx.meta.innerInstructions = null; },
    (tx: any) => { tx.meta.innerInstructions = [{ instructions: [{ programIdIndex: 2, data: base58.decode(Buffer.from("e445a52e51cb9a1d0102", "hex")) }] }]; },
  ]) {
    const sample = setup();
    const origCall = sample.rpc.call.bind(sample.rpc);
    sample.rpc.call = async (method, params) => {
      const res = await origCall(method, params);
      if (method === "getTransaction") patch(res);
      return res;
    };
    const before = sample.account.data;
    await restoreMeteoraPrice(sample.fx, sample.pre, sample.rpc, sample.writable);
    assert.equal(sample.account.data, before);
    assert.ok(!sample.fx.notes.some((n) => n.includes("unavailable")), "should return cleanly without throwing");
  }
});
