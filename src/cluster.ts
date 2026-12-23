/** Solana clusters Fly can test against, and how to recognise each one's RPC. */
export type Cluster = "mainnet" | "devnet";
export const CLUSTERS: readonly Cluster[] = ["mainnet", "devnet"];
export const PUBLIC_RPC: Record<Cluster, string> = {
  mainnet: "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
};
export const GENESIS: Record<string, Cluster | "testnet"> = {
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d": "mainnet",
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: "devnet",
  "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY": "testnet",
};

export function parseCluster(v: string | undefined, what = "--cluster"): Cluster | undefined {
  if (v === undefined || v === "") return undefined;
  const c = v === "mainnet-beta" ? "mainnet" : v;
  if (!CLUSTERS.includes(c as Cluster)) throw new Error(`${what} must be mainnet or devnet (got ${v})`);
  return c as Cluster;
}

/** Env key for a cluster: FLY_RPC_URL on mainnet, FLY_DEVNET_RPC_URL on devnet. */
export const envKey = (cluster: Cluster, name: string) => (cluster === "mainnet" ? `FLY_${name}` : `FLY_${cluster.toUpperCase()}_${name}`);
