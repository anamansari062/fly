const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Every value from the server goes through esc() or num(): fixtures and reports can come from anyone.
const num = (n) => esc(Number(n).toLocaleString("en-US"));
const signed = (n) => (Number(n) > 0 ? "+" : "") + num(n);
const pct = (n) => esc(Number(n).toFixed(2));
const short = (s, n = 8) => (s && s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-4)}` : (s ?? ""));
const PILL = {
  INCONCLUSIVE: "p-warn",
  IDENTICAL: "p-ok",
  EXACT: "p-ok",
  CU_CHANGED: "p-info",
  LOGS_CHANGED: "p-warn",
  STATUS_MATCH: "p-warn",
  BEHAVIOR_CHANGED: "p-violet",
  BREAKING: "p-bad",
  DIVERGED: "p-bad",
  FIXED: "p-info",
  NOT_REACHED: "p-gray",
  NOT_RUN: "p-gray",
};
const pill = (v) => `<span class="pill ${PILL[v] ?? "p-gray"}">${esc(v)}</span>`;

const paths = {
  bolt: "M14 2 4 14h7l-1 8 10-12h-7z",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  back: "M20 12H4m6-6-6 6 6 6",
  x: "m6 6 12 12M18 6 6 18",
  upload: "M12 16V3M7 8l5-5 5 5M4 15v5h16v-5",
  download: "M12 3v13M7 11l5 5 5-5M4 16v5h16v-5",
  file: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h5",
};
const icon = (name) => `<svg aria-hidden="true" class="ic" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
$$("[data-icon]").forEach((el) => (el.outerHTML = icon(el.dataset.icon)));

const form = $("#f-test"),
  fields = $("fieldset", form),
  output = $("#out-test");
const pool = $("#pool"),
  program = $("#program"),
  slots = $("#slots"),
  example = $("#example-test");
const dropzone = $("#dropzone"),
  choose = $("#choose-build"),
  input = $("#file-input");
const initialTitle = $("#title").textContent,
  initialSubtitle = $("#subtitle").textContent;
const uploadPrompt = $("#file-label").innerHTML,
  buildHint = $("#build-hint").textContent,
  poolHint = $("#pool-hint").textContent;
const memoSample = {
  dir: "examples/memo",
  name: "memo-candidate.so",
  program: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  slots: "480197759–480197760",
};
const poolSample = {
  dir: "examples/meteora",
  name: "minimum-deposit.so",
  pool: "73RprAQoNNjijUHswghSgVVv4GZZeVk7m7HQWpEdizqB",
};
// Only the example button selects saved events. Pasting the same pool always requests live data.
let savedPool = false;
const addressPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// Each mode owns its inputs. In particular, a manual demo must never supply the pool's build.
const builds = { pool: null, manual: null };
let mode = history.state?.mode === "manual" ? "manual" : "pool";
let coinGeckoAvailable = true;
let hosted = false;
let maxBuildMB = 20;
let routeVersion = 0;

function message(el, text = "") {
  el.textContent = text;
  el.hidden = !text;
}
function fieldError(control, error, text = "") {
  message(error, text);
  if (text) control.setAttribute("aria-invalid", "true");
  else control.removeAttribute("aria-invalid");
}
function hasInput() {
  return !!(builds[mode] || (mode === "pool" ? pool.value : program.value || slots.value));
}
function updateExample() {
  example.textContent = hasInput() ? "Clear all" : "Use example";
}
function selectMode(next) {
  mode = next;
  const automatic = mode === "pool";
  const unavailable = automatic && !coinGeckoAvailable;
  $("#mode-" + mode).checked = true;
  $("#unavailable").hidden = !unavailable;
  $("#pool-fields").hidden = !automatic;
  $('label[for="pool"]').hidden = !automatic;
  pool.disabled = !automatic;
  $("#program-fields").hidden = automatic;
  $('label[for="program"]').hidden = automatic;
  $("#slot-fields").hidden = automatic;
  program.disabled = slots.disabled = automatic;
  setBuild(builds[mode]);
}
for (const radio of $$('input[name="mode"]')) {
  radio.onchange = () => selectMode(radio.value);
}
// The server supplies a boolean. API credentials stay on the server.
async function loadMode() {
  selectMode(mode);
  try {
    const config = await (await request("/api/config")).json();
    hosted = config.hosted === true;
    if (hosted) {
      maxBuildMB = 4;
      $("#slots-hint").textContent = "Choose up to three slots. Use commas or a range.";
      setBuild(builds[mode]);
    }
    if (config.coingecko === false) {
      coinGeckoAvailable = false;
      if (mode === "pool") selectMode("pool");
    }
  } catch {
    // A failed configuration check should not block a test. /api/test reports its own errors.
  }
}
function setBuild(file) {
  builds[mode] = file;
  $("#remove-build").hidden = !file;
  dropzone.classList.toggle("attached", !!file);
  $("svg", choose).outerHTML = icon(file ? "file" : "upload");
  if (file) $("#file-label").textContent = file.name;
  else $("#file-label").innerHTML = uploadPrompt;
  $("#pool-hint").textContent = savedPool
    ? "Three saved PSTR / WBTC deposits on Meteora. Edit the address to test live events."
    : poolHint;
  let hint = buildHint;
  if (file === memoSample) hint = "This example uses four saved mainnet transactions.";
  else if (file === poolSample) hint = "This demo build adds a minimum deposit of 0.0004 WBTC.";
  else if (mode === "pool" && savedPool)
    hint = file ? "Fly will compare this file with the saved Meteora build." : "Run the saved deposits or add a Meteora build to compare.";
  else if (file) hint = "Fly will compare this file with the deployed program.";
  else if (mode === "pool") hint = "Upload your pool program’s .so file to compare it with the deployed version.";
  $("#build-hint").textContent = hint + (hosted && !file ? " Maximum 4 MB." : "");
  const problem =
    file && !/\.so$/i.test(file.name)
      ? "Choose a Solana program file ending in .so."
      : file?.size > maxBuildMB * 1024 * 1024
        ? `Choose a file of ${maxBuildMB} MB or less.`
        : "";
  fieldError(choose, $("#build-error"), problem);
  message($("#err-test"));
  updateExample();
}
example.onclick = () => {
  const clear = hasInput();
  if (mode === "pool") {
    savedPool = !clear;
    pool.value = clear ? "" : poolSample.pool;
    fieldError(pool, $("#pool-error"));
    setBuild(clear ? null : poolSample);
  } else {
    program.value = clear ? "" : memoSample.program;
    slots.value = clear ? "" : memoSample.slots;
    fieldError(program, $("#program-error"));
    fieldError(slots, $("#slots-error"));
    setBuild(clear ? null : memoSample);
  }
  if (clear) (mode === "pool" ? pool : program).focus();
  else $("#run-test").focus();
};
for (const field of [pool, program, slots]) {
  field.oninput = () => {
    fieldError(field, $("#" + field.id + "-error"));
    message($("#err-test"));
    // A sample build must never follow an edit into a live test.
    if (field === pool && savedPool) {
      savedPool = false;
      setBuild(builds.pool === poolSample ? null : builds.pool);
    } else if (builds[mode] === memoSample) setBuild(null);
    updateExample();
  };
}
choose.onclick = () => input.click();
input.onchange = () => {
  if (input.files.length) setBuild(input.files[0]);
  input.value = "";
};
$("#remove-build").onclick = () => {
  setBuild(null);
  choose.focus();
};
dropzone.ondragover = (event) => {
  event.preventDefault();
  if (!fields.disabled) dropzone.classList.add("dragging");
};
dropzone.ondragleave = () => dropzone.classList.remove("dragging");
dropzone.ondrop = (event) => {
  event.preventDefault();
  dropzone.classList.remove("dragging");
  if (!fields.disabled && event.dataTransfer.files.length) setBuild(event.dataTransfer.files[0]);
};

function validate() {
  if (mode === "pool") {
    const address = pool.value.trim();
    if (address && !coinGeckoAvailable && !(savedPool && address === poolSample.pool)) {
      fieldError(pool, $("#pool-error"), "Live pools need a CoinGecko API key. Clear the form and choose Use example to replay saved deposits.");
      return null;
    }
    fieldError(
      pool,
      $("#pool-error"),
      !address
        ? "Enter a pool address or use the example."
        : !addressPattern.test(address)
          ? "Enter a valid Solana pool address."
          : "",
    );
    if (!validFields()) return null;
    return { mode: "pool", pool: address, kind: "any", rank: "volume", limit: 10, scan: 100 };
  }
  const address = program.value.trim();
  const range = slots.value.trim().replace(/\s*[-–—]\s*/g, "-");
  const parts = range.split(/[,\s]+/).filter(Boolean);
  fieldError(
    program,
    $("#program-error"),
    !address
      ? "Enter a program ID or use the example."
      : !addressPattern.test(address)
        ? "Enter a valid Solana program address."
        : "",
  );
  let slotError = parts.length ? "" : "Enter at least one slot.";
  for (const part of parts) {
    const bounds = part.split("-").map(Number);
    if (!/^\d+(-\d+)?$/.test(part) || bounds.some((n) => !Number.isSafeInteger(n) || n < 1)) {
      slotError = "Use positive slot numbers, such as 480197759.";
    } else if (bounds[1] < bounds[0] || bounds[1] - bounds[0] >= 50) {
      slotError = "Use an ascending range of up to 50 slots.";
    }
    if (slotError) break;
  }
  fieldError(slots, $("#slots-error"), slotError);
  if (!validFields()) return null;
  return { mode: "manual", program: address, slots: range };
}
function validFields() {
  const invalid = $('[aria-invalid="true"]:enabled', form);
  invalid?.focus();
  return !invalid;
}

async function request(path, options) {
  const res = await fetch(path, options);
  if (res.status === 429) throw new Error("Test limit reached. Please wait five minutes before trying again.");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "Fly could not complete the request. Please try again.");
  }
  return res;
}

const progress = (text) => ($("#status-test").textContent = text);
async function run(path, body) {
  const res = await request(path, body instanceof FormData ? {
    method: "POST",
    headers: { "x-fly-test": "1" },
    body,
  } : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The connection ended before the report arrived. Please try again.");
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const entry = JSON.parse(line);
        if (entry.type === "error") throw new Error(entry.message);
        if (entry.type === "done") return { id: entry.report.id, data: entry.data, markdown: entry.markdown };
        if (entry.type === "log" && entry.level === "step") {
          const slot = /^slot (\d+)/.exec(entry.msg)?.[1];
          if (entry.msg.startsWith("CoinGecko:")) progress("Finding events on CoinGecko…");
          else if (entry.msg.includes("fetching block")) progress(`Reading slot ${slot}…`);
          else if (entry.msg.includes("snapshot")) progress("Loading accounts…");
          else progress("Replaying transactions…");
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

form.onsubmit = async (event) => {
  event.preventDefault();
  await ready;
  if (fields.disabled) return;
  const test = validate();
  if (!test) return;
  const version = routeVersion;
  fields.disabled = true;
  message($("#err-test"));
  try {
    const build = builds[mode];
    let demo;
    if (mode === "pool" && savedPool && test.pool === poolSample.pool) demo = poolSample;
    if (mode === "manual" && build === memoSample && program.value === memoSample.program && slots.value === memoSample.slots)
      demo = memoSample;
    let result;
    if (hosted) {
      const body = new FormData();
      body.set("mode", mode);
      if (demo) body.set("sample", "1");
      else if (mode === "pool") body.set("pool", test.pool);
      else {
        body.set("program", test.program);
        body.set("slots", test.slots);
      }
      if (build) body.set("build", build === demo ? "sample" : build);
      progress(demo ? "Running example…" : "Starting test…");
      result = await run("/api/run", body);
      try {
        localStorage.setItem("fly-report-" + result.id, JSON.stringify(result));
        result.saved = true;
      } catch {
        result.saved = false;
      }
    } else {
      result = await runLocal(test, build, demo);
    }
    if (version !== routeVersion) return;
    history.pushState({ mode }, "", "#reports/" + result.id);
    renderReport(result);
  } catch (error) {
    showRunError(error);
  } finally {
    fields.disabled = false;
    progress("Run test");
    $('[aria-invalid="true"]:enabled', form)?.focus();
  }
};

async function runLocal(test, build, demo) {
  if (build === memoSample || build === poolSample) {
    if (demo !== build) throw new Error("Remove the example build before testing your own program.");
    test.candidate = `${demo.dir}/${demo.name}`;
  } else if (build) {
    progress("Uploading build…");
    const response = await request("/api/upload?name=" + encodeURIComponent(build.name), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: build,
    });
    const { path } = await response.json();
    if (!path) throw new Error("The upload did not return a build. Please try again.");
    test.candidate = path;
  }
  progress(demo ? "Running example…" : "Starting test…");
  return demo
    ? await run("/api/replay", { fixtures: [`${demo.dir}/fixtures`], candidate: test.candidate })
    : await run("/api/test", test);
}

function showRunError(error) {
  const reason = error.message;
  if (/not an ELF/i.test(reason))
    fieldError(choose, $("#build-error"), "This file isn't a compiled Solana program. Choose a valid .so file.");
  else if (/not a valid pool address/i.test(reason))
    fieldError(pool, $("#pool-error"), "Enter a valid Solana pool address.");
  else if (mode === "pool" && /CoinGecko returned no|CoinGecko HTTP (400|404)|pool .*not found on chain/i.test(reason))
    fieldError(pool, $("#pool-error"), "No liquidity events found. Try another PumpSwap or Meteora DAMM v2 pool.");
  else if (mode === "pool" && /CoinGecko HTTP (401|403)|COINGECKO_API_KEY/i.test(reason))
    message($("#err-test"), "Check the Fly server’s CoinGecko key and access to liquidity events, or switch to Manual.");
  else if (mode === "pool" && /CoinGecko HTTP 429/i.test(reason))
    message($("#err-test"), "CoinGecko’s request limit was reached. Try again in a minute or switch to Manual.");
  else if (mode === "pool" && /CoinGecko HTTP/i.test(reason))
    message($("#err-test"), "CoinGecko could not load liquidity events. Try again later or switch to Manual.");
  else if (/not a valid program id/i.test(reason))
    fieldError(program, $("#program-error"), "Enter a valid Solana program address.");
  else
    message(
      $("#err-test"),
      reason === "Failed to fetch" ? "Fly lost the connection. Please try again." : reason,
    );
}
function diffBlock(lines) {
  if (!lines?.length) return "";
  // keep changed lines with 2 lines of context
  const keep = new Set();
  lines.forEach((l, i) => {
    if (l.op !== " ") for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++) keep.add(j);
  });
  let last = -1,
    html = "";
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (last >= 0 && i > last + 1) html += `<div class="c">  …</div>`;
    const l = lines[i];
    html += `<div class="${l.op === "+" ? "a" : l.op === "-" ? "d" : "c"}">${esc(l.op + " " + l.line)}</div>`;
    last = i;
  }
  return `<div class="diff">${html}</div>`;
}

const usdText = (n) =>
  n > 0 && n < 0.01 ? "<$0.01" : "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
const usd = (n) => esc(usdText(n));
const amount = (side) =>
  `${esc(Number(side.amount).toLocaleString("en-US", { maximumFractionDigits: Number(side.amount) < 1 ? 8 : 4 }))} ${esc(side.symbol ?? short(side.token, 4))}`;
const marketCredit = '<a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Powered by CoinGecko API</a>';
function marketBlock(m) {
  return `<div class="market"><span class="pill ${m.kind === "remove" ? "p-warn" : "p-info"}">${m.kind === "remove" ? "withdrawal" : "deposit"}</span>
    <span class="usd">${usd(m.volumeUsd)}</span><span>${amount(m.base)} + ${amount(m.quote)}</span>
    <span class="meta-line">${esc(m.timestamp)} · by <span class="mono">${esc(m.from ? short(m.from) : "?")}</span>${m.poolName ? ` · ${esc(m.poolName)}` : ""}${m.dex ? ` · ${esc(m.dex)}` : ""} · ${marketCredit}</span></div>`;
}

function detail(r) {
  const c = r.candidate,
    b = r.baseline,
    f = r.fidelity,
    d = r.diff;
  const issues = [];
  if (!f.statusMatch)
    issues.push(`Status differs: chain <b>${esc(r.onchain.err ?? "ok")}</b>, replay <b>${esc(b.err ?? "ok")}</b>`);
  if (f.cuDelta == null) issues.push("Mainnet compute units were unavailable.");
  else if (f.cuDelta) issues.push(`Compute units ${signed(f.cuDelta)} vs chain`);
  if (f.tokenMismatches?.length) issues.push(`${num(f.tokenMismatches.length)} SPL token balance(s) differ from mainnet`);
  if (!f.logsMatch) issues.push("Logs differ from chain");
  if (f.balanceMismatches.length) issues.push(`${num(f.balanceMismatches.length)} lamport change(s) differ from chain`);
  if (f.staleAccounts?.length)
    issues.push(`${num(f.staleAccounts.length)} snapshot account(s) don't match the chain's pre-tx balance (stale state)`);
  if (f.balancesChecked === false)
    issues.push("Balance changes not checked: the replay failed, and LiteSVM returns no post-state for failed transactions");
  let h = r.markets?.length
    ? `<h4>Market event${r.markets.length > 1 ? "s" : ""}</h4>${r.markets.map(marketBlock).join("")}`
    : "";
  h += `<h4>Run</h4><div class="table-wrap"><table><tr><th></th><th>On-chain</th><th>Baseline replay</th><th>Candidate replay</th></tr>
    <tr><td>Status</td><td>${esc(r.onchain.err ?? "ok")}</td><td>${esc(b.err ?? "ok")}</td><td>${c ? esc(c.err ?? "ok") : "—"}</td></tr>
    <tr><td>Compute units</td><td class="mono">${r.onchain.computeUnits == null ? "?" : num(r.onchain.computeUnits)}</td><td class="mono">${num(b.computeUnits)}</td><td class="mono">${c ? num(c.computeUnits) : "—"}</td></tr>
    <tr><td>Program sha256</td><td></td><td class="mono">${esc(String(b.programSha).slice(0, 16))}</td><td class="mono">${c ? esc(String(c.programSha).slice(0, 16)) : "—"}</td></tr></table></div>`;
  h += `<h4>Replay fidelity ${pill(f.verdict)}</h4>`;
  h += issues.length
    ? `<ul class="issues">${issues.map((i) => `<li>${i}</li>`).join("")}</ul>`
    : `<div class="note">Baseline replay reproduces mainnet: same status, compute units, logs, starting balances and balance changes.</div>`;
  for (const t of f.tokenMismatches ?? [])
    h += `<p class="note">${esc(t.address)} · on-chain ${esc(t.onchain)} · replay ${esc(t.replay ?? "missing or changed")}</p>`;
  if (!f.logsMatch) h += `<h4>Logs: chain (−) vs baseline replay (+)</h4>${diffBlock(f.logDiff)}`;
  if (d) {
    h += `<h4>${r.conclusive === false ? "Diagnostic comparison only" : "Candidate"} ${r.conclusive === false ? `<span class="pill">${esc(d.verdict)}</span>` : pill(d.verdict)} <span class="status">CU ${signed(d.cuDelta)} (${pct(d.cuPct)}%)</span></h4>`;
    if (d.accountChanges.length) {
      h += `<div class="table-wrap"><table><tr><th>Account</th><th>Lamports (base → cand)</th><th>Owner (base → cand)</th><th>Data</th></tr>${d.accountChanges.map((a) => `<tr><td class="mono">${esc(a.address)}</td><td class="mono">${a.lamports ? `${esc(a.lamports.baseline)} → ${esc(a.lamports.candidate)}` : "same"}</td><td class="mono">${a.owner ? `${esc(a.owner.baseline)} → ${esc(a.owner.candidate)}` : "same"}</td><td>${a.data ? `${num(a.data.bytesDiffering)} bytes differ, first at offset ${num(a.data.firstOffset)}` : "same"}</td></tr>`).join("")}</table></div>`;
    }
    if (d.returnDataChanged)
      h += `<div class="note">Return data changed: <span class="mono">${esc(b.returnData?.data ?? "none")}</span> → <span class="mono">${esc(c.returnData?.data ?? "none")}</span></div>`;
    if (d.logsChanged) h += `<h4>Logs: baseline (−) vs candidate (+)</h4>${diffBlock(d.logDiff)}`;
    else if (d.verdict !== "NOT_REACHED") h += `<div class="note">Logs identical (compute-unit numbers ignored).</div>`;
  }
  if (r.notes?.length) h += `<h4>Notes</h4>${r.notes.map((n) => `<div class="note">${esc(n)}</div>`).join("")}`;
  h += `<div class="note">Fixture <span class="mono">${esc(r.fixturePath)}</span> · <a href="https://solscan.io/tx/${encodeURIComponent(r.signature)}" target="_blank" rel="noopener noreferrer">view on Solscan</a></div>`;
  return h;
}

// Lead with one outcome. Keep detailed comparisons and exports available on demand.
const outcomes = {
  BREAKING: ["Breaking change", "bad"],
  REVIEW: ["Review changes", "warn"],
  INCONCLUSIVE: ["Inconclusive", "warn"],
  BASELINE: ["Program checked", ""],
  IDENTICAL: ["Builds match", ""],
};
const descriptions = {
  BREAKING: "New failure",
  BEHAVIOR_CHANGED: "Behavior changed",
  FIXED: "Fixed",
  CU_CHANGED: "Compute changed",
  LOGS_CHANGED: "Logs changed",
  IDENTICAL: "Identical",
  INCONCLUSIVE: "Inconclusive",
  NOT_RUN: "Unable to run",
  NOT_REACHED: "Program not reached",
  EXACT: "Exact match",
  STATUS_MATCH: "Status matched",
  DIVERGED: "Diverged",
};
function showPage(report, subtitle) {
  form.hidden = report;
  output.hidden = !report;
  $("#title").textContent = report ? "Test results" : initialTitle;
  $("#subtitle").textContent = report ? subtitle : initialSubtitle;
  document.title = $("#title").textContent + " · Fly";
  window.scrollTo(0, 0);
  $("#title").focus({ preventScroll: true });
}
function backToTest() {
  history.pushState({ mode }, "", "#test");
  route();
}
function download(result, format) {
  const link = document.createElement("a");
  const json = format === "json";
  link.download = result.id + "." + format;
  link.href = URL.createObjectURL(
    new Blob([json ? JSON.stringify(result.data, null, 2) : result.markdown], {
      type: json ? "application/json" : "text/markdown",
    }),
  );
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
function liquidityHeading(market, compared) {
  const events = market.events === 1 ? "event" : "events";
  return `<div class="liquidity">
    <h3>Liquidity events</h3><span>${marketCredit}</span>
    <p>${compared
      ? `<strong>${num(market.eventsTested)} of ${num(market.events)}</strong> ${events} compared · <strong>${usd(market.usdTested)}</strong> in historical value`
      : `<strong>${num(market.events)}</strong> ${events} selected · <strong>${usd(market.usdTotal)}</strong> in historical value`}</p>
  </div>`;
}
function transactionLabel(row) {
  const slot = `Slot ${esc(row.slot)}`;
  const events = row.markets;
  if (!events?.length) return `<span class="slot">${slot}</span><span class="mono">${esc(short(row.signature))}</span>`;
  const kind = events.length > 1 ? `${num(events.length)} events` : events[0].kind === "remove" ? "Withdrawal" : "Deposit";
  const total = events.reduce((sum, event) => sum + event.volumeUsd, 0);
  return `<span class="slot">${kind} · ${usd(total)}</span><span class="mono">${slot}</span>`;
}
function renderReport(result) {
  const { data } = result;
  const { summary: s, results, skipped, scenario } = data;
  const [title, tone] = outcomes[s.outcome] ?? ["Unknown", ""];
  const count = s.transactions;
  const fixture = results[0]?.fixturePath?.replaceAll("\\", "/");
  const savedMarket = fixture?.includes(`${poolSample.dir}/fixtures/`) && results[0]?.markets?.[0];
  const isExample = savedMarket || fixture?.includes(`${memoSample.dir}/fixtures/`);
  const source =
    data.slots.length === 1
      ? " from slot " + data.slots[0]
      : data.slots.length
        ? " across " + num(data.slots.length) + " slots"
        : "";
  const replayed = `${num(count)} transaction${count === 1 ? "" : "s"} replayed`;
  const subtitle = scenario
    ? `${scenario.poolName || short(scenario.pool)} · ${replayed}`
    : savedMarket
      ? `Saved example · ${savedMarket.poolName} · ${replayed}`
      : `${isExample ? "Example · " : ""}${replayed}${source}.`;
  const latest = /latest/i.test(data.stateSource);
  const noMatches =
    !count && skipped.length && skipped.every((k) => /no testable transaction|failed on-chain/.test(k.reason));
  let explanation = data.explanation;
  if (scenario && count > 0 && s.fidelity.DIVERGED === count && latest) {
    explanation = data.candidateLabel
      ? "The deployed program could not reproduce the mainnet results. Fly excluded these transactions from the upgrade comparison."
      : "The deployed program could not reproduce the mainnet results with the available account data.";
  } else if (!scenario && noMatches) explanation = "No successful calls to this program were found. Try a different slot.";
  else if (s.outcome === "BASELINE" && data.baselineLabel === "current on-chain build")
    explanation = "Fly checked the deployed program against mainnet. Add a .so file to compare a new build.";
  else if (s.market?.eventsBreaking === 1 && s.breaking === 1) {
    const event = s.market.largestBreaking;
    const kind = event.kind === "add" ? "deposit" : "withdrawal";
    explanation = `The new build rejected a ${kind} worth ${usdText(event.volumeUsd)} that succeeded on mainnet.`;
    const excluded = s.market.eventsUntested;
    if (excluded) explanation += ` Fly excluded ${num(excluded)} unverified ${excluded === 1 ? "event" : "events"} from the comparison.`;
    else if (s.fidelity.EXACT === count && count > 1) explanation += ` All ${num(count)} baseline replays matched mainnet exactly.`;
  } else if (!s.market && s.outcome === "BREAKING" && !s.inconclusive && !s.missed) {
    explanation = `${num(s.breaking)} transaction${s.breaking === 1 ? "" : "s"} succeeded with the original build but failed with the new one.`;
  }
  const stateHint =
    scenario && s.fidelity.DIVERGED
      ? "Fly used current account data. Retry with a historical account archive to check the original pool state."
      : "Fly used current account data. Values may have changed since the test slots.";
  const rows = results.map((row, i) => {
    const verdict = row.comparison || row.fidelity.verdict;
    return `<details class="transaction" data-index="${i}">
      <summary>${transactionLabel(row)}
        <span class="pill ${PILL[verdict] || ""}">${esc(descriptions[verdict] || verdict)}</span></summary>
    </details>`;
  });
  output.innerHTML = `
    <div class="report-actions">
      <button class="link" data-back>${icon("back")} Back to test</button>
      <button class="link" data-save="md">${icon("download")} Download report</button>
    </div>
    <div class="verdict">
      <h2 class="${tone}">${title}</h2>
      <p>${esc(explanation)}</p>
      ${latest && !isExample ? `<p class="hint">${stateHint}</p>` : ""}
      ${hosted ? `<p class="hint">${result.saved === false ? "Browser storage unavailable. Download the report before leaving." : "Saved in this browser only. Download the report to share it."}</p>` : ""}
    </div>
    ${s.market ? liquidityHeading(s.market, !!data.candidateLabel) : rows.length ? "<h3>Transactions</h3>" : ""}
    ${rows.join("")}
    ${
      skipped.length
        ? `<details ${!count ? "open" : ""}><summary><span>Skipped (${num(skipped.length)})</span></summary>
      <ul class="skipped">${skipped.map((k) => `<li>${esc(k.slot)} ${esc(short(k.signature ?? ""))} · ${esc(k.reason)}</li>`).join("")}</ul></details>`
        : ""
    }
    <details class="metadata">
      <summary><span>Test details</span></summary>
      <dl>
        ${
          scenario
            ? `<dt>Pool</dt><dd class="mono">${esc(scenario.pool)}</dd>
        <dt>Exchange</dt><dd>${esc(scenario.dex || "Unknown")}</dd>
        <dt>CoinGecko</dt><dd>${num(scenario.eventsSelected)} of ${num(scenario.eventsFetched)} events selected by ${scenario.rank === "volume" ? "USD value" : "recency"}</dd>`
            : savedMarket
              ? `<dt>Pool</dt><dd class="mono">${esc(savedMarket.pool)}</dd>
        <dt>Exchange</dt><dd>${esc(savedMarket.dex)}</dd>
        <dt>CoinGecko</dt><dd>Saved liquidity events</dd>`
              : ""
        }
        <dt>Program ID</dt><dd class="mono">${esc(data.program)}</dd>
        <dt>Slots</dt><dd>${esc(data.slots.join(", ") || "—")}</dd>
        <dt>Baseline</dt><dd>${esc(data.baselineLabel)}</dd>
        <dt>New build</dt><dd>${esc(data.candidateLabel || "None")}</dd>
        <dt>Accounts</dt><dd>${esc(data.stateSource)}</dd>
        ${s.computeUnits ? `<dt>Compute units</dt><dd>${num(s.computeUnits.baseline)} → ${num(s.computeUnits.candidate)} (${signed(s.computeUnits.delta)})</dd>` : ""}
        ${s.market && data.candidateLabel ? `<dt>Value compared</dt><dd>${usd(s.market.usdTested)} across ${num(s.market.eventsTested)} of ${num(s.market.events)} events</dd>` : ""}
        ${s.market?.eventsBreaking ? `<dt>New failures</dt><dd>${usd(s.market.usdBreaking)} across ${num(s.market.eventsBreaking)} ${s.market.eventsBreaking === 1 ? "event" : "events"}</dd>` : ""}
        <dt>Run date</dt><dd>${esc(new Date(data.startedAt).toLocaleString())}</dd>
        <dt>Raw data</dt><dd><button class="link" data-save="json">Download JSON</button></dd>
      </dl>
    </details>`;
  $("[data-back]", output).onclick = backToTest;
  $$("[data-save]", output).forEach((button) => (button.onclick = () => download(result, button.dataset.save)));
  $$(".transaction", output).forEach((el) => {
    el.ontoggle = () => {
      if (el.open && !$(".detail", el)) {
        el.insertAdjacentHTML("beforeend", `<div class="detail">${detail(results[Number(el.dataset.index)])}</div>`);
      }
    };
  });
  showPage(true, subtitle);
}

// Existing report URLs remain usable and reloading a result never runs another test.
async function route() {
  const version = ++routeVersion;
  const id = /^#reports\/([\w.-]+)$/.exec(location.hash)?.[1];
  if (!id) {
    output.replaceChildren();
    if (form.hidden) showPage(false);
    return;
  }
  output.textContent = "Loading report…";
  showPage(true, "");
  try {
    await ready;
    const result = hosted
      ? JSON.parse(localStorage.getItem("fly-report-" + id))
      : await (await request("/api/reports/" + encodeURIComponent(id))).json();
    if (!result) throw new Error("This report is only available in the browser where you ran the test.");
    if (version === routeVersion) renderReport(result);
  } catch (error) {
    if (version !== routeVersion) return;
    output.innerHTML = `<button class="link" data-back>${icon("back")} Back to test</button><p class="error" role="alert">Could not open this report. ${esc(error.message)}</p>`;
    $("[data-back]", output).onclick = backToTest;
  }
}
const ready = loadMode();
window.addEventListener("hashchange", route);
route();
