# Fly

Fly tests Solana program upgrades by replaying real mainnet transactions. Run `npm run fly -- serve` and open [Fly](http://127.0.0.1:4477/).

**Super mode with CoinGecko** opens by default when a CoinGecko key is configured. Select **Use example** and **Run test** to replay [three saved Meteora deposits](examples/meteora/README.md). A demo build raises the deposit minimum and rejects one deposit worth about $32. Remove the demo build to check the original program alone, or replace it with your own Meteora build.

For a live test, paste a PumpSwap or Meteora DAMM v2 pool address, add the pool program’s new `.so` file and select **Run test**. Fly scans up to 100 recent deposits and withdrawals, selects up to 10 of the largest by USD value and finds the program and slots automatically. Editing the example address switches back to live data and removes the demo build.

**Manual** lets you enter a program ID and slots. To try Fly offline, select **Manual**, then **Use example** and **Run test**. This replays four saved transactions with a deliberately modified SPL Memo build.

The build is optional in either mode. Without one, Fly checks how closely the deployed program reproduces mainnet. Upload a build for an upgrade comparison.

Each replay also runs a **fidelity check**. Fly compares the old-build replay against what actually happened on mainnet, so you can see whether the simulation inputs are trustworthy.

```
$ fly replay examples/memo/fixtures --candidate examples/memo/memo-candidate.so

  slot       tx             on-chain  replay fidelity  verdict     CU base → cand   Δ CU
  480197759  2LhuFhzx…YauB  ok        EXACT            BREAKING    35,390 → 1,095   -34,295 (-96.9%)
  480197759  5pjTssuN…WLe2  ok        EXACT            CU_CHANGED  8,740 → 1,561    -7,179 (-82.1%)
  ...
  480197759 2LhuFhzxg6…YauB
    candidate error: Instruction 1: InvalidInstructionData
      - Program log: Memo (len 95): "usertx-46pAKMeTpfTh3PaJ…"
      + Program log: Memo too long: 95 > 64
      - Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success
      + Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr failed: invalid instruction data
```

## Hosted version

On Vercel, the browser sends each test and optional build to a single Node function. The function runs the same simulation as the CLI, then removes the temporary build, fixtures and report. Download reports to share them. Bookmarks work in the browser that saved the result, while its site data remains available.

The hosted form accepts builds up to 4 MiB and up to three manually selected slots per test. The production firewall allows six test submissions per IP every five minutes, including examples. The local CLI and server retain their own limits.

To deploy your own instance, import the repository into Vercel. The static output directory is `web`. Configure production secrets from the table below and add an IP rate limit for POST requests in the project firewall before enabling public access. The firewall rule is separate from `vercel.json`. Live pool tests use CoinGecko. Without an archive, live tests use current account state and are approximate.

## Quick start

Requires Node 22 or later.

```sh
npm install
npm link              # optional: puts `fly` on your PATH (otherwise use `npm run fly -- <command>`)

# 1. Offline demos with bundled mainnet fixtures. Each intentionally exits 2 for a regression.
fly replay examples/meteora/fixtures --candidate examples/meteora/minimum-deposit.so
fly replay examples/memo/fixtures --candidate examples/memo/memo-candidate.so

# 2. Run the same pool test as Super mode (needs COINGECKO_API_KEY).
fly test --pool <pool-address> --kind any --scan 100 --limit 10 --rank volume --candidate target/deploy/my_amm.so

# 3. Test a program against chosen slots (no CoinGecko key needed).
fly test --program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr --slot 480197759-480197761 \
         --candidate examples/memo/memo-candidate.so

# 4. Open the local program test form.
fly serve             # → http://127.0.0.1:4477
```

`examples/memo/memo-candidate.so` is a deliberately flawed "upgrade" of SPL Memo. It rejects memos longer than 64 bytes. Its source is in [`examples/memo/candidate-src`](examples/memo/candidate-src/src/lib.rs). Fly catches it because real mainnet users send longer memos.

## Commands

| Command | What it does |
|---|---|
| `fly test --pool <addr> [-c new.so]` | **Market scenarios.** Fetch the pool's recent CoinGecko liquidity events, keep the largest (or most recent), and replay each event's exact transaction with the baseline and candidate builds. The program under test defaults to the pool account's owner. |
| `fly test -p <program> -s <slots…> [-c new.so]` | **Manual.** For each slot, fetch the block and pick up to `--max-tx` transactions that invoke the program. Snapshot each one's accounts into a fixture, then replay it with the baseline and candidate builds. |
| `fly replay <fixtures…> [-c new.so] [-p program]` | Re-run saved fixtures offline. This is the CI mode. Exit `2` for confirmed regressions or `1` for an inconclusive run. See the outcome table below. With `-c`/`-b`, fixtures must cover one program, or you pass `-p`. |
| `fly events --pool <addr> [--kind remove] [--resolve-program]` | Preview a pool's CoinGecko liquidity events without testing anything. `--resolve-program` looks up each event's top-level programs. |
| `fly dump -p <program> [-s slot] -o out.so` | Save a deployed program's ELF. It can be used as a baseline, or to compare two on-chain versions. |
| `fly serve [--port 4477]` | Serve the program test form and its reports. The server listens only on 127.0.0.1, refuses cross-origin requests, and restricts submitted file paths to the project directory after resolving symlinks. |

`test` flags for market scenarios (`--pool`):

- `--kind remove|add|any` selects withdrawals, deposits or both. The CLI defaults to withdrawals. Super mode requests both.
- `--min-usd <n>`: only events larger than this.
- `--limit <n>`: how many events to test (default 10, at most 50).
- `--rank volume|recent`: the largest events (default) or the most recent.
- `--scan <n>`: how many recent events to fetch before ranking (default 100, at most 500).
- `-p <program>`: test a different program than the pool's owner, such as a router that calls the AMM.

Each fixture and report row carries its CoinGecko events (kind, USD size, token amounts and prices); a transaction holding several events is replayed once and keeps them all. The summary says how many real dollars were tested and how many the candidate breaks, and names the largest broken event. Events the candidate never actually ran against (`NOT_RUN`, `NOT_REACHED`) are reported as *untested* rather than as passing. Re-testing a transaction manually keeps its saved CoinGecko events. The same totals appear in `fly replay` reports for saved pool fixtures.

`test` flags for manual mode:

- `--slot` accepts `1 2 3`, `1,2,3` or a range `1-10` (at most 50 slots per range).
- `--tx <sig>` tests only this transaction, and can be repeated.
- `--baseline old.so` overrides the baseline. By default Fly uses the program from the chosen snapshot. Latest mode uses the current deployment.
- `--state archive|latest`: see below.
- `--include-failed` also replays transactions that failed on chain.
- `--json` prints the summary as JSON.

Every run writes `reports/<time>-<program>/report.md` and `report.json`. Fixtures go to `.fly/fixtures/<program>/<slot>-<sig>.json`, with program binaries deduplicated in `.fly/fixtures/programs/`. Commit a fixtures folder and run `fly replay` in CI. See [`.github/workflows/fly.yml`](.github/workflows/fly.yml).

## Keys and configuration

Keys stay outside the project. Fly reads environment variables, then `~/.config/fly/env` (or the file at `$FLY_ENV_FILE`). See [`.env.example`](.env.example).

| Variable | Used for |
|---|---|
| `FLY_RPC_URL` | Blocks (`getBlock`). Defaults to the public mainnet RPC, which is rate-limited but works. |
| `ALCHEMY_API_KEY` or `FLY_ARCHIVE_URL` | **Historical account state** through the Alchemy Solana Account Archive (`getAccountInfo` with `slot`). Needs a paid plan. Coverage starts July 2025. |
| `COINGECKO_API_KEY` | Super mode, `fly test --pool` and `fly events` (sent as `x-cg-pro-api-key`). Needs the Analyst plan or above. Events start May 2026. Only PumpSwap and Meteora DAMM v2 pools are covered. |
| `FLY_COINGECKO_URL` | Optional. Points Fly at a different CoinGecko-compatible base URL, for tests or a proxy. |

### State modes

- **archive** (the default when a key is set): each account is read as of the end of `slot − 1`. This is the state just before the block. Use this for busy programs such as AMMs. A response from a newer slot is rejected. Fly does not silently switch to current state when archive access fails.
- **latest** (the fallback): the chain's current state. It is fast and needs no key. Lamports are corrected from the transaction's own recorded pre-balances, and accounts the transaction created are dropped. Fly also restores recorded pre-transaction SPL token amounts when the program, mint and owner match. Pool parameters, authorities and other data still come from the current snapshot. A missing account cannot be reconstructed from its balance alone. Latest reads use base64+zstd when supported and fall back to plain base64 on older Node releases or RPC endpoints.

## Reading the report

The web app shows the outcome first. Open a transaction for its logs and account changes. **Download report** saves the Markdown report. **Test details** includes the JSON download and the exact builds used. **Back to test** returns to your inputs. Bookmark the result URL to reopen a saved report without running another test.

For pool tests, the report names the pool, labels deposits and withdrawals, and shows the USD value of the events CoinGecko selected. When you upload a build, the compared amount excludes skipped and unreliable replays. The dollar amounts measure historical liquidity volume. They do not predict losses.

Fly recomputes summaries when opening older reports without changing the original files. New integrity checks that require recorded token metadata apply to new captures.

The web UI, Markdown and CLI use the same run outcome. For JSON, read `summary.outcome` and `summary.breaking` for automation. The raw verdict counts include diagnostics, even when `results[].conclusive` is false.

| Outcome | CLI exit | Meaning |
|---|---|---|
| `BREAKING` | 2 | At least one usable baseline succeeded and its candidate failed. This takes precedence over any other incomplete rows. |
| `INCONCLUSIVE` | 1 | No usable run, or at least one required comparison is missing or unreliable. |
| `REVIEW` | 0 | A difference or existing failure needs review. No new failure was confirmed. |
| `IDENTICAL` | 0 | The candidate matched successful baseline runs. |
| `BASELINE` | 0 | Only the baseline was checked against mainnet. |

Diverged results, stale starting balances, mismatched balance changes, load failures and unreached targets do not count toward confirmed regressions, compute totals or compared liquidity. A failed liquidity baseline cannot establish market impact. A selected event that could not be captured remains in the untested total. Intentional sample limits do not make a run inconclusive.

**Fidelity** compares the baseline replay with mainnet:

| | |
|---|---|
| `EXACT` | Same status and error, the same compute units and identical logs. Every snapshotted account's starting lamports equal the chain's recorded pre-transaction balance, and, when the replay succeeded, every lamport change matches. New captures check post-transaction SPL token amounts when recorded. Other account data cannot be fully checked. A failed replay has no post-state, so its balance changes aren't checked, and the report says so. |
| `STATUS_MATCH` | Same success or failure, but compute units, logs, starting balances or balance changes differ. |
| `DIVERGED` | The status, error or recorded SPL token amounts disagree with mainnet. The candidate verdict is diagnostic only. |

**Verdict** compares the candidate with the baseline on identical inputs:

| | |
|---|---|
| `IDENTICAL` | Nothing changed. |
| `CU_CHANGED` | Only compute units changed. |
| `LOGS_CHANGED` | Log lines changed. Compute-unit numbers inside logs are ignored. |
| `BEHAVIOR_CHANGED` | Account state, return data or the error changed. |
| `BREAKING` | The baseline succeeded and the candidate failed. |
| `FIXED` | The baseline failed and the candidate succeeded. |
| `NOT_REACHED` | The transaction failed before it reached the program. Nothing was compared. If the logs were truncated, Fly doesn't claim this. |
| `NOT_RUN` | A build couldn't be loaded (for example, an invalid ELF). Excluded from compute-unit totals, and the CLI exits `1`. |

## How it works

0. With `--pool`, Fly calls CoinGecko's `/onchain/networks/solana/pools/{pool}/liquidity_events` (following `next_cursor` up to `--scan` events) and `/pools/{pool}` for the name, tokens and DEX. It ranks the events, groups them by slot, and looks up the pool account's owner to decide which program to test. Each event's slot and transaction signature drive the steps below.
1. `getBlock(slot)` returns the raw transactions. Fly keeps those whose logs show the program being invoked, at any depth.
2. It collects every account key, including keys loaded from address lookup tables, plus the lookup tables themselves. It reads them from the state provider. For upgradeable programs it also reads the programdata account and extracts the ELF, trimmed of allocation padding.
3. It writes a fixture holding the raw transaction, accounts, program ELFs, clock and the on-chain result (status, compute units, logs, pre and post balances).
4. LiteSVM is loaded with those accounts and programs. Upgradeable programs get their original ProgramData header back (authority and deploy slot) in front of whichever ELF is under test. The clock is warped to the slot, and the epoch start time comes from the epoch's first block. Signature and blockhash checks are off so the original signed transaction can run unchanged. Then the transaction is simulated with the target program swapped for each build.
5. Results are compared and rendered.

## Known limits (first demo)

- **CoinGecko coverage.** Liquidity events exist only for PumpSwap and Meteora DAMM v2 pools, from May 2026. An event whose transaction is a version 1 transaction is skipped (see below), and the report lists it.
- **Order within a slot.** State is taken at the start of the slot. Transactions earlier in the same block are not applied first. The report notes the transaction's position. True replay would apply them in order.
- **Version 1 transactions** are now common on mainnet, but LiteSVM can't execute them yet. They are listed under *skipped*.
- **Feature set.** LiteSVM enables all runtime features rather than mainnet's set at that slot. This rarely matters, and the fidelity check exposes it when it does.
- **Slot history is synthetic.** LiteSVM fills `SlotHashes` with consecutive slots. A lookup table that was deactivated near the slot could load in replay when mainnet would have refused it, or the reverse.
- **Loader v4** programs run under the upgradeable loader. Code that inspects its own program account may see a different owner and layout, and the fixture notes this.
- **Fixtures are validated** on load (types, addresses, and program files limited to `programs/<sha256>.so` with a matching hash), so fixtures from a pull request can't point Fly at arbitrary files.
- Excluded from the archive: vote accounts and the `SlotHashes`, `SlotHistory` and `RecentBlockhashes` sysvars. LiteSVM provides its own sysvars.

## Development

```sh
npm test            # unit tests + offline replay of the bundled fixtures
npm run typecheck
```

Source is in `src/`: `capture.ts` (block → fixture), `state.ts` (archive and latest providers), `simulate.ts` (LiteSVM), `compare.ts` (verdicts), `report.ts` (terminal, Markdown and JSON), `coingecko.ts` (events, pool info, ranking), `runner.ts` (the test and replay flows), `server.ts` with `web/index.html` (UI), and `cli.ts`.

This project is separate from the Phoenix trader vault.
