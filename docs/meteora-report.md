# Fly upgrade report

[Powered by CoinGecko API](https://www.coingecko.com/en/api) · USD figures reflect historical event values. Totals use unrounded amounts.

| | |
|---|---|
| Program | `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG` |
| Slots | 481555430, 481605903, 481656267 |
| Baseline | build recorded in each fixture |
| Candidate | minimum-deposit.so \(sha256 d54207aca1bc…\) |
| State | fixtures \(latest state\), offline |
| Generated | 2026-12-15T18:38:16.177Z |

## Summary

**BREAKING** — Candidate breaks 1 event worth $31.56.

- **3** transactions replayed
- Replay fidelity (baseline vs chain): EXACT 3
- Raw candidate verdicts: **CU_CHANGED** 2, **BREAKING** 1
- Compute units: 265,793 → 246,808 (-18,985, -7.14%)
- Fly compared **3 of 3** selected events worth **$184.06**
- The new build rejected **1** event worth **$31.56**

| Market event | Slot | Transaction | On-chain | Fidelity | Verdict | CU baseline | CU candidate | Δ |
|---|---|---|---|---|---|---|---|---|
| deposit $38.35 | 481555430 | [`23spuRW5…pFXX`](https://solscan.io/tx/23spuRW593HzeHhQx1j4586atQ6LTVGyL6iHB5qx8mUcJZEJpc94zU7kciZmRF6R26wefjreng62XH5RvrCcpFXX) | ok | EXACT | CU_CHANGED | 86,093 | 81,649 | -4,444 |
| deposit $114.14 | 481605903 | [`3P3znsQE…DyWU`](https://solscan.io/tx/3P3znsQEex5ctFAXgUjAX4Rmauo5evkjxfLJ7aBB1DWPH11swjh3Hv8Qk7WVtq8wGBmggKT7nLjYhm4MV2p1DyWU) | ok | EXACT | CU_CHANGED | 95,104 | 90,664 | -4,440 |
| deposit $31.56 | 481656267 | [`ddS8u4Kx…C1vx`](https://solscan.io/tx/ddS8u4KxuAmKax37DA7YXSrCQfTSXPer5bHVYzMCaGL59yzCqjZGZx8jrgTt1X6SgdLJW9j6xto3L4A1UZ6C1vx) | ok | EXACT | BREAKING | 84,596 | 74,495 | -10,101 |

## Transactions

### Slot 481555430 · `23spuRW593…pFXX`

**Market event:** deposit $38.35: 176,556.012 PSTR \+ 0.00041177 WBTC · 2026-12-14T21:16:34Z · by `7LxnKY8QNE1aRRNoyPZt5xzChJt5rRDFEAUc8nw2UaDs` · PSTR / WBTC

Fixture: `examples/meteora/fixtures/cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG/481555430-23spuRW593Hz.json`

| | On-chain | Baseline replay | Candidate replay |
|---|---|---|---|
| Status | ok | ok | ok |
| Compute units | 86,093 | 86,093 | 81,649 |
| Log lines | 62 | 62 | 62 |
| Program sha256 | | `ca7a32627e284798` | `d54207aca1bcde73` |

**Fidelity: EXACT.**

**Candidate: CU_CHANGED.** CU -4,444 (-5.16%).

> Account state is the chain's LATEST state, not the state before this slot. Divergence from on-chain results is expected for busy accounts.
> Latest state: lamports of 2 account\(s\) set to the chain's recorded pre-transaction balance. Other state may still be stale.
> Restored 4 SPL token balance\(s\) from transaction metadata. Pool data and other account fields remain approximate.
> Recorded Meteora example. Restored the pool square-root price from the preceding swap at slot 481555379 \(2Agfd16au53RijiVyUnd8pwMNwJ89PMJpRDtc3PHig7JxCrxgss1fo2CNRcGe1PpFcp9hCFRQKNtVauvLvJD5znJ\). Other pool fields use the saved latest state.

### Slot 481605903 · `3P3znsQEex…DyWU`

**Market event:** deposit $114.14: 628,315.2998 PSTR \+ 0.00124286 WBTC · 2026-12-15T00:19:11Z · by `A7FHS2ZKJhp1Vq6bs42aaqdbXeECMFXcUKfZvQE6gzwk` · PSTR / WBTC

Fixture: `examples/meteora/fixtures/cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG/481605903-3P3znsQEex5c.json`

| | On-chain | Baseline replay | Candidate replay |
|---|---|---|---|
| Status | ok | ok | ok |
| Compute units | 95,104 | 95,104 | 90,664 |
| Log lines | 62 | 62 | 62 |
| Program sha256 | | `ca7a32627e284798` | `d54207aca1bcde73` |

**Fidelity: EXACT.**

**Candidate: CU_CHANGED.** CU -4,440 (-4.67%).

> Account state is the chain's LATEST state, not the state before this slot. Divergence from on-chain results is expected for busy accounts.
> Latest state: lamports of 2 account\(s\) set to the chain's recorded pre-transaction balance, 3 account\(s\) that did not exist yet removed. Other state may still be stale.
> Restored 4 SPL token balance\(s\) from transaction metadata. Pool data and other account fields remain approximate.
> Recorded Meteora example. Restored the pool square-root price from the preceding swap at slot 481605827 \(3y548mgqVuABx3MsooQR1sA6hgWQ5d4i88G247qjmQMBSZeLR4byfQyB3mvprQXZ6pZ1kXy47deUw7TZbirzfeZt\). Other pool fields use the saved latest state.

### Slot 481656267 · `ddS8u4KxuA…C1vx`

**Market event:** deposit $31.56: 109,668.8157 PSTR \+ 0.00034558 WBTC · 2026-12-15T03:21:14Z · by `4UEEuktqYeW5ZVy2XAaychUDoepGviGJphygHkub3tBd` · PSTR / WBTC

Fixture: `examples/meteora/fixtures/cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG/481656267-ddS8u4KxuAmK.json`

| | On-chain | Baseline replay | Candidate replay |
|---|---|---|---|
| Status | ok | ok | Instruction 3: Custom\(6018 / 0x1782\) |
| Compute units | 84,596 | 84,596 | 74,495 |
| Log lines | 62 | 62 | 53 |
| Program sha256 | | `ca7a32627e284798` | `d54207aca1bcde73` |

**Fidelity: EXACT.**

**Candidate: BREAKING.** CU -10,101 (-11.94%).

<details open><summary>Logs: baseline (−) vs candidate (+)</summary>

```diff
 Program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG invoke [1]
 Program log: Instruction: AddLiquidity
-Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]
-Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA consumed N of M compute units
-Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success
-Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]
-Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA consumed N of M compute units
-Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success
-Program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG invoke [2]
+Program log: Deposit below minimum of 40000 raw token B units
+Program log: AnchorError thrown in programs/cp-amm/src/instructions/ix_add_liquidity.rs:118. Error Code: InvalidInput. Error Number: 6018. Error Message: Invalid input.
 Program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG consumed N of M compute units
-Program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG success
-Program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG consumed N of M compute units
-Program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG success
-Program ComputeBudget111111111111111111111111111111 invoke [1]
-Program ComputeBudget111111111111111111111111111111 success
+Program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG failed: custom program error: 0x1782
```
</details>

> Account state is the chain's LATEST state, not the state before this slot. Divergence from on-chain results is expected for busy accounts.
> Latest state: lamports of 2 account\(s\) set to the chain's recorded pre-transaction balance, 3 account\(s\) that did not exist yet removed. Other state may still be stale.
> Restored 4 SPL token balance\(s\) from transaction metadata. Pool data and other account fields remain approximate.
> Recorded Meteora example. Restored the pool square-root price from the preceding swap at slot 481656139 \(zcAXDqHThbX8ML8JwJW86htCPJ2js1YnT9KDpd1r2xGixrBhoZDbhW5gqJsoNP8e2MVu9fMu5npGRNwohhgEBPr\). Other pool fields use the saved latest state.

## How to read this

- **Fidelity** checks the baseline replay against what actually happened on chain. `EXACT` means: same status and error, same compute units, identical logs, every snapshotted account's lamports equal the chain's pre-transaction balance, and (for successful replays) every lamport change matches. New captures also compare recorded SPL token amounts when available. Other account data cannot be checked. `DIVERGED` means the status, error or recorded token amounts disagree with mainnet. Its candidate verdict is diagnostic only.
- **Verdict** compares the candidate against the baseline on identical inputs: `IDENTICAL` → `CU_CHANGED` → `LOGS_CHANGED` → `BEHAVIOR_CHANGED` (different account state, return data or error) → `BREAKING` (baseline succeeded, candidate failed). `NOT_REACHED` means the transaction failed before it called the program, so nothing was compared.
- Latest state is approximate. Archive snapshots use the start of the slot. Earlier transactions in that slot are not applied. Inconclusive rows are excluded from confirmed regressions, compute totals and compared market value.
