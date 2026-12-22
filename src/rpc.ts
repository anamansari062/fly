/** Minimal JSON-RPC client with retries and lossless big-integer parsing. */

export class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
    public method: string,
  ) {
    super(`${method}: ${message} (code ${code})`);
  }
}

/** JSON.parse that keeps integers above 2^53 (lamports, rentEpoch) exact as bigint. */
export function parseJsonLossless(text: string): any {
  return JSON.parse(text, (_key, value, ctx?: { source?: string }) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) && ctx?.source && /^-?\d+$/.test(ctx.source)) {
      return BigInt(ctx.source);
    }
    return value;
  });
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("Aborted"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Read a Response body as UTF-8 text up to maxBytes, aborting the stream if exceeded. */
export async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} byte limit`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export class Rpc {
  private id = 0;
  constructor(
    public readonly url: string,
    public readonly label = "rpc",
  ) {}

  /** URL safe to print: drops query strings and path segments that look like API keys. */
  get displayUrl(): string {
    try {
      const u = new URL(this.url);
      if (process.env.VERCEL) return this.label;
      const path = u.pathname
        .split("/")
        .map((seg) => (seg.length >= 20 ? "***" : seg))
        .join("/");
      return `${u.protocol}//${u.host}${path}${u.search ? "?***" : ""}`;
    } catch {
      return "<rpc>";
    }
  }

  /** Retries network errors, timeouts, 429/5xx and "node behind" RPC errors. Anything else fails at once. */
  async call<T = any>(
    method: string,
    params: unknown[],
    attempts = 5,
    timeoutMs = 60_000,
    opts?: { signal?: AbortSignal; maxBytes?: number },
  ): Promise<T> {
    const maxBytes = opts?.maxBytes ?? (method === "getBlock" ? 50 * 1024 * 1024 : 15 * 1024 * 1024);
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error(`${method}: aborted`);
      if (i > 0) await sleep(500 * 2 ** (i - 1), opts?.signal);
      let res: Response;
      let text: string;
      try {
        // The deadline covers the response body too: a stalled peer can't hold a run forever.
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
        res = await fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
          signal,
        });
        text = await readLimitedText(res, maxBytes);
      } catch (e) {
        if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error(`${method}: aborted`);
        const rawMsg = ((e as Error)?.message ?? String(e)).replaceAll(this.url, this.displayUrl);
        if (rawMsg.includes("byte limit")) throw new Error(`${method}: ${rawMsg} (${this.displayUrl})`);
        const timedOut = (e as Error)?.name === "TimeoutError";
        lastErr = new Error(`${method}: ${timedOut ? `no response within ${timeoutMs / 1000}s` : rawMsg} (${this.displayUrl})`);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`${method}: HTTP ${res.status} from ${this.displayUrl}`);
        continue;
      }
      if (!res.ok) {
        const detail = process.env.VERCEL ? "" : `: ${text.slice(0, 200)}`;
        throw new Error(`${method}: HTTP ${res.status} from ${this.displayUrl}${detail}`);
      }
      let body: any;
      try {
        body = parseJsonLossless(text);
      } catch {
        throw new Error(`${method}: invalid JSON from ${this.displayUrl}`);
      }
      if (body.error) {
        const err = new RpcError(body.error.code, process.env.VERCEL ? "RPC request failed" : body.error.message, method);
        // Node is behind / slot not yet available: retry. Everything else is final.
        if ([-32004, -32005, -32014].includes(body.error.code)) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      return body.result as T;
    }
    throw lastErr;
  }
}

/** Run async jobs with bounded concurrency, preserving input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
