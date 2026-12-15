#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";
import pc from "picocolors";
import { isAddress } from "@solana/kit";
import { type Logger, loadUserEnv, parseSlots, runPoolTest, runReplay, runTest, settings, stateProvider } from "./runner.js";
import { explain, printTerminal } from "./report.js";
import { credit, liquidityEvents, resolvePrograms } from "./coingecko.js";
import { Rpc } from "./rpc.js";
import { dumpProgram } from "./dump.js";

loadUserEnv();

const log: Logger = (level, msg) => {
  if (level === "warn") console.error(pc.yellow(`! ${msg}`));
  else if (level === "step") console.error(pc.dim(`  ${msg}`));
  else console.error(pc.dim(`• ${msg}`));
};

function fail(e: unknown): never {
  console.error(pc.red(`error: ${(e as Error).message ?? e}`));
  process.exit(1);
}

const collect = (v: string, prev: string[] = []) => [...prev, v];

const program = new Command()
  .name("fly")
  .description("Test a Solana program upgrade against real historical transactions, in LiteSVM.")
  .version("0.1.0");

const positiveNumber = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError(`not a positive number: ${v}`);
  return n;
};

const intArg = (v: string) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new InvalidArgumentError(`not a positive integer: ${v}`);
  return n;
};

program
  .command("test")
  .description(
    "Replay real mainnet transactions with the baseline and candidate builds.\n" +
      "  Market scenarios (recommended): --pool <address> picks the pool's biggest real liquidity events from CoinGecko.\n" +
      "  Manual: --program <id> --slot <slots> tests the program's transactions in those slots.",
  )
  .option("--pool <address>", "CoinGecko scenarios: test this pool's real liquidity events (PumpSwap, Meteora DAMM v2)")
  .addOption(new Option("--kind <kind>", "with --pool: which events").choices(["remove", "add", "any"]).default("remove"))
  .option("--min-usd <n>", "with --pool: only events above this USD size", positiveNumber)
  .option("--limit <n>", "with --pool: how many events to test", intArg, 10)
  .addOption(new Option("--rank <by>", "with --pool: pick the largest events or the most recent").choices(["volume", "recent"]).default("volume"))
  .option("--scan <n>", "with --pool: how many recent events to fetch before ranking", intArg, 100)
  .option("-p, --program <id>", "program id to test (with --pool: default is the pool account's owner)")
  .option("-s, --slot <slots...>", "manual mode: slot numbers, e.g. 300000000 300000001 or a range 300000000-300000010")
  .option("-t, --tx <signature>", "manual mode: only test this transaction (repeatable)", collect)
  .option("-n, --max-tx <n>", "manual mode: max transactions per slot", intArg, 3)
  .option("--include-failed", "manual mode: also test transactions that failed on chain", false)
  .option("-c, --candidate <file.so>", "candidate build to compare against the baseline")
  .option("-b, --baseline <file.so>", "baseline build (default: the program as deployed at each slot)")
  .addOption(new Option("--state <mode>", "account state source").choices(["auto", "archive", "latest"]).default("auto"))
  .option("--rpc <url>", "RPC for blocks (default $FLY_RPC_URL or public mainnet)")
  .option("--fixtures <dir>", "where to save fixtures", ".fly/fixtures")
  .option("-o, --out <dir>", "where to write reports", "reports")
  .option("--json", "print the JSON summary to stdout instead of the table")
  .action(async (o) => {
    try {
      const common = { candidate: o.candidate, baseline: o.baseline, state: o.state, rpc: o.rpc, fixturesDir: o.fixtures, outDir: o.out };
      let out;
      if (o.pool) {
        if (o.slot || o.tx) throw new Error("--pool picks slots and transactions from CoinGecko; drop --slot/--tx, or drop --pool for manual mode");
        out = await runPoolTest(
          { pool: o.pool, kind: o.kind, minUsd: o.minUsd, limit: o.limit, rank: o.rank, scan: o.scan, program: o.program, ...common },
          log,
        );
      } else {
        if (!o.program || !o.slot) throw new Error("give --pool <address> (CoinGecko scenarios), or --program <id> with --slot <slots>");
        out = await runTest(
          { program: o.program, slots: parseSlots(o.slot), signatures: o.tx, maxTx: o.maxTx, includeFailed: o.includeFailed, ...common },
          log,
        );
      }
      finish(out, o.json);
    } catch (e) {
      fail(e);
    }
  });

program
  .command("replay")
  .description("Re-run saved fixtures offline (no RPC needed): the CI mode")
  .argument("<fixtures...>", "fixture .json files or directories")
  .option("-p, --program <id>", "only replay fixtures for this program (needed with -c/-b when fixtures cover several programs)")
  .option("-c, --candidate <file.so>", "candidate build")
  .option("-b, --baseline <file.so>", "baseline build (default: the build recorded in each fixture)")
  .option("-o, --out <dir>", "where to write reports", "reports")
  .option("--json", "print the JSON summary to stdout")
  .action(async (fixtures, o) => {
    try {
      finish(await runReplay({ fixtures, program: o.program, candidate: o.candidate, baseline: o.baseline, outDir: o.out }, log), o.json);
    } catch (e) {
      fail(e);
    }
  });

program
  .command("events")
  .description("Preview a pool's CoinGecko liquidity events (what `fly test --pool` would pick from)")
  .requiredOption("--pool <address>", "pool address (PumpSwap or Meteora DAMM v2 on Solana)")
  .addOption(new Option("--kind <kind>", "add, remove or any (default: any)").choices(["add", "remove", "any"]))
  .option("--min-usd <n>", "only events above this USD volume", positiveNumber)
  .option("-n, --limit <n>", "how many events", intArg, 10)
  .option("--resolve-program", "look up the top-level programs each event's tx called (1 RPC call per event)", false)
  .option("--json", "print JSON")
  .action(async (o) => {
    try {
      const s = settings();
      if (!s.coingeckoKey) throw new Error("Set COINGECKO_API_KEY (Analyst plan or above) in ~/.config/fly/env or the environment");
      const events = await liquidityEvents({ apiKey: s.coingeckoKey, pool: o.pool, kind: o.kind === "any" ? undefined : o.kind, minUsd: o.minUsd, limit: o.limit });
      const programs = o.resolveProgram ? await resolvePrograms(new Rpc(s.rpcUrl), events) : events.map(() => []);
      if (o.json) return console.log(JSON.stringify(events.map((e, i) => ({ ...e, programs: programs[i], attribution: credit })), null, 2));
      if (!events.length) return console.log("No events for this pool.");
      console.log(pc.dim(`${credit.label} · ${credit.url}`));
      console.log(pc.dim("  slot         kind    usd          tx" + (o.resolveProgram ? "                                                                                       top-level programs (suggested --program)" : "")));
      events.forEach((e, i) => {
        console.log(`  ${String(e.slot).padEnd(12)} ${e.kind.padEnd(7)} ${e.volumeUsd.toFixed(2).padStart(11)}  ${e.signature.padEnd(88)}  ${programs[i].join(" ")}`);
      });
      console.log();
      console.log(pc.dim("Test the biggest of these against your build:"));
      console.log(`  fly test --pool ${o.pool}${o.kind ? ` --kind ${o.kind}` : " --kind any"}${o.minUsd ? ` --min-usd ${o.minUsd}` : ""} --candidate ./new.so`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command("dump")
  .description("Save a program's deployed ELF (at a slot, if an archive is configured) to a .so file")
  .requiredOption("-p, --program <id>", "program id")
  .option("-s, --slot <slot>", "historical slot (needs an archive provider); default latest")
  .requiredOption("-o, --out <file.so>", "output path")
  .action(async (o) => {
    try {
      if (!isAddress(o.program)) throw new Error(`Not a valid program id: ${o.program}`);
      const s = settings();
      const state = stateProvider(o.slot ? "archive" : "latest", s, log);
      const slot = o.slot ? Number(o.slot) : 0;
      const elf = await dumpProgram(state, o.program, slot);
      writeFileSync(resolve(o.out), elf);
      console.log(`wrote ${elf.length.toLocaleString()} bytes to ${o.out}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command("serve")
  .description("Serve the local program test form and reports")
  .option("--port <n>", "port", (v) => Number(v), 4477)
  .action(async (o) => {
    const { serve } = await import("./server.js");
    serve(o.port);
  });

function finish(out: Awaited<ReturnType<typeof runTest>>, json: boolean) {
  if (json) console.log(JSON.stringify({ summary: out.summary, report: out.report, ...(out.summary.market ? { attribution: credit } : {}) }, null, 2));
  else printTerminal(out.ctx, out.results);
  console.error();
  console.error(pc.dim(`report  ${out.report.md}`));
  console.error(pc.dim(`json    ${out.report.json}`));
  // CI contract: 2 = the candidate broke a transaction that worked before; 1 = the test itself didn't run properly.
  if (out.summary.breaking > 0) process.exit(2);
  if (out.summary.transactions === 0) {
    console.error(pc.red("error: no transaction was replayed (see skipped in the report)"));
    process.exit(1);
  }
  if (out.summary.notRun > 0) {
    console.error(pc.red(`error: ${out.summary.notRun} replay(s) could not load a build (NOT_RUN); see the report`));
    process.exit(1);
  }
  if (out.summary.outcome === "INCONCLUSIVE") {
    console.error(pc.yellow("Inconclusive. " + explain(out.summary, !!out.ctx.candidateLabel)));
    process.exit(1);
  }
  process.exit(0);
}

program.parseAsync().catch(fail);
