/**
 * The default terminal view: one line per replayed transaction, then only what behaved differently.
 * `--verbose` prints the full table instead (printTerminal in report.ts). Both read the same summary,
 * so the outcome, exit code, Markdown and JSON never disagree.
 */
import pc from "picocolors";
import type { LogDiffLine, TxComparison } from "./compare.js";
import type { RunResult } from "./simulate.js";
import { type RunContext, explain, rowStatus, summarize } from "./report.js";
import { credit, describeEvent, usd, type MarketEvent } from "./coingecko.js";
import { stripControl } from "./fixture.js";

/** Well-known programs, so the header says what is being tested instead of only an address. */
const KNOWN_PROGRAMS: Record<string, string> = {
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: "Meteora DAMM v2",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "PumpSwap",
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: "SPL Memo",
  Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo: "SPL Memo v1",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "SPL Token",
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022",
};

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const vis = (s: string) => s.replace(ANSI, "").length;
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - vis(s)));
const padStart = (s: string, n: number) => " ".repeat(Math.max(0, n - vis(s))) + s;
const short = (s: string, n = 8) => (s.length > n + 6 ? `${s.slice(0, n)}…${s.slice(-4)}` : s);
const num = (n: number) => n.toLocaleString("en-US");
// U+2212 MINUS SIGN lines up with "+" in proportional and monospace fonts alike.
const signed = (n: number) => (n > 0 ? `+${num(n)}` : n < 0 ? `−${num(-n)}` : "0");
const pct = (p: number) => `${p > 0 ? "+" : p < 0 ? "−" : ""}${Math.abs(p).toFixed(1)}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "InvalidInput (6018)" from Anchor's log, else the runtime error without its instruction prefix. */
export function errorName(run: Pick<RunResult, "err" | "logs"> | null | undefined): string {
  if (!run?.err) return "success";
  for (const l of [...run.logs].reverse()) {
    const m = l.match(/Error Code: (\w+)\. Error Number: (\d+)/);
    if (m) return `${m[1]} (${m[2]})`;
  }
  return stripControl(run.err.replace(/^Instruction \d+: /, ""));
}

interface Row {
  mark: string;
  label: string;
  note: string;
  /** Worth a detail block below the table. */
  detail: boolean;
}

/** Why a row can't be trusted, in a few words. */
function inconclusiveReason(r: TxComparison, chain: string): string {
  if (r.baseline.setupError) return "baseline could not load";
  if (r.fidelity.verdict === "DIVERGED") return `baseline ≠ ${chain}`;
  if (r.fidelity.staleAccounts?.length) return "stale account snapshot";
  if (r.fidelity.balanceMismatches?.length) return `balances ≠ ${chain}`;
  if (r.markets?.length && !r.baseline.ok) return "baseline replay failed";
  return "replay not trusted";
}

export function classify(r: TxComparison, hasCandidate: boolean, chain = "mainnet"): Row {
  if (!hasCandidate || !r.diff) {
    if (r.fidelity.verdict === "EXACT") return { mark: pc.green("✓"), label: pc.green(`matches ${chain}`), note: "", detail: false };
    if (r.fidelity.verdict === "STATUS_MATCH") return { mark: pc.yellow("~"), label: pc.yellow("status matches"), note: pc.dim(`details differ from ${chain}`), detail: true };
    return { mark: pc.red("✗"), label: pc.red("diverged"), note: pc.dim(inconclusiveReason(r, chain)), detail: true };
  }
  const { comparison } = rowStatus(r);
  const d = r.diff;
  const cu = d.cuDelta ? pc.dim(`${signed(d.cuDelta)} CU (${pct(d.cuPct)})`) : "";
  if (comparison === "INCONCLUSIVE") return { mark: pc.yellow("?"), label: pc.yellow("inconclusive"), note: pc.dim(inconclusiveReason(r, chain)), detail: false };
  switch (d.verdict) {
    case "IDENTICAL": return { mark: pc.green("✓"), label: pc.green("identical"), note: "", detail: false };
    case "CU_CHANGED": return { mark: pc.green("✓"), label: pc.green("same behavior"), note: cu, detail: false };
    case "LOGS_CHANGED": return { mark: pc.yellow("~"), label: pc.yellow("logs changed"), note: cu, detail: true };
    case "BEHAVIOR_CHANGED": {
      const what = r.candidate?.err !== r.baseline.err
        ? `${errorName(r.baseline)} → ${errorName(r.candidate)}`
        : d.accountChanges.length ? `${plural(d.accountChanges.length, "account")} end differently` : "return data changed";
      return { mark: pc.magenta("!"), label: pc.magenta("behavior changed"), note: pc.magenta(what), detail: true };
    }
    case "BREAKING": return { mark: pc.red("✗"), label: pc.bold(pc.red("now fails")), note: pc.red(errorName(r.candidate)), detail: true };
    case "FIXED": return { mark: pc.blue("↑"), label: pc.blue("now succeeds"), note: pc.dim(`was ${errorName(r.baseline)}`), detail: true };
    case "NOT_REACHED": return { mark: pc.gray("·"), label: pc.gray("not reached"), note: pc.dim("failed before the program ran"), detail: false };
    case "NOT_RUN": return { mark: pc.gray("·"), label: pc.gray("not run"), note: pc.dim(stripControl(r.candidate?.setupError ?? "build did not load")), detail: false };
  }
}

const kindWord = (m: MarketEvent) => (m.kind === "remove" ? "withdrawal" : "deposit");
const eventCell = (ms?: MarketEvent[]) => {
  if (!ms?.length) return null;
  const total = ms.reduce((a, m) => a + m.volumeUsd, 0);
  const kinds = [...new Set(ms.map(kindWord))];
  return { kind: kinds.length === 1 ? kinds[0] : "liquidity", usd: usd(total) };
};

/** Wrap one log line to the terminal, with a hanging indent so wrapped text stays under its marker. */
function wrap(text: string, width: number, indent: number): string[] {
  const room = Math.max(30, width - indent);
  const out: string[] = [];
  let rest = text;
  while (rest.length > room) {
    let cut = rest.lastIndexOf(" ", room);
    if (cut < room * 0.5) cut = room;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out;
}

const METER = /^Program \w+ consumed N of M compute units$/;

/** The log lines that matter: what the candidate printed that the baseline didn't, and how much stopped running. */
function logExcerpt(diff: LogDiffLine[], breaking: boolean, width: number): string[] {
  const added = diff.filter((l) => l.op === "+" && !METER.test(l.line));
  const removed = diff.filter((l) => l.op === "-" && !METER.test(l.line));
  const out: string[] = [];
  const show = (l: LogDiffLine, color: (s: string) => string) => {
    const [first, ...more] = wrap(stripControl(l.line), width, 8);
    out.push(color(`    ${l.op === "+" ? "+" : "−"} ${first}`));
    for (const m of more) out.push(color(`      ${m}`));
  };
  for (const l of added.slice(0, 5)) show(l, pc.green);
  if (added.length > 5) out.push(pc.dim(`      … ${added.length - 5} more new lines`));
  // A failing candidate stops early: listing every line it never reached is noise, so count them instead.
  if (breaking || removed.length > 4) {
    if (removed.length) out.push(pc.dim(`    − ${plural(removed.length, "baseline log line")} ${breaking ? "never ran" : "no longer printed"}`));
  } else for (const l of removed) show(l, pc.red);
  return out;
}

function resultCell(run: { ok: boolean; err: string | null; logs: string[] } | null) {
  if (!run) return pc.dim("-");
  return run.ok ? pc.green("✓ success") : pc.red(`✗ ${errorName(run)}`);
}

function detailBlock(r: TxComparison, row: Row, width: number, chain: string): string[] {
  const out: string[] = [];
  out.push(`  ${row.mark} ${pc.bold(row.label.replace(ANSI, ""))}  ${pc.dim(`${short(stripControl(r.signature), 10)} · slot ${r.slot}`)}`);
  for (const m of r.markets ?? []) out.push(pc.dim(`    ${stripControl(describeEvent(m))} · ${stripControl(m.timestamp.replace("T", " ").replace(/:\d\dZ$/, " UTC"))}`));
  out.push("");
  const runs = [
    [chain, resultCell(r.onchain), r.onchain.computeUnits, ""],
    ["baseline", resultCell(r.baseline), r.baseline.computeUnits,
      r.fidelity.verdict === "EXACT" ? pc.dim(`matches ${chain}`) : pc.yellow(`${r.fidelity.verdict.toLowerCase().replace("_", " ")} vs ${chain}`)],
    ...(r.candidate ? [["candidate", resultCell(r.candidate), r.candidate.computeUnits, ""]] : []),
  ] as [string, string, number | null, string][];
  const w = Math.max(...runs.map((x) => vis(x[1])));
  out.push(pc.dim(`    ${pad("", 10)} ${pad("result", w)}  ${padStart("compute", 8)}`));
  for (const [who, res, cu, note] of runs) {
    out.push(`    ${pad(who, 10)} ${pad(res, w)}  ${padStart(cu === null ? "?" : num(cu), 8)}  ${note}`.trimEnd());
  }
  if (r.diff) {
    const lines: string[] = [];
    for (const c of r.diff.accountChanges.slice(0, 3)) {
      const parts = [
        c.lamports && `lamports ${stripControl(c.lamports.baseline)} → ${stripControl(c.lamports.candidate)}`,
        c.owner && `owner ${short(stripControl(c.owner.baseline))} → ${short(stripControl(c.owner.candidate))}`,
        c.data && `${plural(c.data.bytesDiffering, "data byte")} differ`,
      ].filter(Boolean);
      lines.push(pc.magenta(`    ${short(stripControl(c.address))}  ${parts.join(", ")}`));
    }
    if (r.diff.accountChanges.length > 3) lines.push(pc.dim(`    … ${r.diff.accountChanges.length - 3} more accounts in the report`));
    if (r.diff.returnDataChanged) lines.push(pc.magenta("    return data changed"));
    if (r.diff.logsChanged) lines.push(...logExcerpt(r.diff.logDiff, r.diff.verdict === "BREAKING", width));
    if (lines.length) out.push("", ...lines);
  } else if (!r.fidelity.logsMatch) {
    out.push("", pc.dim(`    ${chain} (−) vs baseline replay (+)`), ...logExcerpt(r.fidelity.logDiff, false, width));
  }
  return out;
}

/** The one-line answer, worded for a person rather than for automation. */
function headline(s: ReturnType<typeof summarize>, results: TxComparison[], hasCandidate: boolean): string {
  const n = s.transactions;
  if (s.breaking) {
    const m = s.market;
    const broken = results.filter((r) => r.diff?.verdict === "BREAKING" && rowStatus(r).conclusive);
    const kinds = [...new Set(broken.flatMap((r) => r.markets ?? []).map(kindWord))];
    const money = m?.eventsBreaking
      ? ` · ${usd(m.usdBreaking)} of ${usd(m.usdTested)} in real ${kinds.length === 1 ? `${kinds[0]}s` : "liquidity events"}`
      : "";
    return `${s.breaking} of ${plural(n, "transaction")} now ${s.breaking === 1 ? "fails" : "fail"}${money}`;
  }
  if (s.outcome === "IDENTICAL") return `all ${plural(n, "transaction")} behaved the same`;
  if (s.outcome === "REVIEW") {
    const changed = results.filter((r) => r.diff && !["IDENTICAL", "CU_CHANGED"].includes(r.diff.verdict)).length;
    if (changed) return `no new failures · ${changed} of ${n} behaved differently`;
    const cu = results.filter((r) => r.diff?.verdict === "CU_CHANGED").length;
    const failing = results.filter((r) => r.diff && r.candidate && !r.candidate.ok).length;
    const parts = [
      cu && `compute changed on ${cu} of ${n}`,
      failing && `${failing} of ${n} failed the same way on both builds`,
    ].filter(Boolean);
    return `no new failures${parts.length ? ` · ${parts.join(" · ")}` : ""}`;
  }
  if (s.outcome === "BASELINE" || !hasCandidate) return explain(s, false);
  return explain(s, hasCandidate);
}

const OUTCOME_STYLE: Record<string, (s: string) => string> = {
  BREAKING: (s) => pc.bold(pc.bgRed(pc.black(s))),
  INCONCLUSIVE: (s) => pc.bold(pc.bgYellow(pc.black(s))),
  REVIEW: (s) => pc.bold(pc.bgYellow(pc.black(s))),
  IDENTICAL: (s) => pc.bold(pc.bgGreen(pc.black(s))),
  BASELINE: (s) => pc.bold(pc.bgCyan(pc.black(s))),
};

function buildLabel(label: string) {
  const clean = stripControl(label);
  const m = clean.match(/^(.*) \(sha256 (\w+)…\)$/);
  return m ? `${m[1]}  ${pc.dim(m[2].slice(0, 8))}` : clean;
}

export interface SummaryOptions {
  /** Most detail blocks to print; the rest are counted and left to the report. */
  maxDetails?: number;
  width?: number;
}

export function renderSummary(ctx: RunContext, results: TxComparison[], opts: SummaryOptions = {}): string {
  const width = Math.min(opts.width ?? (process.stdout.columns || 100), 120);
  const s = summarize(results, ctx);
  const hasCandidate = !!ctx.candidateLabel;
  const chain = ctx.cluster ?? "mainnet";
  const out: string[] = [];

  // ---- header: what ran against what
  const programs = ctx.program.split(", ").filter(Boolean);
  const markets = results.flatMap((r) => r.markets ?? []);
  out.push("");
  out.push(`  ${pc.bold("fly")} ${pc.dim("·")} replaying ${plural(results.length, `${chain === "chain" ? "on-chain" : chain} transaction`)}${hasCandidate ? " against your build" : pc.dim(" · baseline only, checking replay accuracy")}`);
  out.push("");
  const field = (k: string, v: string) => out.push(`  ${pc.dim(pad(k, 10))} ${v}`);
  field("program", programs.map((p) => { const clean = stripControl(p); return KNOWN_PROGRAMS[clean] ? `${KNOWN_PROGRAMS[clean]}  ${pc.dim(short(clean))}` : clean; }).join(", ") || pc.dim("none"));
  if (markets.length) {
    const kinds = [...new Set(markets.map(kindWord))];
    const pools = [...new Set(markets.map((m) => m.poolName).filter(Boolean))];
    const total = s.market?.usdTotal ?? markets.reduce((a, m) => a + m.volumeUsd, 0);
    const what = kinds.length === 1 ? plural(markets.length, kinds[0]) : plural(markets.length, "liquidity event");
    field("traffic", `${what}${pools.length === 1 ? ` · ${stripControl(pools[0]!)}` : ""} · ${usd(total)}  ${pc.dim(credit.label)}`);
  } else if (ctx.scenario) {
    field("traffic", `${stripControl(ctx.scenario.poolName ?? short(ctx.scenario.pool))}  ${pc.dim(credit.label)}`);
  }
  field("baseline", /^build recorded/.test(stripControl(ctx.baselineLabel)) ? `${chain === "chain" ? "on-chain" : chain} build, as recorded` : buildLabel(ctx.baselineLabel));
  if (hasCandidate) field("candidate", buildLabel(ctx.candidateLabel!));
  const cleanState = stripControl(ctx.stateSource);
  const offline = cleanState.match(/^fixtures \((.+) state\), offline$/);
  field("state", pc.dim(offline ? `offline · saved fixtures (${offline[1]} state)` : cleanState));
  out.push("");

  // ---- one line per transaction
  const rows = results.map((r) => ({ r, row: classify(r, hasCandidate, chain) }));
  const what = rows.map(({ r }) => {
    const e = eventCell(r.markets);
    return e ? { a: e.kind, b: e.usd } : { a: "slot", b: String(r.slot) };
  });
  const wa = Math.max(0, ...what.map((x) => x.a.length));
  const wb = Math.max(0, ...what.map((x) => x.b.length));
  const wl = Math.max(0, ...rows.map(({ row }) => vis(row.label)));
  rows.forEach(({ r, row }, i) => {
    const cells = [row.mark, pad(what[i].a, wa), padStart(what[i].b, wb), pc.dim(short(stripControl(r.signature))), pad(row.label, wl), row.note];
    out.push(`  ${cells.join("  ")}`.trimEnd());
  });

  // ---- what behaved differently
  const detailed = rows.filter(({ row }) => row.detail);
  const max = opts.maxDetails ?? 3;
  for (const { r, row } of detailed.slice(0, max)) out.push("", ...detailBlock(r, row, width, chain));
  if (detailed.length > max) out.push("", pc.dim(`  … ${detailed.length - max} more differences in the report`));

  if (ctx.skipped.length) {
    out.push("", pc.yellow(`  ! skipped ${plural(ctx.skipped.length, "transaction")}`));
    for (const k of ctx.skipped.slice(0, 3)) out.push(pc.dim(`    ${k.slot} ${k.signature ? short(stripControl(k.signature)) : ""} ${stripControl(k.reason)}`));
    if (ctx.skipped.length > 3) out.push(pc.dim(`    … ${ctx.skipped.length - 3} more in the report`));
  }

  // ---- the answer
  out.push("", pc.dim(`  ${"─".repeat(Math.min(width - 4, 72))}`));
  const style = OUTCOME_STYLE[s.outcome] ?? ((x: string) => x);
  out.push(`  ${style(` ${s.outcome} `)}  ${stripControl(headline(s, results, hasCandidate))}`);
  const exact = s.fidelity.EXACT ?? 0;
  if (results.length) {
    const trust = exact === results.length
      ? `baseline reproduced ${chain} exactly on ${exact} of ${results.length} (status, logs, compute, balances)`
      : `baseline reproduced ${chain} exactly on ${exact} of ${results.length}; the rest are excluded from the verdict`;
    out.push(pc.dim(`  ${pad("", vis(s.outcome) + 2)}  ${trust}`));
  }
  if (s.computeUnits && s.computeUnits.delta && !s.breaking) {
    out.push(pc.dim(`  ${pad("", vis(s.outcome) + 2)}  compute ${num(s.computeUnits.baseline)} → ${num(s.computeUnits.candidate)} (${pct(s.computeUnits.pct)})`));
  }
  return out.join("\n");
}

export function printSummary(ctx: RunContext, results: TxComparison[], opts?: SummaryOptions) {
  console.log(renderSummary(ctx, results, opts));
}
