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

export interface StateProvider {
  /** "archive" = state as of the end of slot-1; "latest" = whatever the chain holds now. */
  kind: "archive" | "latest";
  /** Human description of where the snapshot comes from for a given target slot. */
  describe(slot: number): string;
  getAccounts(addresses: string[], slot: number): Promise<Map<string, RawAccount | null>>;
}

function toRaw(value: any): RawAccount | null {
  if (!value) return null;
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
  constructor(private rpc: Rpc) {}

  describe(slot: number) {
    return `archive state as of end of slot ${slot - 1} (${this.rpc.displayUrl})`;
  }

  async getAccounts(addresses: string[], slot: number) {
    const out = new Map<string, RawAccount | null>();
    await mapLimit(addresses, 8, async (addr) => {
      try {
        const res = await this.rpc.call("getAccountInfo", [addr, { encoding: "base64", slot: slot - 1 }]);
        if (!res || !("value" in res)) throw new Error("Missing historical account result");
        if (res.context?.slot >= slot) throw new Error("Archive returned a newer slot. Check that the provider supports historical account reads.");
        out.set(addr, toRaw(res.value));
      } catch (e) {
        if (e instanceof RpcError && e.code === -32020) {
          throw new Error(
            `Slot ${slot - 1} is outside the archive's coverage (Alchemy archive starts July 2025). Pick a newer slot or use --state latest.`,
          );
        }
        throw e;
      }
    });
    return out;
  }
}

/** Current chain state. Fast and free, but only accurate for accounts untouched since the slot. */
export class LatestState implements StateProvider {
  // Older Node 22 releases and some RPCs only support plain base64.
  private compressed = typeof zlib.zstdDecompressSync === "function";

  private async read(chunk: string[]): Promise<any[]> {
    const request = (encoding: string) => this.rpc.call("getMultipleAccounts", [chunk, { encoding, commitment: "confirmed" }],
      3, encoding === "base64" ? 180_000 : 60_000);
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

  async getAccounts(addresses: string[], _slot: number) {
    const out = new Map<string, RawAccount | null>();
    const chunks: string[][] = [];
    for (let i = 0; i < addresses.length; i += 100) chunks.push(addresses.slice(i, i + 100));
    await mapLimit(chunks, 4, async (chunk) => {
      const values = await this.read(chunk);
      if (!Array.isArray(values) || values.length !== chunk.length) throw new Error("Incomplete RPC account response");
      chunk.forEach((addr, i) => out.set(addr, toRaw(values[i])));
    });
    return out;
  }
}
