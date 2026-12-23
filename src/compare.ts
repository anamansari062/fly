/** Turn run results into verdicts: does the replay match the chain, and what did the candidate change? */
import { diffArrays } from "diff";
import { tokenAmount, type Fixture } from "./fixture.js";
import type { MarketEvent } from "./coingecko.js";
import { type RunResult, formatOnchainError } from "./simulate.js";
import { isSkipped } from "./capture.js";
import type { StateKind } from "./state.js";

export type Fidelity = "EXACT" | "STATUS_MATCH" | "DIVERGED";
export type Verdict = "IDENTICAL" | "CU_CHANGED" | "LOGS_CHANGED" | "BEHAVIOR_CHANGED" | "BREAKING" | "FIXED" | "NOT_REACHED" | "NOT_RUN";

export interface AccountChange {
  address: string;
  lamports?: { baseline: string; candidate: string };
  owner?: { baseline: string; candidate: string };
  data?: { baselineLen: number; candidateLen: number; bytesDiffering: number; firstOffset: number };
}

export interface LogDiffLine {
  op: " " | "-" | "+";
  line: string;
}

export interface TxComparison {
  slot: number;
  signature: string;
  fixturePath: string;
  stateKind: StateKind;
  /** The real market event (CoinGecko) this transaction executed, if known. */
  markets?: MarketEvent[];
  notes: string[];
  onchain: { ok: boolean; err: string | null; computeUnits: number | null; logs: string[] };
  baseline: RunResult;
  candidate: RunResult | null;
  fidelity: {
    verdict: Fidelity;
    statusMatch: boolean;
    cuDelta: number | null;
    logsMatch: boolean;
    /** Accounts whose lamport change (post − pre) differs between chain and replay. */
    balanceMismatches: { address: string; onchainDelta: string; replayDelta: string }[];
    /** Accounts whose snapshotted lamports differ from the chain's recorded pre-tx balance: the snapshot is stale. */
    staleAccounts: { address: string; snapshot: string; onchain: string }[];
    /** False when the replay failed: LiteSVM returns no post-state then, so balances were not compared. */
    balancesChecked: boolean;
    tokenMismatches: { address: string; onchain: string; replay: string | null }[];
    logDiff: LogDiffLine[];
  };
  diff: {
    verdict: Verdict;
    cuDelta: number;
    cuPct: number;
    logsChanged: boolean;
    logDiff: LogDiffLine[];
    returnDataChanged: boolean;
    accountChanges: AccountChange[];
  } | null;
}

/** The runtime's "Program X consumed N of M compute units" lines vary with CU; that's reported separately, not as a log change. */
const METER = /^(Program \w+ consumed )\d+ of \d+( compute units)$/;
const normalize = (l: string) => l.replace(METER, "$1N of M$2");

function logDiff(a: string[], b: string[], normalizeCu: boolean): LogDiffLine[] {
  const na = normalizeCu ? a.map(normalize) : a;
  const nb = normalizeCu ? b.map(normalize) : b;
  if (na.length + nb.length > 1000) {
    let prefix = 0;
    const minLen = Math.min(na.length, nb.length);
    while (prefix < minLen && na[prefix] === nb[prefix]) prefix++;
    let suffix = 0;
    while (suffix < minLen - prefix && na[na.length - 1 - suffix] === nb[nb.length - 1 - suffix]) suffix++;
    const out: LogDiffLine[] = [];
    for (let i = 0; i < prefix; i++) out.push({ op: " ", line: na[i] });
    for (let i = prefix; i < na.length - suffix; i++) out.push({ op: "-", line: na[i] });
    for (let i = prefix; i < nb.length - suffix; i++) out.push({ op: "+", line: nb[i] });
    for (let i = na.length - suffix; i < na.length; i++) out.push({ op: " ", line: na[i] });
    return out;
  }
  const out: LogDiffLine[] = [];
  for (const part of diffArrays(na, nb)) {
    const op = part.added ? "+" : part.removed ? "-" : " ";
    for (const line of part.value) out.push({ op, line });
  }
  return out;
}

function changed(d: LogDiffLine[]) {
  return d.some((l) => l.op !== " ");
}

function accountChanges(fx: Fixture, base: RunResult, cand: RunResult): AccountChange[] {
  const out: AccountChange[] = [];
  const addrs = new Set([...base.post.keys(), ...cand.post.keys()]);
  for (const address of addrs) {
    const a = base.post.get(address);
    const b = cand.post.get(address);
    if (!a || !b) continue;
    const c: AccountChange = { address };
    if (a.lamports !== b.lamports) c.lamports = { baseline: a.lamports.toString(), candidate: b.lamports.toString() };
    if (a.owner !== b.owner) c.owner = { baseline: a.owner, candidate: b.owner };
    if (a.data.length !== b.data.length || Buffer.compare(Buffer.from(a.data), Buffer.from(b.data)) !== 0) {
      let differing = 0;
      let first = -1;
      const n = Math.max(a.data.length, b.data.length);
      for (let i = 0; i < n; i++) {
        if (a.data[i] !== b.data[i]) {
          differing++;
          if (first < 0) first = i;
        }
      }
      c.data = { baselineLen: a.data.length, candidateLen: b.data.length, bytesDiffering: differing, firstOffset: first };
    }
    if (c.lamports || c.owner || c.data) out.push(c);
  }
  return out;
}

export function compare(fx: Fixture, fixturePath: string, baseline: RunResult, candidate: RunResult | null): TxComparison {
  const onErr = formatOnchainError(fx.onchain.err);
  const onchain = { ok: !fx.onchain.err, err: onErr, computeUnits: fx.onchain.computeUnits, logs: fx.onchain.logs };

  // ---- Fidelity: baseline replay vs what actually happened on chain.
  const statusMatch = onchain.ok === baseline.ok && (onchain.ok || onErr === baseline.err);
  const cuDelta = onchain.computeUnits === null ? null : baseline.computeUnits - onchain.computeUnits;
  const fLogDiff = logDiff(onchain.logs, baseline.logs, false);
  const logsMatch = !changed(fLogDiff);
  const balanceMismatches: TxComparison["fidelity"]["balanceMismatches"] = [];
  const staleAccounts: TxComparison["fidelity"]["staleAccounts"] = [];
  const snapshot = new Map(fx.accounts.map((a) => [a.address, BigInt(a.lamports)]));
  // Accounts Fly deliberately doesn't snapshot (programs, builtins, sysvars): LiteSVM supplies them.
  const omitted = new Set([...fx.programs.map((p) => p.programId), ...(fx.omitted ?? [])]);
  const balancesChecked = baseline.ok;
  fx.accountKeys.forEach((addr, i) => {
    if (omitted.has(addr) || isSkipped(addr)) return;
    const chainPre = fx.onchain.preBalances[i];
    const chainPost = fx.onchain.postBalances[i];
    if (chainPre === undefined || chainPost === undefined) return;
    // Absent from the snapshot means "did not exist before the block" (0 lamports).
    const pre = snapshot.get(addr) ?? 0n;
    if (pre.toString() !== chainPre) staleAccounts.push({ address: addr, snapshot: pre.toString(), onchain: chainPre });
    const post = baseline.post.get(addr);
    if (!balancesChecked || !post) return;
    const replayDelta = post.lamports - pre;
    const chainDelta = BigInt(chainPost) - BigInt(chainPre);
    if (replayDelta !== chainDelta) {
      balanceMismatches.push({ address: addr, onchainDelta: chainDelta.toString(), replayDelta: replayDelta.toString() });
    }
  });
  const tokenMismatches: TxComparison["fidelity"]["tokenMismatches"] = [];
  if (balancesChecked) {
    for (const b of fx.onchain.postTokens ?? []) {
      const account = baseline.post.get(b.address);
      const replay = account ? tokenAmount(account, b) : null;
      if (replay !== b.amount) tokenMismatches.push({ address: b.address, onchain: b.amount, replay });
    }
  }
  const fidelity: Fidelity = !statusMatch || tokenMismatches.length > 0
    ? "DIVERGED"
    : cuDelta === 0 && logsMatch && balanceMismatches.length === 0 && staleAccounts.length === 0
      ? "EXACT"
      : "STATUS_MATCH";

  // ---- Upgrade diff: candidate vs baseline on identical inputs.
  let diff: TxComparison["diff"] = null;
  if (candidate) {
    const dLogs = logDiff(baseline.logs, candidate.logs, true);
    const logsChanged = changed(dLogs);
    const returnDataChanged = JSON.stringify(baseline.returnData) !== JSON.stringify(candidate.returnData);
    const accts = baseline.ok && candidate.ok ? accountChanges(fx, baseline, candidate) : [];
    const cuDeltaC = candidate.computeUnits - baseline.computeUnits;
    // A truncated log can hide the invocation, so only claim NOT_REACHED when both logs are complete.
    const reached = (r: RunResult) => r.logs.some((l) => l.startsWith(`Program ${fx.program} invoke`) || l === "Log truncated");
    let verdict: Verdict;
    if (candidate.setupError || baseline.setupError) verdict = "NOT_RUN";
    else if (!reached(baseline) && !reached(candidate)) verdict = "NOT_REACHED";
    else if (baseline.ok && !candidate.ok) verdict = "BREAKING";
    else if (!baseline.ok && candidate.ok) verdict = "FIXED";
    else if (baseline.err !== candidate.err || accts.length || returnDataChanged) verdict = "BEHAVIOR_CHANGED";
    else if (logsChanged) verdict = "LOGS_CHANGED";
    else if (cuDeltaC !== 0) verdict = "CU_CHANGED";
    else verdict = "IDENTICAL";
    diff = {
      verdict,
      cuDelta: cuDeltaC,
      cuPct: baseline.computeUnits ? (cuDeltaC / baseline.computeUnits) * 100 : 0,
      logsChanged,
      logDiff: dLogs,
      returnDataChanged,
      accountChanges: accts,
    };
  }

  return {
    slot: fx.slot,
    signature: fx.signature,
    fixturePath,
    stateKind: fx.state.kind,
    ...(fx.markets?.length ? { markets: fx.markets } : {}),
    notes: fx.notes,
    onchain,
    baseline,
    candidate,
    fidelity: { verdict: fidelity, statusMatch, cuDelta, logsMatch, balanceMismatches, staleAccounts, balancesChecked, tokenMismatches, logDiff: fLogDiff },
    diff,
  };
}
