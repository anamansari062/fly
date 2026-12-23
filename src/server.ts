/** `fly serve`: local program testing and reports. Binds to 127.0.0.1 only. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isAddress } from "@solana/kit";
import { type Logger, type RunOutput, findFixtures, isSolanaElf, parseSlots, poolOptions, runPoolTest, runReplay, runTest, settings, stateProvider } from "./runner.js";
import { Rpc } from "./rpc.js";
import { credit, liquidityEvents, resolvePrograms } from "./coingecko.js";
import { dumpProgram } from "./dump.js";
import { runWatch } from "./watch.js";
import { loadFixture, sha256 } from "./fixture.js";
import { stringify, toJson, toMarkdown, summarize, explain, rowStatus } from "./report.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");
const CWD = process.cwd();
const FIXTURES = resolve(CWD, ".fly/fixtures");
const BUILDS = resolve(CWD, ".fly/builds");
const REPORTS = resolve(CWD, "reports");
const MAX_UPLOAD = 20 * 1024 * 1024;

const assets = new Map([
    ["/fly.css", "text/css"], ["/fly.js", "text/javascript"], ["/range.webp", "image/webp"],
    ["/dm-sans.woff2", "font/woff2"], ["/newsreader.woff2", "font/woff2"], ["/fly.svg", "image/svg+xml"],
    ["/dm-sans-LICENSE.txt", "text/plain"], ["/newsreader-LICENSE.txt", "text/plain"],
  ]);

let busy = false;

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
};

function send(res: ServerResponse, status: number, body: unknown, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...SECURITY_HEADERS });
  res.end(type === "application/json" ? stringify(body, 0) : (body as string | Buffer));
}

async function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, `body over ${limit} bytes`);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const raw = (await readBody(req)).toString("utf8");
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

/** Only same-origin requests from the UI itself: blocks other websites from driving the local server. */
function checkOrigin(req: IncomingMessage, pathname: string) {
  const host = req.headers.host ?? "";
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(403, "bad host");
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) throw new HttpError(403, "cross-origin request refused");
  if (req.method === "POST") {
    const ct = (req.headers["content-type"] ?? "").toLowerCase();
    if (pathname === "/api/upload") {
      if (!ct.startsWith("application/octet-stream")) throw new HttpError(415, "send application/octet-stream");
    } else if (!ct.startsWith("application/json")) {
      throw new HttpError(415, "send application/json");
    }
  }
}

const REAL_CWD = realpathSync(CWD);
const inside = (abs: string) => abs === REAL_CWD || abs.startsWith(REAL_CWD + sep);

/** A path the UI passes in must stay inside the project directory, after resolving symlinks. */
function localPath(p: unknown, what: string): string | undefined {
  if (p === undefined || p === null || p === "") return undefined;
  if (typeof p !== "string") throw new HttpError(400, `${what} must be a path`);
  const abs = resolve(CWD, p);
  if (!existsSync(abs)) throw new HttpError(400, `${what}: ${p} not found`);
  const real = realpathSync(abs);
  if (!inside(real)) throw new HttpError(400, `${what} must be inside ${CWD}`);
  return real;
}

/** Writes only into .fly/builds, never through a symlink. */
function safeBuildTarget(name: string): string {
  const clean = name.replace(/[^\w.-]/g, "_").replace(/\.so$/, "").replace(/^\.+/, "").slice(0, 80) || "build";
  let ancestor = BUILDS;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!existsSync(ancestor) || !inside(realpathSync(ancestor))) {
    throw new HttpError(400, ".fly/builds resolves outside the project");
  }
  mkdirSync(BUILDS, { recursive: true });
  const dir = realpathSync(BUILDS);
  if (!inside(dir)) throw new HttpError(400, ".fly/builds resolves outside the project");
  const file = join(dir, `${clean}.so`);
  // lstat, not exists: a dangling symlink "doesn't exist" but would still be written through.
  let link = false;
  try {
    link = lstatSync(file).isSymbolicLink();
  } catch {
    /* no file yet */
  }
  if (link) throw new HttpError(400, `${clean}.so is a symlink; refusing to write through it`);
  return file;
}

/** O_NOFOLLOW closes the gap between the lstat check and the write. */
function writeBuild(file: string, bytes: Uint8Array) {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
  try {
    writeSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

function listBuilds() {
  if (!existsSync(BUILDS)) return [];
  return readdirSync(BUILDS)
    .filter((f) => f.endsWith(".so"))
    .map((f) => {
      const p = join(BUILDS, f);
      const st = statSync(p);
      return { name: f, path: relative(CWD, p), bytes: st.size, modified: st.mtime.toISOString() };
    })
    .sort((a, b) => b.modified.localeCompare(a.modified));
}

function listFixtures() {
  if (!existsSync(FIXTURES)) return [];
  return findFixtures([FIXTURES]).flatMap((f) => {
    try {
      const { fx } = loadFixture(f);
      return [{ path: relative(CWD, f), program: fx.program, slot: fx.slot, signature: fx.signature, state: fx.state.kind, createdAt: fx.createdAt }];
    } catch {
      return [];
    }
  });
}

// Recalculate on read so historical reports use the same coverage rules as new runs.
// Leave the original on-disk artifacts untouched.
function savedReport(id: string) {
  const file = localPath(join(REPORTS, id, "report.json"), "report")!;
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.startedAt = new Date(data.startedAt);
  data.skipped ??= [];
  for (const row of data.results) Object.assign(row, rowStatus(row));
  data.summary = summarize(data.results, data);
  data.explanation = explain(data.summary, Boolean(data.candidateLabel));
  return data;
}

function listReports() {
  if (!existsSync(REPORTS)) return [];
  return readdirSync(REPORTS)
    .filter((d) => existsSync(join(REPORTS, d, "report.json")))
    .sort()
    .reverse()
    .slice(0, 50)
    .flatMap((d) => {
      try {
        const j = savedReport(d);
        return [{ id: d, program: j.program, slots: j.slots, candidate: j.candidateLabel, summary: j.summary, startedAt: j.startedAt, scenario: j.scenario }];
      } catch {
        return []; // A partial report must not hide the rest of the history.
      }
    });
}

/** Streams NDJSON: {type:"log"} lines while running, then one {type:"done"} or {type:"error"}. */
async function stream(res: ServerResponse, job: (log: Logger, signal: AbortSignal) => Promise<RunOutput>) {
  if (busy) throw new HttpError(409, "a run is already in progress");
  busy = true;
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort(new Error("Client disconnected"));
  };
  res.on("close", onClose);
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", ...SECURITY_HEADERS });
  const write = (o: unknown) => {
    if (!res.destroyed && !res.writableEnded) res.write(stringify(o, 0) + "\n");
  };
  try {
    const out = await job((level, msg) => write({ type: "log", level, msg }), ac.signal);
    write({
      type: "done",
      report: { id: basename(out.report.dir), md: relative(CWD, out.report.md), json: relative(CWD, out.report.json) },
      data: toJson(out.ctx, out.results),
      markdown: toMarkdown(out.ctx, out.results),
    });
  } catch (e) {
    write({ type: "error", message: (e as Error).message });
  } finally {
    res.off("close", onClose);
    busy = false;
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  checkOrigin(req, url.pathname);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    return send(res, 200, readFileSync(join(WEB, "index.html")), "text/html; charset=utf-8");
  }

  if (req.method === "GET" && assets.has(url.pathname)) {
    return send(res, 200, readFileSync(join(WEB, url.pathname.slice(1))), assets.get(url.pathname));
  }
  if (req.method === "GET" && url.pathname === "/api/config") {
    const s = settings();
    const devnet = settings({ cluster: "devnet" });
    const mainnet = settings({ cluster: "mainnet" });
    return send(res, 200, {
      cwd: CWD,
      cluster: s.cluster,
      rpc: new Rpc(s.rpcUrl).displayUrl,
      archive: s.archiveUrl ? new Rpc(s.archiveUrl).displayUrl : null,
      coingecko: Boolean(s.coingeckoKey),
      grpc: Boolean(s.grpcUrl),
      clusters: { mainnet: { grpc: Boolean(mainnet.grpcUrl) }, devnet: { grpc: Boolean(devnet.grpcUrl) } },
      busy,
    });
  }
  if (req.method === "GET" && url.pathname === "/api/latest-slot") {
    return send(res, 200, { slot: await new Rpc(settings().rpcUrl).call<number>("getSlot", [{ commitment: "finalized" }]) });
  }
  if (req.method === "GET" && url.pathname === "/api/builds") return send(res, 200, listBuilds());
  if (req.method === "GET" && url.pathname === "/api/fixtures") return send(res, 200, listFixtures());
  if (req.method === "GET" && url.pathname === "/api/reports") return send(res, 200, listReports());

  const reportMatch = url.pathname.match(/^\/api\/reports\/(\w[\w.-]*)$/);
  if (req.method === "GET" && reportMatch) {
    const dir = join(REPORTS, reportMatch[1]);
    if (!existsSync(join(dir, "report.json"))) throw new HttpError(404, "no such report");
    const data = savedReport(reportMatch[1]);
    return send(res, 200, {
      id: reportMatch[1],
      data,
      markdown: toMarkdown(data, data.results),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/upload") {
    const rawName = (url.searchParams.get("name") ?? "upload.so").replace(/[^\w.-]/g, "_").replace(/\.so$/, "").replace(/^\.+/, "").slice(0, 71) || "upload";
    const body = await readBody(req, MAX_UPLOAD);
    if (!isSolanaElf(body)) throw new HttpError(400, "not a valid 64-bit sBPF ELF (.so) file");
    const file = safeBuildTarget(`${rawName}-${sha256(body).slice(0, 8)}`);
    writeBuild(file, body);
    return send(res, 200, { path: relative(CWD, file), bytes: body.length });
  }

  if (req.method === "POST" && url.pathname === "/api/test") {
    const b = await readJson(req);
    // Omitted (undefined, null or "") means "use the default". Anything else must be valid: no silent substitution.
    const given = (v: unknown) => v !== undefined && v !== null && v !== "";
    const pick = <T extends string>(v: unknown, allowed: readonly T[], dflt: T, name: string): T => {
      if (!given(v)) return dflt;
      if (!allowed.includes(v as T)) throw new HttpError(400, `${name} must be one of ${allowed.join(", ")}`);
      return v as T;
    };
    const optNum = (v: unknown) => (given(v) ? Number(v) : undefined);
    const posInt = (v: unknown, dflt: number, name: string, max?: number) => {
      if (!given(v)) return dflt;
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n < 1 || (max !== undefined && n > max)) {
        throw new HttpError(400, max !== undefined ? `${name} must be an integer from 1 to ${max}` : `${name} must be a positive integer`);
      }
      return n;
    };
    const common = () => ({
      candidate: localPath(b.candidate, "candidate"),
      baseline: localPath(b.baseline, "baseline"),
      state: pick(b.state, ["auto", "archive", "latest"] as const, "auto", "state"),
      rpc: typeof b.rpc === "string" && b.rpc ? b.rpc : undefined,
      cluster: given(b.cluster) ? pick(b.cluster, ["mainnet", "devnet"] as const, "mainnet", "cluster") : undefined,
    });
    if (b.mode !== undefined && !["pool", "manual", "live"].includes(b.mode)) throw new HttpError(400, "mode must be pool, manual or live");
    if (b.mode === "live") {
      const program = String(b.program ?? "").trim();
      const account = typeof b.account === "string" && b.account.trim() ? b.account.trim() : undefined;
      if (!isAddress(program)) throw new HttpError(400, "Not a valid program id");
      if (account && !isAddress(account)) throw new HttpError(400, "Not a valid account");
      const duration = posInt(b.duration, 120, "duration", 600);
      const maxTx = posInt(b.maxTx, 10, "maxTx", 50);
      const { candidate, baseline } = common();
      return stream(res, (log, signal) =>
        runWatch({ program, accounts: account ? [account] : undefined, candidate, baseline, maxTx, duration, rpc: common().rpc, cluster: common().cluster, signal }, log),
      );
    }
    if (b.mode === "pool") {
      // Same rules as the CLI: CoinGecko picks the slots and transactions.
      if (given(b.slots) || (Array.isArray(b.tx) ? b.tx.length : given(b.tx))) {
        throw new HttpError(400, "pool mode picks slots and transactions from CoinGecko; drop slots/tx, or use manual mode");
      }
      const opts = {
        pool: String(b.pool ?? "").trim(),
        kind: pick(b.kind, ["remove", "add", "any"] as const, "remove", "kind"),
        minUsd: optNum(b.minUsd),
        limit: optNum(b.limit),
        scan: optNum(b.scan),
        rank: pick(b.rank, ["volume", "recent"] as const, "volume", "rank"),
        program: typeof b.program === "string" && b.program.trim() ? b.program.trim() : undefined,
      };
      try {
        poolOptions(opts);
      } catch (e) {
        throw new HttpError(400, (e as Error).message.replace(/--([a-z-]+)/g, "$1"));
      }
      const shared = common();
      return stream(res, (log, signal) => runPoolTest({ ...opts, ...shared, signal }, log));
    }
    return stream(res, (log, signal) =>
      runTest(
        {
          program: String(b.program ?? "").trim(),
          slots: parseSlots(String(b.slots ?? "")),
          signatures: Array.isArray(b.tx) ? b.tx.filter(Boolean) : String(b.tx ?? "").split(/[\s,]+/).filter(Boolean),
          maxTx: posInt(b.maxTx, 3, "maxTx", 50),
          includeFailed: Boolean(b.includeFailed),
          ...common(),
          signal,
        },
        log,
      ),
    );
  }

  if (req.method === "POST" && url.pathname === "/api/replay") {
    const b = await readJson(req);
    // Omitted = the default folder. An explicit empty list is a mistake, not "everything".
    if (b.fixtures !== undefined && (!Array.isArray(b.fixtures) || b.fixtures.length === 0)) throw new HttpError(400, "select at least one fixture");
    const fixtures: string[] = (b.fixtures ?? [".fly/fixtures"]).map((f: unknown) => localPath(f, "fixture")!);
    const program = b.program ? String(b.program).trim() : undefined;
    return stream(res, (log) =>
      runReplay({ fixtures, program, candidate: localPath(b.candidate, "candidate"), baseline: localPath(b.baseline, "baseline") }, log),
    );
  }

  if (req.method === "POST" && url.pathname === "/api/events") {
    const b = await readJson(req);
    const pool = String(b.pool ?? "").trim();
    if (!isAddress(pool)) throw new HttpError(400, `Not a valid pool address: ${pool}`);
    const s = settings();
    if (!s.coingeckoKey) throw new HttpError(400, "COINGECKO_API_KEY is not set (put it in ~/.config/fly/env and restart fly serve)");
    const events = await liquidityEvents({
      apiKey: s.coingeckoKey,
      pool,
      kind: b.kind === "add" || b.kind === "remove" ? b.kind : undefined,
      minUsd: Number(b.minUsd) > 0 ? Number(b.minUsd) : undefined,
      limit: Math.min(Math.max(1, Math.trunc(Number(b.limit)) || 10), 500),
    });
    const programs = b.resolveProgram ? await resolvePrograms(new Rpc(s.rpcUrl), events) : events.map(() => []);
    return send(res, 200, { attribution: credit, events: events.map((e, i) => ({ ...e, programs: programs[i] })) });
  }

  if (req.method === "POST" && url.pathname === "/api/dump") {
    const b = await readJson(req);
    const programId = String(b.program ?? "").trim();
    if (!isAddress(programId)) throw new HttpError(400, `Not a valid program id: ${programId}`);
    let slot = 0;
    if (b.slot !== undefined && b.slot !== null && b.slot !== "" && b.slot !== 0 && b.slot !== "0") {
      slot = Number(b.slot);
      if (!Number.isSafeInteger(slot) || slot < 1) throw new HttpError(400, "slot must be a positive integer");
    }
    const state = stateProvider(slot ? "archive" : "latest", settings(), () => {});
    const elf = await dumpProgram(state, programId, slot);
    const name = String(b.name || `${programId.slice(0, 8)}${slot ? `-${slot}` : ""}`);
    const file = safeBuildTarget(name);
    writeBuild(file, elf);
    return send(res, 200, { path: relative(CWD, file), bytes: elf.length, sha256: sha256(elf) });
  }

  throw new HttpError(404, "not found");
}

export function serve(port: number) {
  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (!res.headersSent) send(res, status, { error: (e as Error).message });
      else res.end();
    });
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Fly UI on http://127.0.0.1:${port}  (project: ${CWD})`);
    console.log("Ctrl+C to stop.");
  });
}
