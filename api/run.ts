/** Public, single-request version of the test form. The local filesystem API stays local. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { isAddress } from "@solana/kit";
import { parseSlots, runPoolTest, runReplay, runTest, type Logger, type RunOutput } from "../src/runner.js";
import { stringify, toJson, toMarkdown } from "../src/report.js";

const fail = (status: number, error: string) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

export async function POST(request: Request) {
  // Browser form posts must come from Fly. Vercel's firewall limits POST across instances.
  if (request.headers.get("origin") !== new URL(request.url).origin || request.headers.get("x-fly-test") !== "1")
    return fail(403, "Submit tests from the Fly website.");
  if (!request.headers.get("content-type")?.startsWith("multipart/form-data;"))
    return fail(415, "Expected form data.");
  const cl = request.headers.get("content-length");
  if (cl !== null && Number(cl) > 5 * 1024 * 1024) return fail(413, "Request too large.");
  const form = await request.formData().catch(() => null);
  if (!form) return fail(400, "Invalid form.");
  const mode = form.get("mode");
  const build = form.get("build");
  const sample = form.get("sample") === "1";
  if (mode !== "pool" && mode !== "manual") return fail(400, "Choose a test mode.");
  const pool = String(form.get("pool") ?? "");
  const program = String(form.get("program") ?? "");
  let slots: number[] = [];
  if (!sample && mode === "pool") {
    if (pool.length > 44 || !isAddress(pool)) return fail(400, "Not a valid pool address.");
    if (!process.env.COINGECKO_API_KEY) return fail(503, "Live CoinGecko tests are unavailable.");
  } else if (!sample) {
    if (program.length > 44 || !isAddress(program)) return fail(400, "Not a valid program ID.");
    const range = String(form.get("slots") ?? "");
    if (range.length > 100) return fail(400, "Choose up to three slots per test.");
    try {
      slots = parseSlots(range);
    } catch {
      return fail(400, "Choose valid slot numbers.");
    }
    if (slots.length > 3) return fail(400, "Choose up to three slots per test.");
  }

  const example = mode === "pool" ? "examples/meteora" : "examples/memo";
  let candidate: string | undefined;
  let bytes: Buffer | undefined;
  if (build === "sample" && sample) {
    candidate = join(example, mode === "pool" ? "minimum-deposit.so" : "memo-candidate.so");
  } else if (build instanceof File) {
    if (build.size > 4 * 1024 * 1024) return fail(413, "Choose a file of 4 MB or less.");
    bytes = Buffer.from(await build.arrayBuffer());
    if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1 ||
        ![247, 263].includes(bytes.readUInt16LE(18))) return fail(400, "Not an ELF for Solana.");
  } else if (build !== null) return fail(400, "Invalid build.");

  const ac = new AbortController();
  const abort = () => ac.abort();
  if (request.signal.aborted) ac.abort();
  else request.signal.addEventListener("abort", abort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const write = (value: unknown) => {
        if (controller.desiredSize !== null) controller.enqueue(encoder.encode(stringify(value, 0) + "\n"));
      };
      const log: Logger = (level, msg) => {
        if (level === "step") write({ type: "log", level, msg });
      };
      const dir = mkdtempSync(join(tmpdir(), "fly-"));
      const realDir = realpathSync(dir);
      const scrub = (s: string) => {
        let text = s.replaceAll(dir, "<tmp>");
        if (realDir !== dir) text = text.replaceAll(realDir, "<tmp>");
        return text.replaceAll(process.cwd(), ".");
      };
      try {
        if (bytes) {
          candidate = join(dir, "upload.so");
          writeFileSync(candidate, bytes);
        }
        const options = { candidate, fixturesDir: join(dir, "fixtures"), outDir: join(dir, "reports") };
        let out: RunOutput;
        if (sample) out = await runReplay({ ...options, fixtures: [join(example, "fixtures")] }, log);
        else if (mode === "pool") out = await runPoolTest({ ...options, pool, kind: "any", rank: "volume", limit: 5, scan: 50, signal: ac.signal }, log);
        else out = await runTest({ ...options, program, slots, maxTx: 3, signal: ac.signal }, log);

        for (const row of out.results) {
          row.fixturePath = relative(sample ? process.cwd() : dir, row.fixturePath);
          row.notes = row.notes.map(scrub);
        }
        for (const item of out.ctx.skipped) item.reason = scrub(item.reason);
        out.ctx.stateSource = scrub(out.ctx.stateSource);
        write({
          type: "done", report: { id: randomUUID() },
          data: toJson(out.ctx, out.results), markdown: toMarkdown(out.ctx, out.results),
        });
      } catch (error) {
        // Avoid returning raw provider errors, URLs, or server paths.
        const reason = (error as Error).message;
        const message = reason.match(/^CoinGecko HTTP \d+/)?.[0] ??
          (/^CoinGecko returned no|^Pool .* not found on chain/.test(reason)
            ? "CoinGecko returned no liquidity events for this pool."
            : "Fly could not complete this test. Please try again later.");
        write({ type: "error", message });
      } finally {
        request.signal.removeEventListener("abort", abort);
        rmSync(dir, { recursive: true, force: true });
        if (controller.desiredSize !== null) controller.close();
      }
    },
    cancel() {
      ac.abort();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}
