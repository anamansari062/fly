/**
 * CoinGecko on-chain data picks the market scenarios Fly tests: real liquidity adds and withdrawals
 * on a pool, each with the slot and transaction that executed it, plus the USD context that makes a
 * failure meaningful ("the candidate breaks a $38k withdrawal").
 */
import { mapLimit, readLimitedText } from "./rpc.js";

/** Overridable for tests and proxies. */
const api = () => process.env.FLY_COINGECKO_URL || "https://pro-api.coingecko.com/api/v3";
const MAX_CG_BYTES = 10 * 1024 * 1024;
const NETWORK = /^[a-z0-9_-]{1,32}$/i;

async function cg(path: string, apiKey: string, params: Record<string, string | undefined> = {}, signal?: AbortSignal): Promise<any> {
  const url = new URL(`${api()}${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  const timeoutSignal = AbortSignal.timeout(30_000);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(url, { headers: { "x-cg-pro-api-key": apiKey, accept: "application/json" }, signal: combined });
  const text = await readLimitedText(res, MAX_CG_BYTES);
  if (!res.ok) {
    const snippet = cleanText(text, 300) ?? "";
    const hint =
      res.status === 401 || res.status === 403
        ? " (check COINGECKO_API_KEY; liquidity events need the Analyst plan or above)"
        : res.status === 400
          ? " (liquidity events cover only Solana PumpSwap and Meteora DAMM v2 pools)"
          : "";
    throw new Error(`CoinGecko HTTP ${res.status}${hint}: ${snippet}`);
  }
  return JSON.parse(text);
}

export interface LiquidityEvent {
  /** CoinGecko's event id. One transaction can hold several events (say a deposit and a withdrawal). */
  id: string;
  slot: number;
  signature: string;
  kind: "add" | "remove";
  timestamp: string;
  from: string;
  baseToken: string;
  baseAmount: string;
  quoteToken: string;
  quoteAmount: string;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  volumeUsd: number;
}

/** A complete non-negative decimal, as CoinGecko writes token amounts ("131587980.65415"). */
export const AMOUNT = /^\d{1,40}(\.\d{1,40})?([eE][+-]?\d{1,3})?$/;
/** USD values must be finite and non-negative; anything else would poison the totals. */
export const isUsd = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
/** Strip control characters (terminal escapes, newlines) from display text that comes from outside. */
export const cleanText = (v: unknown, max = 120): string | null =>
  typeof v === "string" && v ? v.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max) || null : null;

const usdOrNull = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return isUsd(n) ? n : null;
};
const amount = (v: unknown) => {
  const t = String(v ?? "0");
  return AMOUNT.test(t) && Number.isFinite(Number(t)) ? t : null;
};
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

function validatePoolAndNetwork(pool: string, network: string) {
  if (!ADDRESS.test(pool)) throw new Error(`Invalid pool address: ${pool}`);
  if (!NETWORK.test(network)) throw new Error(`Invalid network: ${network}`);
}

export async function liquidityEvents(opts: {
  apiKey: string;
  pool: string;
  network?: string;
  kind?: "add" | "remove";
  minUsd?: number;
  limit?: number;
  signal?: AbortSignal;
}): Promise<LiquidityEvent[]> {
  const network = opts.network ?? "solana";
  validatePoolAndNetwork(opts.pool, network);
  const out: LiquidityEvent[] = [];
  const limit = opts.limit ?? 10;
  let cursor: string | null = null;
  // A misbehaving API can repeat a cursor or page through empty results forever; stop on either.
  const seenCursors = new Set<string>();
  const maxPages = Math.ceil(limit / 50) + 5;
  let pages = 0;
  do {
    const body = await cg(
      `/onchain/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(opts.pool)}/liquidity_events`,
      opts.apiKey,
      {
        per_page: String(Math.min(50, limit - out.length)),
        kind: opts.kind,
        volume_in_usd_greater_than: opts.minUsd ? String(opts.minUsd) : undefined,
        cursor: cursor ?? undefined,
      },
      opts.signal,
    );
    pages++;
    const rows: any[] = Array.isArray(body?.data) ? body.data : [];
    rows.forEach((d, i) => {
      const a = d?.attributes ?? {};
      const slot = Number(a.block_number);
      const volumeUsd = Number(a.volume_in_usd ?? 0);
      const baseAmount = amount(a.base_token_amount);
      const quoteAmount = amount(a.quote_token_amount);
      if (!Number.isSafeInteger(slot) || slot < 1 || typeof a.tx_hash !== "string" || !SIGNATURE.test(a.tx_hash)) return;
      if (!isUsd(volumeUsd) || baseAmount === null || quoteAmount === null) return; // e.g. "1e309" or "-5"
      const addr = (v: unknown) => (typeof v === "string" && ADDRESS.test(v) ? v : "");
      out.push({
        id: typeof d?.id === "string" && d.id ? d.id.slice(0, 200) : `${a.tx_hash}:${pages}:${i}`,
        slot,
        signature: a.tx_hash,
        kind: a.kind === "add" ? "add" : "remove",
        timestamp: cleanText(a.block_timestamp, 40) ?? "",
        from: addr(a.tx_from_address),
        baseToken: addr(a.base_token_address),
        baseAmount,
        quoteToken: addr(a.quote_token_address),
        quoteAmount,
        basePriceUsd: usdOrNull(a.base_token_price_in_usd),
        quotePriceUsd: usdOrNull(a.quote_token_price_in_usd),
        volumeUsd,
      });
    });
    const next = body?.meta?.next_cursor;
    cursor = typeof next === "string" && next && !seenCursors.has(next) ? next : null;
    if (cursor) seenCursors.add(cursor);
  } while (cursor && out.length < limit && pages < maxPages);
  return out.slice(0, limit);
}

export interface PoolInfo {
  address: string;
  network: string;
  name: string | null;
  dex: string | null;
  baseSymbol: string | null;
  quoteSymbol: string | null;
}

/** Pool name, DEX and token symbols for readable reports. Best effort: fields stay null if unavailable. */
export async function poolInfo(apiKey: string, pool: string, network = "solana", signal?: AbortSignal): Promise<PoolInfo> {
  validatePoolAndNetwork(pool, network);
  const info: PoolInfo = { address: pool, network, name: null, dex: null, baseSymbol: null, quoteSymbol: null };
  try {
    const body = await cg(
      `/onchain/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(pool)}`,
      apiKey,
      { include: "base_token,quote_token,dex" },
      signal,
    );
    const a = body?.data?.attributes ?? {};
    const rel = body?.data?.relationships ?? {};
    const inc: any[] = Array.isArray(body?.included) ? body.included : [];
    const find = (id?: string) => inc.find((x) => x?.id === id)?.attributes;
    const str = (v: unknown) => cleanText(v, 80);
    info.name = str(a.name);
    info.baseSymbol = str(find(rel.base_token?.data?.id)?.symbol);
    info.quoteSymbol = str(find(rel.quote_token?.data?.id)?.symbol);
    info.dex = str(find(rel.dex?.data?.id)?.name) ?? str(rel.dex?.data?.id);
  } catch {
    /* names are cosmetic */
  }
  return info;
}

/** A liquidity event plus its pool, as stored in fixtures and shown in reports. */
export interface MarketEvent {
  source: "coingecko";
  /** CoinGecko event id. */
  id: string;
  pool: string;
  poolName: string | null;
  dex: string | null;
  kind: "add" | "remove";
  volumeUsd: number;
  timestamp: string;
  from: string;
  base: { token: string; symbol: string | null; amount: string; priceUsd: number | null };
  quote: { token: string; symbol: string | null; amount: string; priceUsd: number | null };
}

export function toMarketEvent(e: LiquidityEvent, pool: PoolInfo): MarketEvent {
  return {
    source: "coingecko",
    id: e.id,
    pool: pool.address,
    poolName: pool.name,
    dex: pool.dex,
    kind: e.kind,
    volumeUsd: e.volumeUsd,
    timestamp: e.timestamp,
    from: e.from,
    base: { token: e.baseToken, symbol: pool.baseSymbol, amount: e.baseAmount, priceUsd: e.basePriceUsd },
    quote: { token: e.quoteToken, symbol: pool.quoteSymbol, amount: e.quoteAmount, priceUsd: e.quotePriceUsd },
  };
}

export type Rank = "volume" | "recent";

/** Biggest first by default: large withdrawals are the scenarios an upgrade must not break. */
export function selectEvents(events: LiquidityEvent[], opts: { limit: number; rank: Rank }): LiquidityEvent[] {
  // Dedupe by event id, not signature: one transaction can carry several distinct events.
  const seen = new Set<string>();
  const unique = events.filter((e) => !seen.has(e.id) && seen.add(e.id));
  const sorted = [...unique].sort((a, b) => (opts.rank === "volume" ? b.volumeUsd - a.volumeUsd : b.slot - a.slot));
  return sorted.slice(0, opts.limit);
}

export const credit = { label: "Powered by CoinGecko API", url: "https://www.coingecko.com/en/api" };
export const usd = (n: number) =>
  n > 0 && n < 0.01 ? "<$0.01" : `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** "withdrawal $38,593: 131,587,980.654 PEPE + 187.2589 SOL" */
export function describeEvent(m: MarketEvent): string {
  const amt = (x: MarketEvent["base"]) => {
    const n = Number(x.amount);
    return `${n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 8 : 4 })} ${x.symbol ?? (x.token ? `${x.token.slice(0, 6)}…` : "?")}`;
  };
  return `${m.kind === "remove" ? "withdrawal" : "deposit"} ${usd(m.volumeUsd)}: ${amt(m.base)} + ${amt(m.quote)}`;
}

const NOT_DEX = new Set([
  "ComputeBudget111111111111111111111111111111",
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
]);

/** Top-level programs of each event's transaction (suggestions for --program), resolved per event. */
export async function resolvePrograms(rpc: { call: (m: string, p: unknown[]) => Promise<any> }, events: LiquidityEvent[]): Promise<string[][]> {
  return mapLimit(events, 4, async (e) => {
    try {
      return (await programsInTx((m, p) => rpc.call(m, p), e.signature)).filter((p) => !NOT_DEX.has(p));
    } catch {
      return [];
    }
  });
}

/** Which programs did this transaction call at the top level? */
export async function programsInTx(rpcCall: (m: string, p: unknown[]) => Promise<any>, signature: string): Promise<string[]> {
  const tx = await rpcCall("getTransaction", [signature, { maxSupportedTransactionVersion: 1, encoding: "json", commitment: "finalized" }]);
  const logs: string[] = tx?.meta?.logMessages ?? [];
  const top = logs.map((l) => l.match(/^Program (\w+) invoke \[1\]$/)?.[1]).filter(Boolean) as string[];
  return [...new Set(top.filter((p) => !NOT_DEX.has(p)))];
}
