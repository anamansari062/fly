import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { POST } from "../api/run.js";
import { GET } from "../api/config.js";

const origin = "https://fly.example";
function submit(fields: Record<string, string | File>, from = origin) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  return POST(new Request(origin + "/api/run", {
    method: "POST", headers: { origin: from, "x-fly-test": "1" }, body,
  }));
}
async function report(fields: Record<string, string | File>) {
  const response = await submit(fields);
  assert.equal(response.status, 200);
  const result = JSON.parse((await response.text()).trim().split("\n").at(-1)!);
  assert.equal(result.type, "done");
  assert.ok(result.markdown);
  assert.ok(!JSON.stringify(result).includes(process.cwd()));
  return result.data;
}

test("public config contains only capabilities and the revision", async () => {
  const config = await GET().json();
  assert.equal(config.hosted, true);
  assert.ok(Object.keys(config).every(k => ["coingecko", "archive", "hosted", "revision"].includes(k)));
});

test("public endpoint rejects cross-origin requests, paths, invalid builds and excessive slots", async () => {
  assert.equal((await submit({ mode: "manual" }, "https://other.example")).status, 403);
  assert.equal((await submit({ mode: "pool", sample: "1", build: "../file.so" })).status, 400);
  assert.equal((await submit({ mode: "manual", sample: "1", build: new File(["bad"], "bad.so") })).status, 400);
  assert.equal((await submit({ mode: "manual", program: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", slots: "1-4" })).status, 400);
  assert.equal((await submit({ mode: "pool", pool: "bad" })).status, 400);
});

test("both public examples replay bundled fixtures and detect their regression", async () => {
  for (const mode of ["pool", "manual"]) {
    const data = await report({ mode, sample: "1", build: "sample" });
    assert.equal(data.summary.outcome, "BREAKING");
    assert.equal(data.summary.fidelity.EXACT, mode === "pool" ? 3 : 4);
    assert.equal(data.summary.breaking, 1);
  }
});

test("the saved Meteora report attributes historical amounts and separates rejected value", async () => {
  const response = await submit({ mode: "pool", sample: "1", build: "sample" });
  const { data, markdown } = JSON.parse((await response.text()).trim().split("\n").at(-1)!);
  assert.equal(data.attribution.url, "https://www.coingecko.com/en/api");
  assert.ok(markdown.includes(`[Powered by CoinGecko API](${data.attribution.url})`));
  assert.equal(data.summary.market.eventsTested, 3);
  assert.equal(data.summary.market.eventsBreaking, 1);
  assert.equal(data.summary.market.usdTested.toFixed(2), "184.06");
  assert.equal(data.summary.market.usdBreaking.toFixed(2), "31.56");
  assert.ok(markdown.includes("$184.06") && markdown.includes("$31.56"));
  const manual = await report({ mode: "manual", sample: "1", build: "sample" });
  assert.equal(manual.attribution, undefined);
});

test("uploaded builds run with the requested example in a single request", async () => {
  const build = new File([readFileSync("examples/memo/memo-candidate.so")], "candidate.so");
  const data = await report({ mode: "manual", sample: "1", build });
  assert.equal(data.summary.outcome, "BREAKING");
  assert.match(data.candidateLabel, /^upload\.so/);
});

test("public endpoint rejects oversized Content-Length with 413", async () => {
  const response = await POST(new Request(origin + "/api/run", {
    method: "POST",
    headers: {
      origin,
      "x-fly-test": "1",
      "content-type": "multipart/form-data; boundary=test",
      "content-length": String(5 * 1024 * 1024 + 1),
    },
  }));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "Request too large." });
});

test("public endpoint responses never leak tmpdir paths", async () => {
  const tmp = tmpdir();
  const realTmp = realpathSync(tmp);
  const build = new File([readFileSync("examples/memo/memo-candidate.so")], "candidate.so");
  for (const fields of [
    { mode: "pool", sample: "1", build: "sample" },
    { mode: "manual", sample: "1", build },
  ]) {
    const response = await submit(fields);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(!body.includes(tmp), `response leaked tmpdir: ${tmp}`);
    assert.ok(!body.includes(realTmp), `response leaked real tmpdir: ${realTmp}`);
    assert.ok(!body.includes(process.cwd()), `response leaked cwd: ${process.cwd()}`);
  }
});
