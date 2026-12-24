#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError, Option } from "commander";
import pc from "picocolors";
import { isAddress } from "@solana/kit";
import { type Logger, checkCluster, loadUserEnv, parseSlots, runReplay, runTest, settings, stateProvider } from "./runner.js";
import { explain, printTerminal } from "./report.js";
import { printSummary } from "./terminal.js";
import { Rpc } from "./rpc.js";
import { dumpProgram } from "./dump.js";
import { MAX_WATCH_TX, runWatch } from "./watch.js";

loadUserEnv();

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Steps are progress, not results: on a terminal they share one line that the next message replaces,
// and in CI they are dropped unless --verbose asks for them.
let verbose = false;
let transient = false;
const clearStep = () => {
  if (transient) process.stderr.write("\r\x1b[2K");
  transient = false;
};
const log: Logger = (level, msg) => {
  if (level === "step") {
    if (verbose) console.error(pc.dim(`  ${msg}`));
    else if (process.stderr.isTTY) {
      clearStep();
      process.stderr.write(pc.dim(`  … ${msg}`.slice(0, (process.stderr.columns || 80) - 1)));
      transient = true;
    }
    return;
  }
  clearStep();
  if (level === "warn") console.error(pc.yellow(`! ${msg}`));
  else console.error(pc.dim(`• ${msg}`));
};

function fail(e: unknown): never {
  clearStep();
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

const clusterOption = () =>
  new Option("--cluster <name>", "mainnet or devnet (default $FLY_CLUSTER, else mainnet). Devnet reads FLY_DEVNET_RPC_URL, FLY_DEVNET_GRPC_URL…")
    .choices(["mainnet", "devnet"]);

const intArg = (v: string) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new InvalidArgumentError(`not a positive integer: ${v}`);
  return n;
};

program
  .command("test")
  .description(
    "Replay a program's real mainnet or devnet transactions from the slots you choose with the baseline and candidate builds.",
  )
  .requiredOption("-p, --program <id>", "program id to test")
  .requiredOption("-s, --slot <slots...>", "slot numbers, e.g. 300000000 300000001 or a range 300000000-300000010")
  .option("-t, --tx <signature>", "only test this transaction (repeatable)", collect)
  .option("-n, --max-tx <n>", "max transactions per slot", intArg, 3)
  .option("--include-failed", "also test transactions that failed on chain", false)
  .option("-c, --candidate <file.so>", "candidate build to compare against the baseline")
  .option("-b, --baseline <file.so>", "baseline build (default: the program as deployed at each slot)")
  .addOption(new Option("--state <mode>", "account state source").choices(["auto", "archive", "latest"]).default("auto"))
  .addOption(clusterOption())
  .option("--rpc <url>", "RPC for blocks (default the cluster's RPC from ~/.config/fly/env, else the public one)")
  .option("--fixtures <dir>", "where to save fixtures", ".fly/fixtures")
  .option("-o, --out <dir>", "where to write reports", "reports")
  .option("--json", "print the JSON summary to stdout instead of the table")
  .option("-v, --verbose", "print every step and the full comparison table")
  .action(async (o) => {
    verbose = !!o.verbose;
    try {
      const common = { candidate: o.candidate, baseline: o.baseline, state: o.state, rpc: o.rpc, cluster: o.cluster, fixturesDir: o.fixtures, outDir: o.out };
      const out = await runTest(
        { program: o.program, slots: parseSlots(o.slot), signatures: o.tx, maxTx: o.maxTx, includeFailed: o.includeFailed, ...common },
        log,
      );
      process.exit(finish(out, o));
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
  .option("-v, --verbose", "print every step and the full comparison table")
  .action(async (fixtures, o) => {
    verbose = !!o.verbose;
    try {
      process.exit(finish(await runReplay({ fixtures, program: o.program, candidate: o.candidate, baseline: o.baseline, outDir: o.out }, log), o));
    } catch (e) {
      fail(e);
    }
  });

program
  .command("watch")
  .description(
    "Replay a program's live transactions against your build as they confirm (needs a Yellowstone gRPC endpoint).\n" +
      "  State is rebuilt from the stream just before each transaction, including earlier transactions in the same block.",
  )
  .requiredOption("-p, --program <id>", "program id to watch")
  .option("-c, --candidate <file.so>", "candidate build to compare against the deployed one")
  .option("-b, --baseline <file.so>", "baseline build (default: the program as deployed)")
  .option("-a, --account <address>", "only transactions that also touch this account, e.g. a pool (repeatable)", collect)
  .option("-n, --max-tx <n>", `stop after this many replayed transactions (at most ${MAX_WATCH_TX})`, intArg, 25)
  .option("-d, --duration <seconds>", "stop after this many seconds", positiveNumber)
  .option("--include-failed", "also replay transactions that failed on chain", false)
  .addOption(new Option("--keep <which>", "which replays to save as fixtures for `fly replay`").choices(["breaking", "changed", "all", "none"]).default("changed"))
  .option("--max-accounts <n>", "most accounts to subscribe to", intArg, 5000)
  .addOption(clusterOption())
  .option("--grpc <url>", "Yellowstone gRPC endpoint (default $FLY_GRPC_URL, or $FLY_DEVNET_GRPC_URL on devnet; the token comes from the matching _GRPC_TOKEN)")
  .option("--rpc <url>", "RPC for seeding accounts (default the cluster's RPC from ~/.config/fly/env, else the public one)")
  .option("--fixtures <dir>", "where to save kept fixtures", ".fly/fixtures")
  .option("-o, --out <dir>", "where to write reports", "reports")
  .option("--json", "print the JSON summary to stdout instead of the table")
  .option("-v, --verbose", "print every step and the full comparison table")
  .action(async (o) => {
    verbose = !!o.verbose;
    const ac = new AbortController();
    let interrupted = false;
    const onSigint = () => {
      if (interrupted) process.exit(130);
      interrupted = true;
      clearStep();
      console.error(pc.dim("  stopping… (Ctrl-C again to quit now)"));
      ac.abort(new Error("Interrupted"));
    };
    process.on("SIGINT", onSigint);
    try {
      const out = await runWatch(
        {
          program: o.program,
          candidate: o.candidate,
          baseline: o.baseline,
          accounts: o.account,
          maxTx: o.maxTx,
          duration: o.duration,
          includeFailed: o.includeFailed,
          keep: o.keep,
          maxAccounts: o.maxAccounts,
          grpc: o.grpc,
          rpc: o.rpc,
          cluster: o.cluster,
          fixturesDir: o.fixtures,
          outDir: o.out,
          signal: ac.signal,
        },
        log,
      );
      process.off("SIGINT", onSigint);
      const code = finish(out, o);
      if (out.results.length && o.keep !== "none") console.error(pc.dim(`  kept fixtures go to ${shown(resolve(o.fixtures))}; re-run them with fly replay`));
      process.exit(code);
    } catch (e) {
      fail(e);
    }
  });

program
  .command("dump")
  .description("Save a program's deployed ELF (at a slot, if an archive is configured) to a .so file")
  .requiredOption("-p, --program <id>", "program id")
  .option("-s, --slot <slot>", "historical slot (needs an archive provider); default latest", intArg)
  .requiredOption("-o, --out <file.so>", "output path")
  .addOption(clusterOption())
  .action(async (o) => {
    try {
      if (!isAddress(o.program)) throw new Error(`Not a valid program id: ${o.program}`);
      const s = settings({ cluster: o.cluster });
      const state = stateProvider(o.slot ? "archive" : "latest", s, log);
      await checkCluster(new Rpc(o.slot ? s.archiveUrl! : s.rpcUrl, o.slot ? "archive" : "rpc"), s.cluster, log);
      const slot = o.slot ?? 0;
      const elf = await dumpProgram(state, o.program, slot);
      writeFileSync(resolve(o.out), elf);
      console.log(`wrote ${elf.length.toLocaleString()} bytes to ${o.out}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command("demo")
  .description("Replay the bundled example: three real Meteora deposits against a build with a small bug. No keys, network or build needed")
  .option("--control", "compare the recorded mainnet build with itself instead (expect IDENTICAL)")
  .option("-o, --out <dir>", "where to write reports", join(tmpdir(), "fly-demo"))
  .option("-v, --verbose", "print every step and the full comparison table")
  .action(async (o) => {
    verbose = !!o.verbose;
    try {
      const example = join(ROOT, "examples", "meteora");
      const fixtures = join(example, "fixtures");
      const candidate = o.control
        ? join(fixtures, "programs", "ca7a32627e284798de74eab2c8c3fe5c904c02b282f93a3314d5ad5bc92e5a67.so")
        : join(example, "minimum-deposit.so");
      if (!o.control) printPatch(join(example, "minimum-deposit.patch"));
      const out = await runReplay({ fixtures: [fixtures], candidate, outDir: o.out }, log);
      const code = finish(out, o);
      if (code === 2) console.error(pc.dim("\n`fly replay` exits 2 here, so this change would fail CI."));
      console.error(pc.dim(`Run it on your own program: fly test --program <id> --slot <slots> --candidate target/deploy/<name>.so`));
      process.exit(code === 2 ? 0 : code);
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

/** The patch the demo build was made from: the part a reviewer would read. */
function printPatch(file: string) {
  const lines = readFileSync(file, "utf8").split("\n");
  const path = lines.find((l) => l.startsWith("+++ "))?.replace(/^\+\+\+ b\//, "") ?? "";
  console.log();
  console.log(`  ${pc.bold("The change under review")}  ${pc.dim(path)}`);
  console.log();
  let inHunk = false;
  for (const l of lines) {
    if (l.startsWith("@@")) inHunk = true;
    else if (inHunk && l) {
      const body = l.slice(1);
      if (l[0] === "+") console.log(pc.green(`    + ${body}`));
      else if (l[0] === "-") console.log(pc.red(`    - ${body}`));
      else console.log(pc.dim(`      ${body}`));
    }
  }
  console.log();
  console.log(pc.dim("  It compiles and looks reasonable in review. Replay real traffic to see what it does."));
}

const shown = (p: string) => {
  const r = relative(process.cwd(), p);
  return r && !r.startsWith("..") ? r : p;
};

/** Print the run and return the CI exit code: 2 = the candidate broke a transaction that worked before; 1 = the run itself was incomplete. */
function finish(out: Awaited<ReturnType<typeof runTest>>, o: { json?: boolean; verbose?: boolean }): number {
  clearStep();
  if (o.json) console.log(JSON.stringify({ summary: out.summary, report: out.report }, null, 2));
  else if (o.verbose) printTerminal(out.ctx, out.results);
  else printSummary(out.ctx, out.results);
  console.error();
  console.error(pc.dim(`  report  ${shown(out.report.md)}`));
  if (o.verbose || o.json) console.error(pc.dim(`  json    ${shown(out.report.json)}`));
  if (out.summary.breaking > 0) return 2;
  if (out.summary.transactions === 0) {
    console.error(pc.red("error: no transaction was replayed (see skipped in the report)"));
    return 1;
  }
  if (out.summary.notRun > 0) {
    console.error(pc.red(`error: ${out.summary.notRun} replay(s) could not load a build (NOT_RUN); see the report`));
    return 1;
  }
  if (out.summary.outcome === "INCONCLUSIVE") {
    console.error(pc.yellow("Inconclusive. " + explain(out.summary, !!out.ctx.candidateLabel)));
    return 1;
  }
  return 0;
}

program.parseAsync().catch(fail);
