/** Account-state providers: historical (archive) or latest. */
import * as zlib from "node:zlib";
import { Rpc, RpcError, mapLimit } from "./rpc.js";

export interface RawAccount {
  lamports: bigint;
  owner: string;
  executable: boolean;
  data: Uint8Array;
  rentEpoch: bigint;
}

export type StateKind = "archive" | "latest" | "stream";

export interface StateProvider {
  /**
   * "archive" = state as of the end of slot-1; "latest" = whatever the chain holds now;
   * "stream" = the state just before the transaction, rebuilt from a live Yellowstone gRPC stream.
   */
  kind: StateKind;
  /** Human description of where the snapshot comes from for a given target slot. */
  describe(slot: number): string;
  getAccounts(addresses: string[], slot: number, signal?: AbortSignal): Promise<Map<string, RawAccount | null>>;
  /** Extra fixture notes about where this transaction's state came from. */
  notes?(signature: string): string[];
}

export function toRaw(value: any): RawAccount | null {
  if (!value) return null;
  if (!Array.isArray(value.data) || value.data.length !== 2 || typeof value.data[0] !== "string" || typeof value.data[1] !== "string") {
    throw new Error("Invalid RPC account data");
  }
  const [b64, encoding] = value.data as [string, string];
  const bytes = Buffer.from(b64, "base64");
  if (encoding !== "base64" && encoding !== "base64+zstd") throw new Error("Unknown RPC account encoding");
  const data = encoding === "base64+zstd" ? zlib.zstdDecompressSync(bytes, { maxOutputLength: 10 * 1024 * 1024 }) : bytes;
  if (value.space != null && data.length !== Number(value.space)) throw new Error("Incomplete RPC account data");
  return {
    lamports: BigInt(value.lamports),
    owner: value.owner,
    executable: Boolean(value.executable),
    data,
    rentEpoch: BigInt(value.rentEpoch ?? 0),
  };
}

/**
 * Alchemy Solana Account Archive (or any RPC implementing the same extension):
 * getAccountInfo(pubkey, { slot: S }) returns the latest write with slot <= S.
 * We ask for S = target - 1, i.e. the state immediately before the target block.
 */
export class ArchiveState implements StateProvider {
  kind = "archive" as const;
  private cache = new Map<string, Promise<RawAccount | null>>();
  constructor(private rpc: Rpc) {}

  describe(slot: number) {
    return `archive state as of end of slot ${slot - 1} (${this.rpc.displayUrl})`;
  }

  async getAccounts(addresses: string[], slot: number, signal?: AbortSignal) {
    const out = new Map<string, RawAccount | null>();
    const unique = [...new Set(addresses)];
    const toFetch: { addr: string; key: string; resolve: (v: RawAccount | null) => void; reject: (e: unknown) => void; done: boolean }[] = [];
    const pending: { addr: string; promise: Promise<RawAccount | null> }[] = [];

    for (const addr of unique) {
      const key = `${slot - 1}:${addr}`;
      const existing = this.cache.get(key);
      if (existing) {
        pending.push({ addr, promise: existing });
      } else {
        let resolve!: (v: RawAccount | null) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<RawAccount | null>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        promise.catch(() => {});
        this.cache.set(key, promise);
        toFetch.push({ addr, key, resolve, reject, done: false });
        pending.push({ addr, promise });
      }
    }

    if (toFetch.length) {
      try {
        await mapLimit(toFetch, 8, async (item) => {
          try {
            const res = await this.rpc.call("getAccountInfo", [item.addr, { encoding: "base64", slot: slot - 1 }], 5, 60_000, { signal });
            if (!res || !("value" in res)) throw new Error("Missing historical account result");
            if (res.context?.slot >= slot) throw new Error("Archive returned a newer slot. Check that the provider supports historical account reads.");
            const raw = toRaw(res.value);
            item.done = true;
            item.resolve(raw);
          } catch (e) {
            const err =
              e instanceof RpcError && e.code === -32020
                ? new Error(`Slot ${slot - 1} is outside the archive's coverage (Alchemy archive starts July 2025). Pick a newer slot or use --state latest.`)
                : e;
            if (!item.done) {
              item.done = true;
              this.cache.delete(item.key);
              item.reject(err);
            }
            throw err;
          }
        });
      } catch (e) {
        for (const item of toFetch) {
          if (!item.done) {
            item.done = true;
            this.cache.delete(item.key);
            item.reject(e);
          }
        }
        throw e;
      }
    }

    for (const { addr, promise } of pending) {
      out.set(addr, await promise);
    }
    return out;
  }
}

/** Current chain state. Fast and free, but only accurate for accounts untouched since the slot. */
export class LatestState implements StateProvider {
  // Older Node 22 releases and some RPCs only support plain base64.
  private compressed = typeof zlib.zstdDecompressSync === "function";
  private cache = new Map<string, Promise<RawAccount | null>>();

  private async read(chunk: string[], signal?: AbortSignal): Promise<any[]> {
    const request = (encoding: string) =>
      this.rpc.call("getMultipleAccounts", [chunk, { encoding, commitment: "confirmed" }], 3, encoding === "base64" ? 180_000 : 60_000, { signal });
    if (this.compressed) {
      try {
        return (await request("base64+zstd")).value;
      } catch (e) {
        if (!(e instanceof RpcError && e.code === -32602) && !/unsupported.*encoding|zstd/i.test((e as Error).message)) throw e;
        this.compressed = false;
      }
    }
    return (await request("base64")).value;
  }

  kind = "latest" as const;
  constructor(private rpc: Rpc) {}

  describe(_slot: number) {
    return `LATEST state (not historical) from ${this.rpc.displayUrl}`;
  }

  async getAccounts(addresses: string[], _slot: number, signal?: AbortSignal) {
    const out = new Map<string, RawAccount | null>();
    const unique = [...new Set(addresses)];
    const toFetch: { addr: string; resolve: (v: RawAccount | null) => void; reject: (e: unknown) => void; done: boolean }[] = [];
    const pending: { addr: string; promise: Promise<RawAccount | null> }[] = [];

    for (const addr of unique) {
      const existing = this.cache.get(addr);
      if (existing) {
        pending.push({ addr, promise: existing });
      } else {
        let resolve!: (v: RawAccount | null) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<RawAccount | null>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        promise.catch(() => {});
        this.cache.set(addr, promise);
        toFetch.push({ addr, resolve, reject, done: false });
        pending.push({ addr, promise });
      }
    }

    if (toFetch.length) {
      const chunks: (typeof toFetch)[] = [];
      for (let i = 0; i < toFetch.length; i += 100) chunks.push(toFetch.slice(i, i + 100));
      try {
        await mapLimit(chunks, 4, async (chunk) => {
          try {
            const values = await this.read(chunk.map((c) => c.addr), signal);
            if (!Array.isArray(values) || values.length !== chunk.length) throw new Error("Incomplete RPC account response");
            const parsed = values.map((v) => toRaw(v));
            chunk.forEach((item, i) => {
              item.done = true;
              item.resolve(parsed[i]);
            });
          } catch (e) {
            for (const item of chunk) {
              if (!item.done) {
                item.done = true;
                this.cache.delete(item.addr);
                item.reject(e);
              }
            }
            throw e;
          }
        });
      } catch (e) {
        for (const item of toFetch) {
          if (!item.done) {
            item.done = true;
            this.cache.delete(item.addr);
            item.reject(e);
          }
        }
        throw e;
      }
    }

    for (const { addr, promise } of pending) {
      out.set(addr, await promise);
    }
    return out;
  }
}

/** A fixed snapshot assembled elsewhere (the live stream). Asking for an account it lacks is an error, never a silent fetch. */
export class SnapshotState implements StateProvider {
  kind = "stream" as const;
  constructor(
    private accounts: Map<string, RawAccount | null>,
    private source: string,
    private extraNotes: string[] = [],
  ) {}

  describe(_slot: number) {
    return this.source;
  }

  notes() {
    return this.extraNotes;
  }

  async getAccounts(addresses: string[]) {
    const out = new Map<string, RawAccount | null>();
    for (const a of new Set(addresses)) {
      if (!this.accounts.has(a)) throw new Error(`live snapshot is missing account ${a}`);
      out.set(a, this.accounts.get(a)!);
    }
    return out;
  }
}
