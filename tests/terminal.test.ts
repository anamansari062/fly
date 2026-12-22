import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runReplay } from "../src/runner.js";
import { errorName, renderSummary } from "../src/terminal.js";

const METEORA = "examples/meteora";
const FIXTURES = `${METEORA}/fixtures`;
const RECORDED = `${FIXTURES}/programs/ca7a32627e284798de74eab2c8c3fe5c904c02b282f93a3314d5ad5bc92e5a67.so`;
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const quiet = () => {};

async function replay(candidate?: string) {
  const out = mkdtempSync(join(tmpdir(), "fly-term-"));
  try {
    const run = await runReplay({ fixtures: [FIXTURES], candidate, outDir: out }, quiet);
    return plain(renderSummary(run.ctx, run.results, { width: 100 }));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

test("the default view leads with the broken deposit and the new log lines", async () => {
  const text = await replay(`${METEORA}/minimum-deposit.so`);
  assert.match(text, /program\s+Meteora DAMM v2/);
  assert.match(text, /Powered by CoinGecko API/);
  assert.match(text, /✗\s+deposit\s+\$31\.56\s+ddS8u4Kx…C1vx\s+now fails\s+InvalidInput \(6018\)/);
  assert.equal(text.match(/same behavior/g)?.length, 2);
  assert.match(text, /\+ Program log: Deposit below minimum of 40000 raw token B units/);
  assert.match(text, /− 9 baseline log lines never ran/);
  assert.match(text, /BREAKING\s+1 of 3 transactions now fails · \$31\.56 of \$184\.06 in real deposits/);
  assert.match(text, /baseline reproduced mainnet exactly on 3 of 3/);
  for (const line of text.split("\n")) assert.ok(line.length <= 100, `line wider than the terminal: ${line}`);
});

test("the control run is identical, and a baseline-only run reports replay accuracy", async () => {
  const control = await replay(RECORDED);
  assert.match(control, /IDENTICAL\s+all 3 transactions behaved the same/);
  assert.doesNotMatch(control, /now fails|differ/);
  const baseline = await replay();
  assert.equal(baseline.match(/matches mainnet/g)?.length, 3);
  assert.match(baseline, /BASELINE/);
  assert.doesNotMatch(baseline, /^\s+candidate\s/m);
});

test("error names prefer Anchor's error code over the raw instruction error", () => {
  assert.equal(errorName({ err: null, logs: [] }), "success");
  assert.equal(errorName({ err: "Instruction 3: Custom(6018 / 0x1782)", logs: ["Program log: AnchorError thrown in x.rs:1. Error Code: InvalidInput. Error Number: 6018. Error Message: Invalid input."] }), "InvalidInput (6018)");
  assert.equal(errorName({ err: "Instruction 0: InvalidInstructionData", logs: [] }), "InvalidInstructionData");
});

test("fly demo needs no keys, shows the patch, and exits 0 even though the replay is BREAKING", () => {
  const out = mkdtempSync(join(tmpdir(), "fly-demo-"));
  try {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "demo", "-o", out], {
      encoding: "utf8",
      env: { ...process.env, FLY_ENV_FILE: "/nonexistent", COINGECKO_API_KEY: "", ALCHEMY_API_KEY: "", NO_COLOR: "1" },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /The change under review/);
    assert.match(r.stdout, /\+\s+if token_b_amount < 40_000/);
    assert.match(r.stdout, /BREAKING/);
    assert.match(r.stderr, /exits 2 here/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a REVIEW run whose only difference is an existing failure doesn't claim compute changed", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-term-"));
  try {
    const run = await runReplay({ fixtures: [FIXTURES], candidate: RECORDED, outDir: out }, quiet);
    // Every candidate fails the way the baseline did: identical verdicts, but the candidate is not ok.
    const failed = run.results.map((r) => ({
      ...r,
      baseline: { ...r.baseline, ok: false, err: "Instruction 0: Custom(1 / 0x1)" },
      onchain: { ...r.onchain, ok: false, err: "Instruction 0: Custom(1 / 0x1)" },
      candidate: { ...r.candidate!, ok: false, err: "Instruction 0: Custom(1 / 0x1)" },
      markets: undefined,
    }));
    const text = plain(renderSummary({ ...run.ctx, scenario: undefined }, failed, { width: 100 }));
    assert.match(text, /REVIEW\s+no new failures · 3 of 3 failed the same way on both builds/);
    assert.doesNotMatch(text, /compute changed/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("renderSummary strips ANSI and OSC escape sequences from untrusted logs and errors", async () => {
  const out = mkdtempSync(join(tmpdir(), "fly-term-"));
  try {
    const run = await runReplay({ fixtures: [FIXTURES], candidate: `${METEORA}/minimum-deposit.so`, outDir: out }, quiet);
    const ansiLog = "Program log: \x1b[31mred\x1b[0m and \x1b]52;c;evil\x07bell";
    const ansiErr = "Instruction 0: \x1b]0;pwned title\x07Custom(6018)";
    const poisoned = run.results.map((r) =>
      r.diff?.verdict === "BREAKING"
        ? {
            ...r,
            candidate: { ...r.candidate!, err: ansiErr, logs: [ansiLog] },
            diff: {
              ...r.diff,
              logsChanged: true,
              logDiff: [{ op: "+" as const, line: ansiLog }],
            },
          }
        : r,
    );
    const rendered = renderSummary(
      { ...run.ctx, stateSource: "rpc \x1b[2Jclear", skipped: [{ slot: 1, reason: "bad \x1b]52;c;xx\x07" }] },
      poisoned,
      { width: 100 },
    );
    const stripped = plain(rendered);
    // No remaining ESC (\x1b) or BEL (\x07) control characters from injected sequences
    assert.doesNotMatch(stripped, /\x1b|\x07/);
    assert.match(stripped, /Program log:/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
