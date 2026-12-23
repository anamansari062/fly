/** Render comparisons to the terminal, Markdown and JSON. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pc from "picocolors";
import type { LogDiffLine, TxComparison, Verdict, Fidelity } from "./compare.js";
import { credit, describeEvent, usd, type MarketEvent } from "./coingecko.js";
import { stripControl } from "./fixture.js";

/** How the transactions were chosen, when CoinGecko picked them. */
export interface ScenarioInfo {
  source: "coingecko";
  pool: string;
  poolName: string | null;
  dex: string | null;
  kind: "remove" | "add" | "any";
  minUsd: number | null;
  rank: "volume" | "recent";
  eventsFetched: number;
  eventsSelected: number;
  usdSelected: number;
}

export interface RunContext {
  /** mainnet, devnet, or "chain" for a replay of fixtures from several clusters. Absent means mainnet. */
  cluster?: string;
  program: string;
  slots: number[];
  baselineLabel: string;
  candidateLabel: string | null;
  stateSource: string;
  scenario?: ScenarioInfo;
  skipped: { slot: number; signature?: string; reason: string; incomplete?: boolean }[];
  startedAt: Date;
}

export function describeScenario(sc: ScenarioInfo): string {
  const one = sc.eventsSelected === 1;
  const what = (sc.kind === "remove" ? "withdrawal" : sc.kind === "add" ? "deposit" : "liquidity event") + (one ? "" : "s");
  const pool = sc.poolName ? `${sc.poolName} (${short(sc.pool)})` : sc.pool;
  return `CoinGecko: the ${one ? "" : `${sc.eventsSelected} `}${sc.rank === "volume" ? "largest" : "most recent"} ${what}${sc.minUsd ? ` over ${usd(sc.minUsd)}` : ""} on ${pool}${sc.dex ? ` · ${sc.dex}` : ""}, out of ${sc.eventsFetched} fetched (${usd(sc.usdSelected)} total)`;
}

const eventCell = (ms?: MarketEvent[]) => (ms ?? []).map((m) => `${m.kind === "remove" ? "withdraw" : "deposit"} ${usd(m.volumeUsd)}`).join(" + ");
const usdOf = (r: TxComparison) => (r.markets ?? []).reduce((acc, m) => acc + m.volumeUsd, 0);
// A raw comparison is still useful for diagnostics when the replay cannot be trusted.
const covered = (r: TxComparison) =>
  r.fidelity.verdict !== "DIVERGED" && !r.fidelity.staleAccounts?.length &&
  !r.fidelity.balanceMismatches?.length && !r.baseline.setupError &&
  r.diff?.verdict !== "NOT_RUN" && r.diff?.verdict !== "NOT_REACHED" &&
  !(r.markets?.length && !r.baseline.ok);

export function rowStatus(r: TxComparison) {
  const conclusive = covered(r);
  const raw = r.diff?.verdict;
  const comparison = !conclusive && raw !== "NOT_RUN" && raw !== "NOT_REACHED" ? "INCONCLUSIVE" : raw ?? null;
  return { conclusive, comparison };
}

/** Escape outside text for Markdown: no table breaks, line breaks, HTML, links or emphasis. */
export const md = (v: unknown) =>
  String(v ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[\\`*_{}[\]()<>#+!|~]/g, (c) => `\\${c}`);
/** A fenced block whose fence is longer than any backtick run in its lines, so log text can't close it. */
const fenced = (lang: string, lines: string[]) => {
  const longest = Math.max(0, ...lines.map((l) => Math.max(0, ...(l.match(/`+/g) ?? []).map((m) => m.length))));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}${lang}`, ...lines.map((l) => l.replace(/[\r\n]/g, " ")), fence];
};
/** A code span that can't be closed early. */
const code = (v: unknown) => `\`${String(v ?? "").replace(/[\p{Cc}\p{Cf}`]/gu, " ")}\``;

const short = (s: string, n = 8) => (s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-4)}` : s);
const num = (n: number) => n.toLocaleString("en-US");
const signed = (n: number) => (n > 0 ? `+${num(n)}` : num(n));
const formatStartedAt = (d: Date) => (Number.isNaN(d.getTime()) ? "unknown" : d.toISOString());

const VERDICT_COLOR: Record<Verdict, (s: string) => string> = {
  IDENTICAL: pc.green,
  CU_CHANGED: pc.cyan,
  LOGS_CHANGED: pc.yellow,
  BEHAVIOR_CHANGED: pc.magenta,
  BREAKING: (s) => pc.bold(pc.red(s)),
  FIXED: pc.blue,
  NOT_REACHED: pc.gray,
  NOT_RUN: pc.gray,
};
const FIDELITY_COLOR: Record<Fidelity, (s: string) => string> = {
  EXACT: pc.green,
  STATUS_MATCH: pc.yellow,
  DIVERGED: pc.red,
};

export function summarize(results: TxComparison[], ctx?: Pick<RunContext, "scenario" | "skipped" | "cluster">) {
  const verdicts: Partial<Record<Verdict, number>> = {};
  const fidelity: Partial<Record<Fidelity, number>> = {};
  for (const r of results) {
    fidelity[r.fidelity.verdict] = (fidelity[r.fidelity.verdict] ?? 0) + 1;
    if (r.diff) verdicts[r.diff.verdict] = (verdicts[r.diff.verdict] ?? 0) + 1;
  }
  const reliable = results.filter(covered);
  const withDiff = reliable.filter((r) => r.diff);
  const breaking = withDiff.filter((r) => r.diff!.verdict === "BREAKING").length;
  const inconclusive = results.length - reliable.length;
  const missed = ctx?.skipped?.filter((k) => k.incomplete).length ?? 0;
  const baseCu = withDiff.reduce((s, r) => s + r.baseline.computeUnits, 0);
  const candCu = withDiff.reduce((s, r) => s + (r.candidate?.computeUnits ?? 0), 0);
  // Market impact: how much real liquidity the tested events moved, and how much of it the candidate breaks.
  // Only transactions the candidate actually ran count as tested; the rest are reported as untested.
  const priced = results.filter((r) => r.markets?.length);
  const sumUsd = (rs: TxComparison[]) => rs.reduce((acc, r) => acc + usdOf(r), 0);
  const count = (rs: TxComparison[]) => rs.reduce((acc, r) => acc + r.markets!.length, 0);
  const tested = priced.filter((r) => r.diff && covered(r));
  const breakingRows = tested.filter((r) => r.diff!.verdict === "BREAKING");
  // Failed captures have no comparison row, but are still part of a selected pool scenario.
  const events = ctx?.scenario?.eventsSelected ?? count(priced);
  const usdTotal = ctx?.scenario?.usdSelected ?? sumUsd(priced);
  const untested = Math.max(0, events - count(tested));
  const market = events ? {
    events, usdTotal,
    eventsTested: count(tested),
    usdTested: sumUsd(tested),
    eventsUntested: untested,
    usdUntested: untested ? Math.max(0, usdTotal - sumUsd(tested)) : 0,
    eventsDiverged: count(priced.filter((r) => r.fidelity.verdict === "DIVERGED")),
    usdDiverged: sumUsd(priced.filter((r) => r.fidelity.verdict === "DIVERGED")),
    eventsBreaking: count(breakingRows),
    usdBreaking: sumUsd(breakingRows),
    usdBehaviorChanged: sumUsd(tested.filter((r) => r.diff!.verdict === "BEHAVIOR_CHANGED")),
    largestBreaking: breakingRows.flatMap((r) => r.markets!).sort((a, b) => b.volumeUsd - a.volumeUsd)[0] ?? null,
  } : null;
  const hasCandidate = results.some((r) => r.diff);
  const outcome = breaking ? "BREAKING"
    : !results.length || inconclusive || missed || (hasCandidate && untested) ? "INCONCLUSIVE"
    : !hasCandidate ? "BASELINE"
    : withDiff.some((r) => r.diff!.verdict !== "IDENTICAL" || !r.candidate?.ok) ? "REVIEW"
    : "IDENTICAL";
  return {
    outcome, inconclusive, missed, transactions: results.length, fidelity, verdicts, breaking,
    notRun: verdicts.NOT_RUN ?? 0,
    computeUnits: withDiff.length ? { baseline: baseCu, candidate: candCu, delta: candCu - baseCu, pct: baseCu ? ((candCu - baseCu) / baseCu) * 100 : 0 } : null,
    market,
    cluster: ctx?.cluster ?? "mainnet",
  };
}

export function marketVerdict(s: ReturnType<typeof summarize>): { tone: "bad" | "warn" | "good"; text: string } | null {
  const m = s.market;
  if (!m) return null;
  const ev = (n: number) => `${n} event${n === 1 ? "" : "s"}`;
  const gap = m.eventsUntested ? ` ${ev(m.eventsUntested)} (${usd(m.usdUntested)}) excluded from the comparison.` : "";
  if (s.breaking) {
    const what = m.eventsBreaking
      ? `breaks ${ev(m.eventsBreaking)} worth ${usd(m.usdBreaking)}${m.eventsBreaking > 1 && m.largestBreaking ? ` (largest: ${describeEvent(m.largestBreaking)})` : ""}`
      : `breaks ${s.breaking} transaction${s.breaking === 1 ? "" : "s"}`;
    return { tone: "bad", text: `candidate ${what}.${gap}` };
  }
  if (s.outcome === "INCONCLUSIVE" || m.eventsUntested) return {
    tone: "warn", text: gap ? `Fly excluded ${ev(m.eventsUntested)} worth ${usd(m.usdUntested)} from the comparison.` : "Some transactions could not be verified.",
  };
  if (s.outcome === "REVIEW") return { tone: "warn", text: `review the differences across ${ev(m.eventsTested)} tested. No new failures were confirmed.` };
  return { tone: "good", text: `identical results for ${ev(m.eventsTested)} tested.` };
}

/** One run-level explanation shared by the CLI, saved reports and web UI. */
export function explain(s: ReturnType<typeof summarize>, candidate: boolean) {
  const market = candidate && marketVerdict(s);
  const diverged = s.fidelity.DIVERGED ?? 0;
  const warning = diverged ? ` ${diverged} baseline replay${diverged === 1 ? "" : "s"} disagreed with ${s.cluster}. Check historical account state.` : "";
  if (market) return market.text[0].toUpperCase() + market.text.slice(1) + warning;
  if (!s.transactions) return "No transactions were replayed. Check the skipped transactions.";
  if (s.breaking) return `The candidate failed on ${s.breaking} transaction${s.breaking === 1 ? "" : "s"} that succeeded on the baseline.` + warning;
  if (s.outcome === "INCONCLUSIVE") return "Some transactions could not be verified. Review the replay details before relying on this run." + warning;
  if (!candidate) return `Baseline checked against ${s.cluster}. No candidate was compared.`;
  if (s.outcome === "REVIEW") return "Review the transaction differences and any existing failures.";
  return "The candidate matched the baseline on every transaction tested.";
}

function logDiffExcerpt(d: LogDiffLine[], context = 2, max = 40): LogDiffLine[] {
  const keep = new Set<number>();
  d.forEach((l, i) => {
    if (l.op !== " ") for (let j = Math.max(0, i - context); j <= Math.min(d.length - 1, i + context); j++) keep.add(j);
  });
  const out: LogDiffLine[] = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (last >= 0 && i > last + 1) out.push({ op: " ", line: "…" });
    out.push(d[i]);
    last = i;
    if (out.length >= max) {
      out.push({ op: " ", line: `… (${d.length - i - 1} more lines)` });
      break;
    }
  }
  return out;
}

// ---------------------------------------------------------------- terminal

export function printTerminal(ctx: RunContext, results: TxComparison[]) {
  const s = summarize(results, ctx);
  console.log();
  console.log(pc.bold("Fly report"));
  if (s.market) console.log(pc.dim(`  ${credit.label} · ${credit.url}`));
  if (ctx.scenario) console.log(`  scenarios  ${stripControl(describeScenario(ctx.scenario))}`);
  if (ctx.cluster && ctx.cluster !== "mainnet") console.log(`  cluster    ${ctx.cluster}`);
  console.log(`  program    ${stripControl(ctx.program)}`);
  console.log(`  slots      ${ctx.slots.join(", ")}`);
  console.log(`  baseline   ${stripControl(ctx.baselineLabel)}`);
  console.log(`  candidate  ${ctx.candidateLabel ? stripControl(ctx.candidateLabel) : pc.gray("(none: fidelity check only)")}`);
  console.log(`  state      ${stripControl(ctx.stateSource)}`);
  console.log();

  const hasMarket = results.some((r) => r.markets?.length);
  const header = [...(hasMarket ? ["market event"] : []), "slot", "tx", "on-chain", "replay fidelity", "verdict", "CU base → cand", "Δ CU"];
  const rows = results.map((r) => [
    ...(hasMarket ? [stripControl(eventCell(r.markets))] : []),
    String(r.slot),
    short(stripControl(r.signature)),
    r.onchain.ok ? "ok" : "err",
    FIDELITY_COLOR[r.fidelity.verdict](r.fidelity.verdict),
    rowStatus(r).comparison === "INCONCLUSIVE" ? pc.yellow("INCONCLUSIVE") : r.diff ? VERDICT_COLOR[r.diff.verdict](r.diff.verdict) : pc.gray("-"),
    r.diff ? `${num(r.baseline.computeUnits)} → ${num(r.candidate!.computeUnits)}` : num(r.baseline.computeUnits),
    r.diff ? (r.diff.cuDelta === 0 ? "0" : `${signed(r.diff.cuDelta)} (${r.diff.cuPct.toFixed(1)}%)`) : "",
  ]);
  // eslint-disable-next-line no-control-regex
  const vis = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "").length;
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => vis(r[i]))));
  const line = (cells: string[]) => "  " + cells.map((c, i) => c + " ".repeat(widths[i] - vis(c))).join("  ");
  console.log(pc.dim(line(header)));
  rows.forEach((r) => console.log(line(r)));
  console.log();

  for (const r of results) {
    const interesting = r.diff && r.diff.verdict !== "IDENTICAL";
    if (!interesting && r.fidelity.verdict === "EXACT") continue;
    console.log(pc.bold(`  ${r.slot} ${short(stripControl(r.signature), 10)}`));
    for (const m of r.markets ?? []) console.log(`    market: ${stripControl(describeEvent(m))} · ${stripControl(m.timestamp)}`);
    if (r.fidelity.verdict !== "EXACT") {
      const parts = [];
      if (!r.fidelity.statusMatch) parts.push(`status on-chain=${stripControl(r.onchain.err ?? "ok")} replay=${stripControl(r.baseline.err ?? "ok")}`);
      if (r.fidelity.cuDelta) parts.push(`CU ${signed(r.fidelity.cuDelta)} vs chain`);
      if (!r.fidelity.logsMatch) parts.push("logs differ from chain");
      if (r.fidelity.tokenMismatches?.length) parts.push(`${r.fidelity.tokenMismatches.length} token balance(s) differ from chain`);
      if (r.fidelity.balanceMismatches.length) parts.push(`${r.fidelity.balanceMismatches.length} balance change(s) differ from chain`);
      if (r.fidelity.staleAccounts.length) parts.push(`${r.fidelity.staleAccounts.length} snapshot account(s) stale vs pre-tx balance`);
      console.log(`    ${FIDELITY_COLOR[r.fidelity.verdict]("fidelity")}: ${parts.join("; ")}`);
    }
    if (r.diff && interesting) {
      if (r.candidate?.err && r.candidate.err !== r.baseline.err) console.log(`    ${pc.red("candidate error")}: ${stripControl(r.candidate.err)}`);
      if (r.diff.cuDelta) console.log(`    CU ${num(r.baseline.computeUnits)} → ${num(r.candidate!.computeUnits)} (${signed(r.diff.cuDelta)}, ${r.diff.cuPct.toFixed(1)}%)`);
      if (r.diff.accountChanges.length) console.log(`    state: ${r.diff.accountChanges.length} account(s) end differently`);
      if (r.diff.returnDataChanged) console.log(`    return data changed`);
      if (r.diff.logsChanged) {
        for (const l of logDiffExcerpt(r.diff.logDiff, 1, 12)) {
          const t = `      ${l.op} ${stripControl(l.line)}`;
          console.log(l.op === "-" ? pc.red(t) : l.op === "+" ? pc.green(t) : pc.dim(t));
        }
      }
    }
  }

  if (ctx.skipped.length) {
    console.log(pc.dim(`  skipped ${ctx.skipped.length}:`));
    for (const k of ctx.skipped.slice(0, 8)) console.log(pc.dim(`    ${k.slot} ${k.signature ? short(stripControl(k.signature)) : ""} ${stripControl(k.reason)}`));
    if (ctx.skipped.length > 8) console.log(pc.dim(`    … ${ctx.skipped.length - 8} more (see report)`));
  }

  console.log();
  const v = Object.entries(s.verdicts).map(([k, n]) => `${s.inconclusive ? pc.gray(k) : VERDICT_COLOR[k as Verdict](k)} ${n}`).join("  ");
  const f = Object.entries(s.fidelity).map(([k, n]) => `${FIDELITY_COLOR[k as Fidelity](k)} ${n}`).join("  ");
  console.log(`  ${pc.bold(String(s.transactions))} tx replayed   fidelity: ${f || "-"}   ${v ? `raw verdicts: ${v}` : ""}`);
  if (s.computeUnits) console.log(`  total CU ${num(s.computeUnits.baseline)} → ${num(s.computeUnits.candidate)} (${signed(s.computeUnits.delta)}, ${s.computeUnits.pct.toFixed(2)}%)`);
  console.log(`  ${s.outcome}  ${stripControl(explain(s, !!ctx.candidateLabel))}`);
  if (s.market) {
    console.log(`  market: ${s.market.events} selected (${usd(s.market.usdTotal)}), ${s.market.eventsTested} compared (${usd(s.market.usdTested)})`);
  }
}

// ---------------------------------------------------------------- markdown

export function toMarkdown(ctx: RunContext, results: TxComparison[]): string {
  const s = summarize(results, ctx);
  const out: string[] = [];
  out.push(`# Fly upgrade report`, "");
  if (s.market) out.push(`[${credit.label}](${credit.url}) · USD figures reflect historical event values. Totals use unrounded amounts.`, "");
  out.push(`| | |`, `|---|---|`);
  if (ctx.scenario) out.push(`| Scenarios | ${md(describeScenario(ctx.scenario))} |`);
  out.push(`| Cluster | ${md(ctx.cluster ?? "mainnet")} |`);
  out.push(`| Program | ${code(ctx.program)} |`);
  out.push(`| Slots | ${ctx.slots.join(", ")} |`);
  out.push(`| Baseline | ${md(ctx.baselineLabel)} |`);
  out.push(`| Candidate | ${ctx.candidateLabel ? md(ctx.candidateLabel) : "_none (fidelity check only)_"} |`);
  out.push(`| State | ${md(ctx.stateSource)} |`);
  out.push(`| Generated | ${formatStartedAt(ctx.startedAt)} |`, "");

  out.push(`## Summary`, "", `**${s.outcome}** — ${md(explain(s, !!ctx.candidateLabel))}`, "");
  out.push(`- **${s.transactions}** transactions replayed`);
  out.push(`- Replay fidelity (baseline vs chain): ${Object.entries(s.fidelity).map(([k, n]) => `${k} ${n}`).join(", ") || "-"}`);
  if (Object.keys(s.verdicts).length) out.push(`- Raw candidate verdicts: ${Object.entries(s.verdicts).map(([k, n]) => `**${k}** ${n}`).join(", ")}`);
  if (s.computeUnits) out.push(`- Compute units: ${num(s.computeUnits.baseline)} → ${num(s.computeUnits.candidate)} (${signed(s.computeUnits.delta)}, ${s.computeUnits.pct.toFixed(2)}%)`);
  if (s.market) {
    const m = s.market;
    const events = (count: number) => count === 1 ? "event" : "events";
    if (ctx.candidateLabel) {
      out.push(`- Fly compared **${m.eventsTested} of ${m.events}** selected ${events(m.events)} worth **${md(usd(m.usdTested))}**`);
      if (m.eventsUntested) out.push(`- Fly excluded ${m.eventsUntested} ${events(m.eventsUntested)} worth ${md(usd(m.usdUntested))}`);
      if (m.eventsBreaking) out.push(`- The new build rejected **${m.eventsBreaking}** ${events(m.eventsBreaking)} worth **${md(usd(m.usdBreaking))}**`);
    } else {
      out.push(`- Selected **${m.events}** liquidity ${events(m.events)} worth **${md(usd(m.usdTotal))}**`);
    }
    if (ctx.candidateLabel && s.market.usdBehaviorChanged) out.push(`- It changes the outcome of another ${md(usd(s.market.usdBehaviorChanged))} (BEHAVIOR\\_CHANGED)`);
  }
  out.push("");

  const hasMarket = results.some((r) => r.markets?.length);
  out.push(`| ${hasMarket ? "Market event | " : ""}Slot | Transaction | On-chain | Fidelity | Verdict | CU baseline | CU candidate | Δ |`);
  out.push(`|${hasMarket ? "---|" : ""}---|---|---|---|---|---|---|---|`);
  for (const r of results) {
    out.push(
      `| ${hasMarket ? `${md(eventCell(r.markets)) || "-"} | ` : ""}${r.slot} | [\`${short(r.signature)}\`](https://solscan.io/tx/${r.signature}) | ${r.onchain.ok ? "ok" : "err"} | ${r.fidelity.verdict} | ${rowStatus(r).comparison ?? "-"} | ${num(r.baseline.computeUnits)} | ${r.candidate ? num(r.candidate.computeUnits) : "-"} | ${r.diff ? signed(r.diff.cuDelta) : "-"} |`,
    );
  }
  out.push("");

  out.push(`## Transactions`, "");
  for (const r of results) {
    out.push(`### Slot ${r.slot} · \`${short(r.signature, 10)}\``, "");
    for (const m of r.markets ?? []) {
      out.push(`**Market event:** ${md(describeEvent(m))} · ${md(m.timestamp)}${m.from ? ` · by ${code(m.from)}` : ""}${m.poolName ? ` · ${md(m.poolName)}` : ""}`, "");
    }
    out.push(`Fixture: ${code(r.fixturePath)}`, "");
    out.push(`| | On-chain | Baseline replay | Candidate replay |`, `|---|---|---|---|`);
    out.push(`| Status | ${md(r.onchain.err ?? "ok")} | ${md(r.baseline.err ?? "ok")} | ${r.candidate ? md(r.candidate.err ?? "ok") : "-"} |`);
    out.push(`| Compute units | ${r.onchain.computeUnits === null ? "?" : num(r.onchain.computeUnits)} | ${num(r.baseline.computeUnits)} | ${r.candidate ? num(r.candidate.computeUnits) : "-"} |`);
    out.push(`| Log lines | ${r.onchain.logs.length} | ${r.baseline.logs.length} | ${r.candidate ? r.candidate.logs.length : "-"} |`);
    out.push(`| Program sha256 | | \`${r.baseline.programSha.slice(0, 16)}\` | ${r.candidate ? `\`${r.candidate.programSha.slice(0, 16)}\`` : "-"} |`, "");

    out.push(`**Fidelity: ${r.fidelity.verdict}.**${r.fidelity.balancesChecked ? "" : " Balance changes were not checked because the replay failed (LiteSVM returns no post-state for failed transactions)."}`);
    if (r.fidelity.tokenMismatches?.length) {
      out.push("", "Token balances after replay (raw units)", "", "| Account | On-chain | Replay |", "|---|---|---|");
      for (const t of r.fidelity.tokenMismatches) out.push(`| ${code(t.address)} | ${md(t.onchain)} | ${md(t.replay ?? "missing or changed")} |`);
    }
    if (r.fidelity.staleAccounts.length) {
      out.push("", `Snapshot lamports that differ from the chain's pre-tx balance (stale input state):`, "", `| Account | Snapshot | On-chain pre-tx |`, `|---|---|---|`);
      for (const b of r.fidelity.staleAccounts.slice(0, 10)) out.push(`| ${code(b.address)} | ${md(b.snapshot)} | ${md(b.onchain)} |`);
    }
    if (r.fidelity.balanceMismatches.length) {
      out.push("", `Lamport changes that differ from chain:`, "", `| Account | On-chain Δ | Replay Δ |`, `|---|---|---|`);
      for (const b of r.fidelity.balanceMismatches.slice(0, 10)) out.push(`| ${code(b.address)} | ${md(b.onchainDelta)} | ${md(b.replayDelta)} |`);
    }
    if (!r.fidelity.logsMatch) {
      out.push("", `<details><summary>Logs: chain (−) vs baseline replay (+)</summary>`, "");
      out.push(...fenced("diff", logDiffExcerpt(r.fidelity.logDiff).map((l) => `${l.op}${l.line}`)), "</details>");
    }
    out.push("");

    if (r.diff) {
      out.push(`**${!covered(r) ? "Diagnostic comparison only" : "Candidate"}: ${r.diff.verdict}.** CU ${signed(r.diff.cuDelta)} (${r.diff.cuPct.toFixed(2)}%).`, "");
      if (r.diff.accountChanges.length) {
        out.push(`| Account | Lamports (base → cand) | Owner (base → cand) | Data |`, `|---|---|---|---|`);
        for (const c of r.diff.accountChanges) {
          const lam = c.lamports ? `${md(c.lamports.baseline)} → ${md(c.lamports.candidate)}` : "same";
          const owner = c.owner ? `${code(c.owner.baseline)} → ${code(c.owner.candidate)}` : "same";
          const data = c.data ? `${c.data.bytesDiffering} bytes differ (first at offset ${c.data.firstOffset}; len ${c.data.baselineLen} → ${c.data.candidateLen})` : "same";
          out.push(`| ${code(c.address)} | ${lam} | ${owner} | ${data} |`);
        }
        out.push("");
      }
      if (r.diff.returnDataChanged) {
        out.push(`Return data: ${code(r.baseline.returnData?.data ?? "none")} → ${code(r.candidate!.returnData?.data ?? "none")}`, "");
      }
      if (r.diff.logsChanged) {
        out.push(`<details open><summary>Logs: baseline (−) vs candidate (+)</summary>`, "");
        out.push(...fenced("diff", logDiffExcerpt(r.diff.logDiff).map((l) => `${l.op}${l.line}`)), "</details>", "");
      }
    }
    if (r.notes.length) {
      out.push(...r.notes.map((n) => `> ${md(n)}`), "");
    }
  }

  if (ctx.skipped.length) {
    out.push(`## Skipped`, "", `| Slot | Transaction | Reason |`, `|---|---|---|`);
    for (const k of ctx.skipped) out.push(`| ${k.slot} | ${k.signature ? code(short(k.signature)) : ""} | ${md(k.reason)} |`);
    out.push("");
  }

  out.push(`## How to read this`, "");
  out.push(`- **Fidelity** checks the baseline replay against what actually happened on chain. \`EXACT\` means: same status and error, same compute units, identical logs, every snapshotted account's lamports equal the chain's pre-transaction balance, and (for successful replays) every lamport change matches. New captures also compare recorded SPL token amounts when available. Other account data cannot be checked. \`DIVERGED\` means the status, error or recorded token amounts disagree with ${ctx.cluster ?? "mainnet"}. Its candidate verdict is diagnostic only.`);
  out.push(`- **Verdict** compares the candidate against the baseline on identical inputs: \`IDENTICAL\` → \`CU_CHANGED\` → \`LOGS_CHANGED\` → \`BEHAVIOR_CHANGED\` (different account state, return data or error) → \`BREAKING\` (baseline succeeded, candidate failed). \`NOT_REACHED\` means the transaction failed before it called the program, so nothing was compared.`);
  out.push(`- Latest state is approximate. Archive snapshots use the start of the slot. Earlier transactions in that slot are not applied. Inconclusive rows are excluded from confirmed regressions, compute totals and compared market value.`);
  return out.join("\n");
}

// ---------------------------------------------------------------- json

export function toJson(ctx: RunContext, results: TxComparison[]) {
  const strip = (r: TxComparison["baseline"] | null) =>
    r && {
      setupError: r.setupError,
      programSha: r.programSha,
      ok: r.ok,
      err: r.err,
      computeUnits: r.computeUnits,
      logs: r.logs,
      returnData: r.returnData,
    };
  const summary = summarize(results, ctx);
  return {
    ...ctx,
    startedAt: formatStartedAt(ctx.startedAt),
    summary,
    ...(summary.market ? { attribution: credit } : {}),
    explanation: explain(summary, !!ctx.candidateLabel),
    results: results.map((r) => ({ ...r, ...rowStatus(r), baseline: strip(r.baseline), candidate: strip(r.candidate) })),
  };
}

export const stringify = (v: unknown, space = 2) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), space);

export function writeReports(outDir: string, ctx: RunContext, results: TxComparison[]) {
  const stamp = (Number.isNaN(ctx.startedAt.getTime()) ? new Date() : ctx.startedAt).toISOString().replace(/[:.]/g, "-");
  const tag = ctx.program.slice(0, 8).replace(/[^1-9A-HJ-NP-Za-km-z]/g, "") || "fixtures";
  const dir = join(outDir, `${stamp}-${tag}`);
  mkdirSync(dir, { recursive: true });
  const md = join(dir, "report.md");
  const json = join(dir, "report.json");
  writeFileSync(md, toMarkdown(ctx, results));
  writeFileSync(json, stringify(toJson(ctx, results)));
  return { dir, md, json };
}
