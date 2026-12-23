import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCluster, runPoolTest, runReplay, settings } from "../src/runner.js";
import { parseCluster } from "../src/cluster.js";
import { renderSummary } from "../src/terminal.js";
import { explain } from "../src/report.js";
import type { Rpc } from "../src/rpc.js";

const quiet = () => {};
const KEYS = [
  "FLY_CLUSTER", "FLY_RPC_URL", "FLY_ARCHIVE_URL", "FLY_GRPC_URL", "FLY_GRPC_TOKEN",
  "FLY_DEVNET_RPC_URL", "FLY_DEVNET_ARCHIVE_URL", "FLY_DEVNET_GRPC_URL", "FLY_DEVNET_GRPC_TOKEN", "ALCHEMY_API_KEY",
];

function withEnv(env: Record<string, string>, fn: () => void | Promise<void>) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  const restore = () => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  let out;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
  return Promise.resolve(out).finally(restore);
}

const ENV = {
  FLY_RPC_URL: "https://main.example/rpc",
  FLY_GRPC_URL: "https://main.example/grpc",
  FLY_GRPC_TOKEN: "main-token",
  FLY_DEVNET_RPC_URL: "https://dev.example/rpc",
  FLY_DEVNET_GRPC_URL: "https://dev.example/grpc",
  FLY_DEVNET_GRPC_TOKEN: "dev-token",
  ALCHEMY_API_KEY: "alchemy",
};

test("each cluster reads only its own endpoints", () =>
  withEnv(ENV, () => {
    const main = settings();
    assert.equal(main.cluster, "mainnet");
    assert.equal(main.rpcUrl, ENV.FLY_RPC_URL);
    assert.equal(main.grpcToken, "main-token");
    assert.match(main.archiveUrl!, /solana-mainnet\.g\.alchemy\.com/);

    const dev = settings({ cluster: "devnet" });
    assert.equal(dev.rpcUrl, ENV.FLY_DEVNET_RPC_URL);
    assert.equal(dev.grpcUrl, ENV.FLY_DEVNET_GRPC_URL);
    assert.equal(dev.grpcToken, "dev-token");
    assert.equal(dev.archiveUrl, null, "the Alchemy key derives a mainnet archive only");
    assert.equal(settings({ cluster: "devnet", rpc: "https://x.example" }).rpcUrl, "https://x.example");
  }));

test("devnet falls back to the public devnet RPC, never the mainnet one", () =>
  withEnv({ FLY_RPC_URL: ENV.FLY_RPC_URL, FLY_GRPC_URL: ENV.FLY_GRPC_URL }, () => {
    const dev = settings({ cluster: "devnet" });
    assert.equal(dev.rpcUrl, "https://api.devnet.solana.com");
    assert.equal(dev.grpcUrl, null);
  }));

test("FLY_CLUSTER sets the default cluster; bad names are rejected", () =>
  withEnv({ ...ENV, FLY_CLUSTER: "devnet" }, () => {
    assert.equal(settings().cluster, "devnet");
    assert.equal(settings().rpcUrl, ENV.FLY_DEVNET_RPC_URL);
    assert.equal(settings({ cluster: "mainnet" }).rpcUrl, ENV.FLY_RPC_URL);
    assert.equal(parseCluster("mainnet-beta"), "mainnet");
    assert.throws(() => parseCluster("testnet"), /mainnet or devnet/);
    process.env.FLY_CLUSTER = "localnet";
    assert.throws(() => settings(), /FLY_CLUSTER must be mainnet or devnet/);
  }));

const fakeRpc = (genesis: string | Error) =>
  ({
    displayUrl: "https://rpc.example",
    call: async () => {
      if (genesis instanceof Error) throw genesis;
      return genesis;
    },
  }) as unknown as Rpc;

test("checkCluster refuses an RPC on the wrong cluster", async () => {
  const MAIN = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  const DEV = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  await checkCluster(fakeRpc(DEV), "devnet", quiet);
  await checkCluster(fakeRpc(MAIN), "mainnet", quiet);
  await assert.rejects(checkCluster(fakeRpc(MAIN), "devnet", quiet), /is a mainnet RPC, but this run is for devnet.*FLY_DEVNET_RPC_URL/);
  await assert.rejects(checkCluster(fakeRpc(DEV), "mainnet", quiet), /is a devnet RPC.*--cluster devnet/);
  const warnings: string[] = [];
  const log = (_: string, m: string) => warnings.push(m);
  await checkCluster(fakeRpc("11111111111111111111111111111111"), "devnet", log);
  await checkCluster(fakeRpc(new Error("HTTP 429")), "devnet", log);
  assert.equal(warnings.length, 2, "unknown genesis and RPC errors only warn");
});

test("pool scenarios refuse devnet", () =>
  withEnv({ COINGECKO_API_KEY: "x" } as any, async () => {
    await assert.rejects(
      runPoolTest({ pool: "73RprAQoNNjijUHswghSgVVv4GZZeVk7m7HQWpEdizqB", cluster: "devnet" }, quiet),
      /mainnet only/,
    );
  }));

test("replays of devnet fixtures are labelled devnet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fly-cluster-"));
  try {
    const src = "examples/memo/fixtures/MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
    cpSync(src, join(dir, "f"), { recursive: true });
    cpSync("examples/memo/fixtures/programs", join(dir, "programs"), { recursive: true });
    for (const name of readdirSync(join(dir, "f")).filter((n) => n.endsWith(".json"))) {
      const file = join(dir, "f", name);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), cluster: "devnet" }));
    }
    const out = await runReplay({ fixtures: [join(dir, "f")], outDir: join(dir, "reports") }, quiet);
    assert.ok(out.results.length > 0);
    assert.equal(out.ctx.cluster, "devnet");
    assert.equal(out.summary.cluster, "devnet");
    const text = renderSummary(out.ctx, out.results);
    assert.match(text, /devnet transaction/);
    assert.doesNotMatch(text, /mainnet/);
    assert.match(explain(out.summary, false), /against devnet/);
    assert.match(readFileSync(out.report.md, "utf8"), /\| Cluster \| devnet \|/);

    const mainnet = await runReplay({ fixtures: [src], outDir: join(dir, "reports") }, quiet);
    assert.equal(mainnet.ctx.cluster, "mainnet", "fixtures without a cluster are mainnet");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
