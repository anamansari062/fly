import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSlots, runReplay } from "../src/runner.js";
import { trimElf, loadFixture, sha256, readProgramElf, isSolanaElf } from "../src/fixture.js";
import { compare } from "../src/compare.js";
import { formatOnchainError, type RunResult } from "../src/simulate.js";
import { parseJsonLossless } from "../src/rpc.js";

const EX = "examples/memo";
const FIXTURES = `${EX}/fixtures`;
const quiet = () => {};

test("parseSlots: lists, ranges, dedupe, errors", () => {
  assert.deepEqual(parseSlots("10,11 12"), [10, 11, 12]);
  assert.deepEqual(parseSlots(["5-7", "6"]), [5, 6, 7]);
  assert.throws(() => parseSlots("abc"), /Not a slot/);
  assert.throws(() => parseSlots("9-1"), /ascending/);
  assert.throws(() => parseSlots(""), /at least one/);
});

test("parseJsonLossless keeps u64 values exact", () => {
  const v = parseJsonLossless('{"rentEpoch":18446744073709551615,"lamports":5}');
  assert.equal(v.rentEpoch, 18446744073709551615n);
  assert.equal(v.lamports, 5);
});

test("formatOnchainError matches LiteSVM formatting", () => {
  assert.equal(formatOnchainError({ InstructionError: [2, { Custom: 6034 }] }), "Instruction 2: Custom(6034 / 0x1792)");
  assert.equal(formatOnchainError({ InstructionError: [0, "InvalidInstructionData"] }), "Instruction 0: InvalidInstructionData");
  assert.equal(formatOnchainError(null), null);
});

test("trimElf drops zero padding only", () => {
  const elf = new Uint8Array(readFileSync(`${EX}/memo-candidate.so`));
  assert.equal(trimElf(elf).length, elf.length, "an unpadded build is unchanged");
  const padded = new Uint8Array(elf.length + 4096);
  padded.set(elf);
  assert.equal(sha256(trimElf(padded)), sha256(elf), "padding is removed");
  const dirty = padded.slice();
  dirty[dirty.length - 1] = 1;
  assert.equal(trimElf(dirty).length, dirty.length, "non-zero tail is kept");
});

function fakeRun(over: Partial<RunResult>): RunResult {
  return { label: "x", programSha: "00", ok: true, err: null, computeUnits: 100, logs: ["Program P invoke [1]", "Program P success"], returnData: null, post: new Map(), ...over };
}

test("compare: verdict ladder", () => {
  const f = join(FIXTURES, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  const { fx } = loadFixture(join(f, readdirSync(f)[0]));
  const fxP = { ...fx, program: "P" };
  const base = fakeRun({});
  assert.equal(compare(fxP, "f", base, fakeRun({})).diff!.verdict, "IDENTICAL");
  assert.equal(compare(fxP, "f", base, fakeRun({ computeUnits: 90 })).diff!.verdict, "CU_CHANGED");
  assert.equal(compare(fxP, "f", base, fakeRun({ logs: ["Program P invoke [1]", "Program log: hi", "Program P success"] })).diff!.verdict, "LOGS_CHANGED");
  assert.equal(compare(fxP, "f", base, fakeRun({ returnData: { programId: "P", data: "AQ==" } })).diff!.verdict, "BEHAVIOR_CHANGED");
  assert.equal(compare(fxP, "f", base, fakeRun({ ok: false, err: "Instruction 0: Custom(1 / 0x1)" })).diff!.verdict, "BREAKING");
  assert.equal(compare(fxP, "f", fakeRun({ ok: false, err: "e" }), fakeRun({})).diff!.verdict, "FIXED");
  assert.equal(compare(fxP, "f", fakeRun({ ok: false, err: "e", logs: [] }), fakeRun({ ok: false, err: "e", logs: [] })).diff!.verdict, "NOT_REACHED");
  const withState = (b: number) => fakeRun({ post: new Map([["A", { lamports: 1n, owner: "o", data: new Uint8Array([b]) }]]) });
  const d = compare(fxP, "f", withState(1), withState(2)).diff!;
  assert.equal(d.verdict, "BEHAVIOR_CHANGED");
  assert.deepEqual(d.accountChanges[0].data, { baselineLen: 1, candidateLen: 1, bytesDiffering: 1, firstOffset: 0 });
});

test("replay: bundled mainnet fixtures reproduce chain exactly", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const r = await runReplay({ fixtures: [FIXTURES], outDir: out }, quiet);
    assert.equal(r.results.length, 4);
    for (const x of r.results) assert.equal(x.fidelity.verdict, "EXACT", `${x.signature} should replay exactly`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("replay: same build as candidate is IDENTICAL", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const f = join(FIXTURES, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
    const { fx, dir } = loadFixture(join(f, readdirSync(f)[0]));
    const memo = fx.programs.find((p) => p.programId === fx.program)!;
    const r = await runReplay({ fixtures: [FIXTURES], candidate: join(dir, memo.file), outDir: out }, quiet);
    for (const x of r.results) assert.equal(x.diff!.verdict, "IDENTICAL");
    assert.equal(r.summary.breaking, 0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("Super mode example replays every deposit exactly and catches the minimum-deposit regression", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const fixtures = ["examples/meteora/fixtures"];
    const baseline = await runReplay({ fixtures, outDir: out }, quiet);
    assert.equal(baseline.summary.outcome, "BASELINE");
    assert.deepEqual(baseline.summary.fidelity, { EXACT: 3 });
    const run = await runReplay({ fixtures, candidate: "examples/meteora/minimum-deposit.so", outDir: out }, quiet);
    assert.equal(run.summary.outcome, "BREAKING");
    assert.deepEqual(run.summary.fidelity, { EXACT: 3 });
    assert.equal(run.summary.inconclusive, 0);
    assert.equal(run.ctx.skipped.length, 0);
    assert.equal(run.summary.market!.eventsTested, 3);
    assert.equal(run.summary.market!.usdTested, run.summary.market!.usdTotal);
    assert.equal(run.summary.market!.eventsBreaking, 1);
    const failed = run.results.filter(r => !r.candidate?.ok);
    assert.deepEqual(failed.map(r => r.slot), [481656267]);
    assert.equal(failed[0].diff!.verdict, "BREAKING");
    assert.ok(failed[0].candidate!.logs.some(line => line.includes("Deposit below minimum")));
    const event = failed[0].markets![0];
    assert.equal(event.kind, "add");
    assert.equal(event.quote.amount, "0.00034558");
    assert.equal(run.summary.market!.usdBreaking, event.volumeUsd);
    assert.match(readFileSync(run.report.md, "utf8"), /0\.00034558 WBTC/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("replay: demo candidate breaks the long memo", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const r = await runReplay({ fixtures: [FIXTURES], candidate: `${EX}/memo-candidate.so`, outDir: out }, quiet);
    assert.equal(r.summary.breaking, 1);
    const broken = r.results.find((x) => x.diff!.verdict === "BREAKING")!;
    assert.match(broken.candidate!.err!, /InvalidInstructionData/);
    assert.ok(broken.diff!.logDiff.some((l) => l.op === "+" && l.line.includes("Memo too long")));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- regressions from the Codex review

import { spawnSync } from "node:child_process";
import { cpSync, writeFileSync, mkdirSync } from "node:fs";
import { validateFixture, alignLamportsToChain } from "../src/fixture.js";

const firstFixture = () => {
  const f = join(FIXTURES, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  return loadFixture(join(f, readdirSync(f).sort()[0]));
};

test("parseSlots rejects unsafe integers instead of looping forever", () => {
  assert.throws(() => parseSlots("9007199254740993-9007199254740995"), /out of range/);
  assert.throws(() => parseSlots("1-51"), /at most 50/);
  assert.equal(parseSlots("1-50").length, 50);
});

test("error formats agree for index-carrying errors", () => {
  assert.equal(formatOnchainError({ DuplicateInstruction: 3 }), "DuplicateInstruction(3)");
  assert.equal(formatOnchainError({ InsufficientFundsForRent: { account_index: 2 } }), "InsufficientFundsForRent(account 2)");
});

test("only runtime metering lines are CU-normalized", () => {
  const { fx } = firstFixture();
  const fxP = { ...fx, program: "P" };
  const base = fakeRun({ logs: ["Program P invoke [1]", "Program log: consumed 5 of 9 compute units", "Program P consumed 10 of 200 compute units", "Program P success"] });
  const cuOnly = fakeRun({ logs: ["Program P invoke [1]", "Program log: consumed 5 of 9 compute units", "Program P consumed 12 of 200 compute units", "Program P success"], computeUnits: 102 });
  assert.equal(compare(fxP, "f", base, cuOnly).diff!.verdict, "CU_CHANGED");
  const msg = fakeRun({ logs: ["Program P invoke [1]", "Program log: consumed 6 of 9 compute units", "Program P consumed 10 of 200 compute units", "Program P success"] });
  assert.equal(compare(fxP, "f", base, msg).diff!.verdict, "LOGS_CHANGED");
});

test("truncated logs never claim NOT_REACHED", () => {
  const { fx } = firstFixture();
  const r = fakeRun({ ok: false, err: "e", logs: ["Log truncated"] });
  assert.notEqual(compare({ ...fx, program: "P" }, "f", r, r).diff!.verdict, "NOT_REACHED");
});

test("validateFixture rejects injected fields and escaping program paths", () => {
  const { fx } = firstFixture();
  const bad = (patch: (f: any) => void) => {
    const copy = structuredClone(fx) as any;
    patch(copy);
    assert.throws(() => validateFixture(copy), /invalid fixture/);
  };
  bad((f) => (f.slot = "<img src=x onerror=alert(1)>"));
  bad((f) => (f.program = "../../etc"));
  bad((f) => (f.programs[0].file = "../../../../etc/programs/" + f.programs[0].sha256 + ".so"));
  bad((f) => (f.programs[0].file = "../programs/" + "0".repeat(64) + ".so"));
  bad((f) => (f.notes = [{}]));
});

test("alignLamportsToChain fixes lamports and drops not-yet-created accounts", () => {
  const { fx } = firstFixture();
  const copy = structuredClone(fx);
  const i = copy.accountKeys.indexOf(copy.accounts[0].address);
  copy.accounts[0].lamports = "1";
  copy.accounts.push({ address: copy.accountKeys[i === 0 ? 1 : 0], lamports: "5", owner: copy.accounts[0].owner, executable: false, rentEpoch: "0", data: "" });
  copy.onchain.preBalances[copy.accountKeys.indexOf(copy.accounts[1].address)] = "0";
  assert.ok(alignLamportsToChain(copy));
  assert.equal(copy.accounts[0].lamports, fx.onchain.preBalances[i]);
  assert.equal(copy.accounts.length, 1);
});

test("a candidate that can't load is NOT_RUN, excluded from CU totals, and fails the CLI", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const broken = join(out, "broken.so");
    writeFileSync(broken, readFileSync(`${EX}/memo-candidate.so`).subarray(0, 256));
    const r = await runReplay({ fixtures: [FIXTURES], candidate: broken, outDir: out }, quiet);
    assert.ok(r.results.every((x) => x.diff!.verdict === "NOT_RUN"));
    assert.equal(r.summary.computeUnits, null);
    const cli = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "replay", FIXTURES, "-c", broken, "-o", out], { encoding: "utf8" });
    assert.equal(cli.status, 1, cli.stderr);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a build override across several programs is refused", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    cpSync(FIXTURES, join(out, "fx"), { recursive: true });
    const { fx } = firstFixture();
    const other = { ...structuredClone(fx), program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" };
    mkdirSync(join(out, "fx", other.program), { recursive: true });
    writeFileSync(join(out, "fx", other.program, "x.json"), JSON.stringify(other));
    await assert.rejects(runReplay({ fixtures: [join(out, "fx")], candidate: `${EX}/memo-candidate.so`, outDir: out }, quiet), /cover 2 programs/);
    const ok = await runReplay({ fixtures: [join(out, "fx")], program: fx.program, candidate: `${EX}/memo-candidate.so`, outDir: out }, quiet);
    assert.equal(ok.results.length, 4);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- CoinGecko scenarios

import { createServer } from "node:http";
import { liquidityEvents, poolInfo, selectEvents, toMarketEvent, describeEvent, type LiquidityEvent, type PoolInfo } from "../src/coingecko.js";
import { summarize, marketVerdict, md as mdEscape } from "../src/report.js";
import { poolOptions } from "../src/runner.js";
import { previousMarkets } from "../src/fixture.js";

const SIG = (n: number | string) => `5${String(n).padStart(87, "1")}`.replace(/0/g, "z");
const POOL: PoolInfo = { address: "2nCQfKbcSFVjvzLsrAjLg1sWenrKDtwWuQ4KCdG53C7t", network: "solana", name: "T / SOL", dex: "PumpSwap", baseSymbol: "T", quoteSymbol: "SOL" };
const ev = (slot: number, usd: number, sig = `sig${slot}x${usd}`, id = `${sig}:${usd}`, kind: "add" | "remove" = "remove"): LiquidityEvent => ({
  id, slot, signature: sig, kind, timestamp: "2026-10-16T10:53:26Z", from: "", baseToken: "3GP5xgK7cdSeWkgmcAh4vomARuDYoWi89saU3AKZnhKm", baseAmount: "1.5",
  quoteToken: "So11111111111111111111111111111111111111112", quoteAmount: "2", basePriceUsd: 1, quotePriceUsd: 100, volumeUsd: usd,
});

test("selectEvents ranks by USD or recency and dedupes by event id", () => {
  const evs = [ev(10, 5), ev(11, 500), ev(12, 50), ev(11, 500, "sig11x500")];
  assert.deepEqual(selectEvents(evs, { limit: 2, rank: "volume" }).map((e) => e.volumeUsd), [500, 50]);
  assert.deepEqual(selectEvents(evs, { limit: 2, rank: "recent" }).map((e) => e.slot), [12, 11]);
  assert.equal(selectEvents(evs, { limit: 10, rank: "volume" }).length, 3);
  // A deposit and a withdrawal in one transaction are two events: ranking must not drop the bigger one.
  const shared = [ev(20, 5, "same", "e1", "add"), ev(20, 500, "same", "e2", "remove")];
  assert.deepEqual(selectEvents(shared, { limit: 10, rank: "volume" }).map((e) => e.id), ["e2", "e1"]);
});

test("pool options: explicit values are validated, not clamped or replaced", () => {
  const pool = POOL.address;
  assert.deepEqual(poolOptions({ pool }), { kind: "remove", rank: "volume", minUsd: undefined, limit: 10, scan: 100 });
  assert.throws(() => poolOptions({ pool, limit: 51 }), /--limit/);
  assert.throws(() => poolOptions({ pool, limit: 0 }), /--limit/);
  assert.throws(() => poolOptions({ pool, minUsd: NaN }), /--min-usd/);
  assert.throws(() => poolOptions({ pool, rank: "biggest" as any }), /--rank/);
  assert.throws(() => poolOptions({ pool, limit: 20, scan: 10 }), /--scan/);
  assert.throws(() => poolOptions({ pool: "nope" }), /pool address/);
});

test("CoinGecko client: documented response shape, pagination, auth header, pool names", async () => {
  const POOL_OK = "73RprAQoNNjijUHswghSgVVv4GZZeVk7m7HQWpEdizqB";
  const POOL_LOOP = "8wUyB7kWLzXdKv7x4bVBYNCmLGK2gQm6nGLPdnRJv8Sx";
  const POOL_BAD = "3GP5xgK7cdSeWkgmcAh4vomARuDYoWi89saU3AKZnhKm";
  const seen: { path: string; key: string | undefined; cursor: string | null }[] = [];
  const attrs = (n: number) => ({
    block_number: 457611113 + n, tx_hash: SIG(n), tx_from_address: "8wUyB7kWLzXdKv7x4bVBYNCmLGK2gQm6nGLPdnRJv8Sx", block_timestamp: "2026-10-16T10:53:26Z", kind: "remove",
    base_token_address: "3GP5xgK7cdSeWkgmcAh4vomARuDYoWi89saU3AKZnhKm", base_token_amount: "131587980.65415", quote_token_address: "So11111111111111111111111111111111111111112",
    quote_token_amount: "187.258906", base_token_price_in_usd: "0.0001417", quote_token_price_in_usd: "106.496866", volume_in_usd: String(1000 * n),
  });
  const srv = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    seen.push({ path: u.pathname, key: req.headers["x-cg-pro-api-key"] as string, cursor: u.searchParams.get("cursor") });
    res.setHeader("content-type", "application/json");
    if (u.pathname.includes(`/pools/${POOL_LOOP}/`)) {
      // Misbehaving API: the same cursor forever, with only unusable rows (an infinite volume).
      res.end(JSON.stringify({ data: [{ id: "x", attributes: { ...attrs(9), volume_in_usd: "1e309" } }], meta: { next_cursor: "same" } }));
    } else if (u.pathname.includes(`/pools/${POOL_BAD}`)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "unsupported" }));
    } else if (u.pathname.endsWith("/liquidity_events")) {
      const page2 = u.searchParams.get("cursor") === "c2";
      res.end(JSON.stringify({ data: (page2 ? [3] : [1, 2]).map((n) => ({ id: String(n), type: "liquidity_event", attributes: attrs(n) })), meta: { next_cursor: page2 ? null : "c2" } }));
    } else {
      res.end(JSON.stringify({
        data: { attributes: { name: "PEPE / SOL" }, relationships: { base_token: { data: { id: "t1" } }, quote_token: { data: { id: "t2" } }, dex: { data: { id: "pumpswap" } } } },
        included: [{ id: "t1", attributes: { symbol: "PEPE" } }, { id: "t2", attributes: { symbol: "SOL" } }, { id: "pumpswap", attributes: { name: "PumpSwap" } }],
      }));
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  const prev = process.env.FLY_COINGECKO_URL;
  process.env.FLY_COINGECKO_URL = `http://127.0.0.1:${port}`;
  try {
    const events = await liquidityEvents({ apiKey: "k", pool: POOL_OK, kind: "remove", limit: 10 });
    assert.equal(events.length, 3, "follows next_cursor");
    assert.equal(events[0].slot, 457611114);
    assert.equal(events[0].quotePriceUsd, 106.496866);
    assert.ok(seen.every((s) => s.key === "k"), "sends x-cg-pro-api-key");
    const info = await poolInfo("k", POOL_OK);
    assert.deepEqual([info.name, info.baseSymbol, info.quoteSymbol, info.dex], ["PEPE / SOL", "PEPE", "SOL", "PumpSwap"]);
    const m = toMarketEvent(events[2], info);
    assert.match(describeEvent(m), /^withdrawal \$3,000: 131,587,980\.6542 PEPE \+ 187\.2589 SOL$/);
    assert.equal(m.id, "3");
    const before = seen.length;
    assert.deepEqual(await liquidityEvents({ apiKey: "k", pool: POOL_LOOP, limit: 500 }), [], "drops infinite USD");
    assert.equal(seen.length - before, 2, "stops when the cursor repeats");
    await assert.rejects(liquidityEvents({ apiKey: "k", pool: POOL_BAD, limit: 1 }), /CoinGecko HTTP 400/);
    await assert.rejects(liquidityEvents({ apiKey: "k", pool: "../bad", limit: 1 }), /Invalid pool address/);
  } finally {
    if (prev === undefined) delete process.env.FLY_COINGECKO_URL;
    else process.env.FLY_COINGECKO_URL = prev;
    srv.close();
  }
});

/** Copy the bundled fixtures and attach synthetic (test-only) market events: the long-memo tx is a $50k withdrawal. */
function pricedFixtures(out: string, pool: PoolInfo = POOL) {
  cpSync(FIXTURES, join(out, "fx"), { recursive: true });
  const dir = join(out, "fx", "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  for (const f of readdirSync(dir)) {
    const fx = JSON.parse(readFileSync(join(dir, f), "utf8"));
    const big = f.includes("2LhuFhzx");
    fx.markets = [toMarketEvent(ev(fx.slot, big ? 50_000 : 100, fx.signature), pool)];
    writeFileSync(join(dir, f), JSON.stringify(fx));
  }
  return { root: join(out, "fx"), dir };
}

test("market totals: USD tested and USD the candidate breaks", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const { root, dir } = pricedFixtures(out);
    // Overlapping inputs (the folder plus a file inside it) must not double-count.
    const one = join(dir, readdirSync(dir).find((f) => f.includes("2LhuFhzx"))!);
    const r = await runReplay({ fixtures: [root, one], candidate: `${EX}/memo-candidate.so`, outDir: out }, quiet);
    assert.equal(r.results.length, 4);
    const s = summarize(r.results);
    assert.equal(s.market!.events, 4);
    assert.equal(s.market!.usdTested, 50_300);
    assert.equal(s.market!.usdBreaking, 50_000);
    assert.equal(s.market!.largestBreaking!.volumeUsd, 50_000);
    assert.equal(marketVerdict(s)!.tone, "bad");
    const md = readFileSync(r.report.md, "utf8");
    assert.match(md, /breaks 1 event worth \$50,000/);
    assert.match(md, /\| withdraw \$50,000 \|/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a candidate that never ran is untested, not a green market result", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const { root } = pricedFixtures(out);
    const broken = join(out, "broken.so");
    writeFileSync(broken, readFileSync(`${EX}/memo-candidate.so`).subarray(0, 256));
    const r = await runReplay({ fixtures: [root], candidate: broken, outDir: out }, quiet);
    const s = summarize(r.results);
    assert.equal(s.market!.usdTested, 0);
    assert.equal(s.market!.usdUntested, 50_300);
    assert.equal(marketVerdict(s)!.tone, "warn");
    assert.doesNotMatch(readFileSync(r.report.md, "utf8"), /breaks none/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("market text can't rewrite the Markdown report", async () => {
  assert.equal(mdEscape("a | b\n# h"), "a \\| b \\# h");
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const { root } = pricedFixtures(out, { ...POOL, name: "X | ## pwn [link](http://e) `", baseSymbol: "<img>" });
    const r = await runReplay({ fixtures: [root], candidate: `${EX}/memo-candidate.so`, outDir: out }, quiet);
    const md = readFileSync(r.report.md, "utf8");
    assert.doesNotMatch(md, /X \| ##/);
    assert.doesNotMatch(md, /<img>/);
    assert.doesNotMatch(md, /\]\(http:\/\/e/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("validateFixture rejects malformed market events", () => {
  const { fx } = firstFixture();
  const good = toMarketEvent(ev(1, 10), POOL);
  const bad = (patch: (m: any) => void) => {
    const copy = structuredClone(fx) as any;
    copy.markets = [structuredClone(good)];
    patch(copy.markets[0]);
    return copy;
  };
  assert.doesNotThrow(() => validateFixture(bad(() => {})));
  assert.throws(() => validateFixture(bad((m) => (m.pool = "<script>"))), /invalid fixture: market/);
  assert.throws(() => validateFixture(bad((m) => (m.volumeUsd = -5))), /market.volumeUsd/);
  assert.throws(() => validateFixture(bad((m) => (m.base.amount = "1e"))), /market amount/);
  assert.throws(() => validateFixture(bad((m) => (m.poolName = "a\nb"))), /market pool/);
  assert.throws(() => validateFixture({ ...structuredClone(fx), markets: good }), /invalid fixture: markets/);
});

test("re-capturing a transaction keeps its saved CoinGecko events", () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const { dir } = pricedFixtures(out);
    const f = join(dir, readdirSync(dir)[0]);
    const fx = JSON.parse(readFileSync(f, "utf8"));
    assert.equal(previousMarkets(f, fx.signature)![0].volumeUsd, fx.markets[0].volumeUsd);
    assert.equal(previousMarkets(f, "other"), undefined);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

import { LatestState, ArchiveState } from "../src/state.js";
import { Rpc, RpcError } from "../src/rpc.js";
import * as zlib from "node:zlib";
import { alignTokenAmounts, tokenBalances, tokenAmount } from "../src/fixture.js";
import { getBase58Decoder } from "@solana/kit";
import { explain, toMarkdown } from "../src/report.js";

test("two matching replay failures on a successful withdrawal are inconclusive across CLI, Markdown and JSON", () => {
  const out = mkdtempSync(join(tmpdir(), "fly-"));
  try {
    const { dir } = pricedFixtures(out);
    const file = join(
      dir,
      readdirSync(dir).find((f) => f.includes("2LhuFhzx"))!,
    );
    const candidate = EX + "/memo-candidate.so";
    const cli = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "replay", file, "-b", candidate, "-c", candidate, "-o", out, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(cli.status, 1, cli.stderr);
    const { report, summary } = JSON.parse(cli.stdout);
    const data = JSON.parse(readFileSync(report.json, "utf8"));
    assert.deepEqual(data.summary, summary);
    assert.equal(data.results[0].diff.verdict, "IDENTICAL");
    assert.equal(data.results[0].comparison, "INCONCLUSIVE");
    assert.equal(data.results[0].conclusive, false);
    assert.equal(summary.outcome, "INCONCLUSIVE");
    assert.equal(summary.market.usdDiverged, 50000);
    assert.equal(summary.market.usdUntested, 50000);
    assert.equal(summary.market.usdTested, 0);
    assert.equal(summary.computeUnits, null);
    assert.equal(marketVerdict(summary)?.tone, "warn");
    const markdown = readFileSync(report.md, "utf8");
    assert.match(markdown, /INCONCLUSIVE/);
    assert.doesNotMatch(markdown, /breaks none|without a failure/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("zero-value divergence, skipped scenarios and mixed outcomes cannot produce a green market summary", () => {
  const { fx } = firstFixture();
  const priced = { ...fx, program: "P", accountKeys: [], markets: [toMarketEvent(ev(fx.slot, 0, fx.signature), POOL)] };
  const base = fakeRun({}),
    failed = fakeRun({ ok: false, err: "fail" });
  const unreliable = compare(priced, "f", failed, failed);
  const exact = compare(priced, "f", base, base);
  const broken = compare(priced, "f", base, failed);
  assert.equal(summarize([exact]).outcome, "IDENTICAL");
  const stale = { ...exact, fidelity: { ...exact.fidelity, staleAccounts: [{ address: "P", snapshot: "1", onchain: "2" }] } };
  assert.equal(summarize([stale]).outcome, "INCONCLUSIVE");
  const mixed = summarize([unreliable, exact]);
  assert.equal(mixed.outcome, "INCONCLUSIVE");
  assert.equal(mixed.market!.eventsTested, 1);
  assert.equal(mixed.market!.eventsDiverged, 1);
  assert.equal(marketVerdict(mixed)?.tone, "warn");
  const ctx = {
    scenario: {
      source: "coingecko" as const,
      kind: "add" as const,
      pool: "P",
      poolName: null,
      dex: null,
      rank: "volume" as const,
      minUsd: null,
      eventsSelected: 2,
      eventsFetched: 2,
      usdSelected: 50,
    },
    skipped: [],
  };
  const partial = summarize([exact], ctx);
  assert.equal(partial.market!.usdUntested, 50);
  assert.equal(partial.outcome, "INCONCLUSIVE");
  assert.equal(summarize([broken, unreliable]).outcome, "BREAKING");
  assert.equal(summarize([exact], { skipped: [{ slot: 1, reason: "RPC failure", incomplete: true }] }).outcome, "INCONCLUSIVE");
  assert.equal(summarize([exact], { skipped: [{ slot: 1, reason: "outside sample" }] }).outcome, "IDENTICAL");
  assert.equal(summarize([]).outcome, "INCONCLUSIVE");
  const baseline = summarize([compare(priced, "f", base, null)]);
  assert.equal(baseline.outcome, "BASELINE");
  assert.equal(baseline.market!.eventsTested, 0);
  assert.match(explain(baseline, false), /No candidate/);
});

test(
  "RPC compression decodes exact bytes and never treats bad data as an empty account",
  { skip: !zlib.zstdCompressSync },
  async () => {
    const raw = Buffer.alloc(1024 * 1024, 0);
    raw.write("program");
    const compressed = zlib.zstdCompressSync(raw).toString("base64");
    const rpc = new Rpc("http://unused");
    rpc.call = async (_method, params): Promise<any> => {
      assert.equal((params[1] as any).encoding, "base64+zstd");
      return { value: [{ lamports: "9007199254740993", space: raw.length, data: [compressed, "base64+zstd"] }, null] };
    };
    const state = new LatestState(rpc);
    const result = await state.getAccounts(["P", "Q"], 1);
    assert.deepEqual(Buffer.from(result.get("P")!.data), raw);
    assert.equal(result.get("P")!.lamports, 9007199254740993n);
    assert.equal(result.get("Q"), null);
    rpc.call = async (): Promise<any> => ({ value: [{ lamports: 1, space: 10, data: [compressed, "base64+zstd"] }] });
    await assert.rejects(state.getAccounts(["R"], 1), /Incomplete RPC/);
  },
);

test("latest RPC remembers a base64 fallback, caches accounts, and propagates unrelated failures", async () => {
  const seen: string[] = [];
  const rpc = new Rpc("http://unused");
  rpc.call = async (method, params): Promise<any> => {
    const enc = (params[1] as any).encoding;
    seen.push(enc);
    if (enc === "base64+zstd") throw new RpcError(-32602, "Invalid params", method);
    return { value: [{ lamports: 0, data: ["AQ==", "base64"] }] };
  };
  const state = new LatestState(rpc);
  assert.equal((await state.getAccounts(["P"], 1)).get("P")!.data[0], 1);
  assert.equal((await state.getAccounts(["Q"], 1)).get("Q")!.data[0], 1);
  // Repeat lookup for P should hit the in-memory cache with no extra RPC call.
  assert.equal((await state.getAccounts(["P"], 1)).get("P")!.data[0], 1);
  assert.deepEqual(
    seen,
    typeof zlib.zstdDecompressSync === "function" ? ["base64+zstd", "base64", "base64"] : ["base64", "base64"],
  );
  rpc.call = async () => {
    throw new RpcError(-32000, "unavailable", "getMultipleAccounts");
  };
  await assert.rejects(new LatestState(rpc).getAccounts(["P"], 1), /unavailable/);
});

test("archive reads the preceding slot, caches per slot, and refuses a provider returning newer state", async () => {
  const rpc = new Rpc("http://unused");
  const state = new ArchiveState(rpc);
  let context = 8;
  let calls = 0;
  rpc.call = async (method, params): Promise<any> => {
    calls++;
    assert.equal(method, "getAccountInfo");
    assert.deepEqual(params[1], { slot: 8, encoding: "base64" });
    return { context: { slot: context }, value: null };
  };
  assert.equal((await state.getAccounts(["P"], 9)).get("P"), null);
  assert.equal((await state.getAccounts(["P"], 9)).get("P"), null);
  assert.equal(calls, 1, "repeat lookup at the same slot is cached");
  context = 20;
  await assert.rejects(state.getAccounts(["Q"], 9), /newer slot/);
});

test("recorded SPL amounts restore only matching latest-state accounts and catch a false success", () => {
  const { fx } = firstFixture();
  const program = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const data = Buffer.alloc(165);
  data.fill(2, 0, 32);
  data.fill(3, 32, 64);
  data[108] = 1;
  const b58 = getBase58Decoder();
  const meta = {
    accountIndex: 0,
    programId: program,
    mint: b58.decode(data.subarray(0, 32)),
    owner: b58.decode(data.subarray(32, 64)),
    uiTokenAmount: { amount: "18446744073709551615" },
  };
  const balances = tokenBalances(fx.accountKeys, [meta]);
  assert.equal(balances.length, 1);
  const a = {
    address: fx.accountKeys[0],
    lamports: "1",
    executable: false,
    owner: program,
    rentEpoch: "0",
    data: data.toString("base64"),
  };
  fx.accounts = [a];
  fx.state.kind = "archive";
  alignTokenAmounts(fx, balances);
  assert.equal(a.data, data.toString("base64"));
  fx.state.kind = "latest";
  alignTokenAmounts(fx, [{ ...balances[0], owner: meta.mint }]);
  assert.equal(a.data, data.toString("base64"));
  alignTokenAmounts(fx, balances);
  const restored = Buffer.from(a.data, "base64");
  assert.equal(tokenAmount({ owner: program, data: restored }, balances[0]), meta.uiTokenAmount.amount);
  assert.deepEqual(restored.subarray(72), data.subarray(72));
  fx.onchain.postTokens = balances;
  const base = fakeRun({ post: new Map([[a.address, { lamports: 1n, data, owner: program }]]) });
  const result = compare({ ...fx, program: "P" }, "f", base, fakeRun({ ok: false, err: "failed" }));
  assert.equal(result.fidelity.statusMatch, true);
  assert.equal(result.fidelity.verdict, "DIVERGED");
  assert.equal(result.fidelity.tokenMismatches.length, 1);
  assert.equal(result.diff!.verdict, "BREAKING");
  assert.equal(summarize([result]).breaking, 0);
  assert.equal(summarize([result]).outcome, "INCONCLUSIVE");
  assert.match(
    toMarkdown(
      {
        program: "P",
        slots: [fx.slot],
        stateSource: "latest",
        startedAt: new Date(),
        skipped: [],
        baselineLabel: "base",
        candidateLabel: "new",
      },
      [result],
    ),
    /Token balances after replay/,
  );
});

test("readProgramElf rejects symlinked .so files and symlinked programs directories", () => {
  const out = mkdtempSync(join(tmpdir(), "fly-symlink-"));
  try {
    const elf = new Uint8Array(readFileSync(`${EX}/memo-candidate.so`));
    const hash = sha256(elf);
    const realSo = join(out, "real.so");
    writeFileSync(realSo, elf);

    // Case 1: symlinked .so file inside a real programs/ directory
    const dir1 = join(out, "case1");
    mkdirSync(join(dir1, "programs"), { recursive: true });
    symlinkSync(realSo, join(dir1, "programs", `${hash}.so`));
    const prog1 = {
      programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
      loader: "BPFLoader2111111111111111111111111111111111",
      sha256: hash,
      file: `programs/${hash}.so`,
      bytes: elf.length,
    };
    assert.throws(() => readProgramElf(dir1, prog1), /regular file/);

    // Case 2: symlinked programs/ directory
    const realPrograms = join(out, "real-programs");
    mkdirSync(realPrograms, { recursive: true });
    writeFileSync(join(realPrograms, `${hash}.so`), elf);
    const dir2 = join(out, "case2");
    mkdirSync(dir2, { recursive: true });
    symlinkSync(realPrograms, join(dir2, "programs"));
    assert.throws(() => readProgramElf(dir2, prog1), /symlink/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("validateFixture enforces u64 bounds, header length, state.source text, and onchain.err size", () => {
  const { fx } = firstFixture();
  const bad = (patch: (f: any) => void, msg = /invalid fixture/) => {
    const copy = structuredClone(fx) as any;
    patch(copy);
    assert.throws(() => validateFixture(copy), msg);
  };
  bad((f) => (f.accounts[0].lamports = "18446744073709551616")); // u64 max + 1
  bad((f) => (f.onchain.preBalances[0] = "999999999999999999999"));
  bad((f) => {
    f.programs[0].programData = {
      address: f.programs[0].programId,
      lamports: "100",
      header: Buffer.alloc(10).toString("base64"), // must be 45 bytes
    };
  });
  bad((f) => (f.state.source = "rpc\x1b[31mred"));
  bad((f) => (f.onchain.err = "x".repeat(501)));
  bad((f) => (f.onchain.err = { msg: "x".repeat(1000) }));
  bad((f) => (f.onchain.err = ["not", "plain", "object"]));
});

test("isSolanaElf accepts valid sBPF ELFs and rejects non-sBPF or short buffers", () => {
  const realElf = new Uint8Array(readFileSync(`${EX}/memo-candidate.so`));
  assert.equal(isSolanaElf(realElf), true);

  // Synthetic EM_BPF (247) and EM_SBPF (263)
  const makeElf = (machine: number) => {
    const buf = new Uint8Array(64);
    buf[0] = 0x7f;
    buf[1] = 0x45;
    buf[2] = 0x4c;
    buf[3] = 0x46;
    buf[4] = 2;
    buf[5] = 1;
    buf[18] = machine & 0xff;
    buf[19] = (machine >> 8) & 0xff;
    return buf;
  };
  assert.equal(isSolanaElf(makeElf(247)), true);
  assert.equal(isSolanaElf(makeElf(263)), true);
  assert.equal(isSolanaElf(makeElf(62)), false); // x86_64
  assert.equal(isSolanaElf(realElf.subarray(0, 32)), false); // too short
  assert.equal(isSolanaElf(new Uint8Array(64)), false); // not ELF
});
