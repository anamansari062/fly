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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  async call<T = any>(method: string, params: unknown[], attempts = 5, timeoutMs = 60_000): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(500 * 2 ** (i - 1));
      let res: Response;
      let text: string;
      try {
        // The deadline covers the response body too: a stalled peer can't hold a run forever.
        const signal = AbortSignal.timeout(timeoutMs);
        res = await fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
          signal,
        });
        text = await res.text();
      } catch (e) {
        const timedOut = (e as Error).name === "TimeoutError";
        lastErr = new Error(`${method}: ${timedOut ? `no response within ${timeoutMs / 1000}s` : (e as Error).message} (${this.displayUrl})`);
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
