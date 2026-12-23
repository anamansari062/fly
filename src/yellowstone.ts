/** Yellowstone (Dragon's Mouth) gRPC adapter: turns stream updates into LiveEvents for the live engine. */
import { getBase58Decoder } from "@solana/kit";
import type { LiveEvent, SlotStatusName } from "./live.js";
import type { RawAccount } from "./state.js";
import { parseJsonLossless } from "./rpc.js";

export interface LiveSource {
  /** Where events come from, for reports (no secrets). */
  describe: string;
  /**
   * Begin streaming. `onReset` means the connection dropped and came back: updates may have been lost.
   * `onFatal` means the stream is gone for good.
   */
  start(handlers: { onEvent(e: LiveEvent): void; onReset(reason: string): void; onFatal(e: Error): void }): Promise<void>;
  /** Replace the account subscription; resolves once the server is applying it. */
  track(accounts: string[]): Promise<void>;
  close(): void;
}

export interface YellowstoneOptions {
  url: string;
  token?: string | null;
  program: string;
  /** Only transactions that also include all of these accounts. */
  accountRequired?: string[];
  includeFailed?: boolean;
}

const b58 = getBase58Decoder();
const FILTER = "fly";
const PING_EVERY_MS = 15_000;
const BARRIER_TIMEOUT_MS = 15_000;
const MAX_RECONNECTS = 5;

/** The client ships a native module; load it only when a stream is actually requested. */
async function loadClient(): Promise<any> {
  try {
    const m: any = await import("@triton-one/yellowstone-grpc");
    return m.txEncode ? m : m.default;
  } catch (e) {
    throw new Error(
      `could not load the Yellowstone gRPC client (${(e as Error).message}). It ships prebuilt for macOS and x64 Linux; reinstall dependencies on a supported platform.`,
    );
  }
}

/** Show the endpoint without credentials or query strings. */
export function displayEndpoint(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname.replace(/[^/]{20,}/g, "***")}`;
  } catch {
    return "gRPC endpoint";
  }
}

const statusName = (lib: any, s: number): SlotStatusName =>
  s === lib.SlotStatus.SLOT_PROCESSED
    ? "processed"
    : s === lib.SlotStatus.SLOT_CONFIRMED
      ? "confirmed"
      : s === lib.SlotStatus.SLOT_FINALIZED
        ? "finalized"
        : s === lib.SlotStatus.SLOT_DEAD
          ? "dead"
          : "other";

const optSlot = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

/** Convert one SubscribeUpdate. Exported for tests. */
export function toEvent(lib: any, u: any): LiveEvent | { type: "pong"; id: number } | null {
  if (u.account?.account) {
    if (u.account.isStartup) return null;
    const a = u.account.account;
    const lamports = BigInt(a.lamports);
    const account: RawAccount | null =
      lamports === 0n
        ? null // a closed account
        : { lamports, owner: b58.decode(a.owner), executable: Boolean(a.executable), data: a.data, rentEpoch: BigInt(a.rentEpoch ?? 0) };
    return {
      type: "account",
      slot: Number(u.account.slot),
      pubkey: b58.decode(a.pubkey),
      account,
      writeVersion: BigInt(a.writeVersion),
      txnSignature: a.txnSignature?.length ? b58.decode(a.txnSignature) : null,
    };
  }
  if (u.transaction?.transaction) {
    const info = u.transaction.transaction;
    const slot = Number(u.transaction.slot);
    const index = Number(info.index);
    try {
      const bytes = lib.SubscribeUpdateTransactionInfo.encode(info).finish();
      const entry = parseJsonLossless(lib.txEncode.encode_raw(bytes, 1 /* base64 */, 0, false));
      return { type: "tx", slot, index, entry };
    } catch (e) {
      return { type: "txError", slot, index, signature: b58.decode(info.signature), reason: `could not decode the streamed transaction: ${(e as Error).message}` };
    }
  }
  if (u.slot) {
    return { type: "slot", slot: Number(u.slot.slot), parent: optSlot(u.slot.parent), status: statusName(lib, u.slot.status) };
  }
  if (u.blockMeta) {
    const ts = u.blockMeta.blockTime?.timestamp;
    return { type: "blockMeta", slot: Number(u.blockMeta.slot), parent: optSlot(u.blockMeta.parentSlot), blockTime: ts === undefined ? null : Number(ts) };
  }
  if (u.pong) return { type: "pong", id: u.pong.id };
  return null;
}

export async function yellowstoneSource(o: YellowstoneOptions): Promise<LiveSource> {
  const lib = await loadClient();
  const Client = lib.default ?? lib.Client;
  const describe = `Yellowstone gRPC ${displayEndpoint(o.url)}`;

  let accounts: string[] = [];
  let pingId = 0;
  let client: any = null;
  let stream: any = null;
  let closed = false;
  let pingTimer: NodeJS.Timeout | null = null;
  let handlers!: Parameters<LiveSource["start"]>[0];
  const waiters = new Map<number, () => void>();

  const request = (ping?: number) => ({
    accounts: accounts.length ? { [FILTER]: { account: accounts, owner: [], filters: [] } } : {},
    slots: { [FILTER]: { filterByCommitment: false } },
    transactions: {
      [FILTER]: {
        vote: false,
        ...(o.includeFailed ? {} : { failed: false }),
        accountInclude: [o.program],
        accountExclude: [],
        accountRequired: o.accountRequired ?? [],
      },
    },
    transactionsStatus: {},
    blocks: {},
    blocksMeta: { [FILTER]: {} },
    entry: {},
    blockFooter: {},
    commitment: lib.CommitmentLevel.PROCESSED,
    accountsDataSlice: [],
    ...(ping !== undefined ? { ping: { id: ping } } : {}),
  });

  const write = (s: any, req: unknown) =>
    new Promise<void>((resolve, reject) => {
      if (!s) return reject(new Error("stream is not open"));
      s.write(req, (err: Error | null | undefined) => (err ? reject(err) : resolve()));
    });

  /** Resolves when `s` answers a ping, i.e. the server is serving its filters. */
  const barrier = async (s: any) => {
    const id = ++pingId;
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error("gRPC server did not answer a ping on the new subscription"));
      }, BARRIER_TIMEOUT_MS);
      waiters.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await write(s, request(id));
    await done;
  };

  /** A subscription with the current filters. Some providers ignore filter changes on an open stream, so changes always open a new one. */
  const open = async () => {
    const s = await client.subscribe(request());
    s.on("data", (u: any) => {
      const e = toEvent(lib, u);
      if (!e) return;
      if (e.type === "pong") {
        waiters.get(e.id)?.();
        waiters.delete(e.id);
        return;
      }
      handlers.onEvent(e);
    });
    const dropped = (err?: Error) => {
      if (stream !== s || closed) return; // a retired subscription
      stream = null;
      void reconnect(err?.message ?? "stream ended");
    };
    s.on("error", dropped);
    s.on("end", () => dropped());
    s.on("close", () => dropped());
    return s;
  };

  const connect = async () => {
    client = new Client(o.url, o.token || undefined, { grpcMaxDecodingMessageSize: 64 * 1024 * 1024 });
    await client.connect();
    stream = await open();
  };

  const reconnect = async (reason: string) => {
    for (let attempt = 1; attempt <= MAX_RECONNECTS && !closed; attempt++) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
      try {
        await connect();
        handlers.onReset(reason);
        return;
      } catch (e) {
        reason = (e as Error).message;
      }
    }
    if (!closed) handlers.onFatal(new Error(`gRPC stream lost: ${reason}`));
  };

  // Replacing a subscription: the new one goes live before the old one closes, so no update falls in
  // between. The overlap delivers some updates twice; the engine ignores repeats.
  let switching: Promise<void> = Promise.resolve();
  const resubscribe = () =>
    (switching = switching.then(async () => {
      if (closed) return;
      const next = await open();
      try {
        await barrier(next);
      } catch (e) {
        next.destroy();
        throw e;
      }
      const old = stream;
      stream = next;
      try {
        old?.destroy();
      } catch {
        /* already closed */
      }
    }));

  return {
    describe,
    async start(h) {
      handlers = h;
      try {
        await connect();
      } catch (e) {
        throw new Error(`could not open the gRPC stream at ${displayEndpoint(o.url)}: ${(e as Error).message}`);
      }
      // Providers close idle streams.
      pingTimer = setInterval(() => {
        if (stream) write(stream, request(++pingId)).catch(() => {});
      }, PING_EVERY_MS);
      pingTimer.unref();
    },
    async track(next) {
      accounts = next;
      await resubscribe();
    },
    close() {
      closed = true;
      if (pingTimer) clearInterval(pingTimer);
      for (const w of waiters.values()) w();
      waiters.clear();
      try {
        stream?.destroy();
      } catch {
        /* already closed */
      }
      stream = null;
    },
  };
}
