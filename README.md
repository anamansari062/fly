# Fly

**Replay real mainnet traffic against your Solana program upgrade. See what behaves differently instead of reading the diff.**

![A five-line change to Meteora DAMM v2 looks fine in git diff. Fly replays three real deposits against the new build and shows one now fails.](docs/demo.gif)

Fly takes real transactions from mainnet and runs each one in [LiteSVM](https://github.com/LiteSVM/litesvm) twice: once with the deployed program and once with your build. It reports which transactions now fail, which end in a different state, and how logs and compute changed. Before comparing, it checks that the deployed build reproduces what happened on mainnet, so a difference comes from your change rather than from the simulator.

## Try it

You need Node.js 22 or later. The demo needs no keys, RPC access or build.

```sh
npx github:anamansari062/fly demo
```

The demo replays three recorded PSTR / WBTC deposits from Meteora DAMM v2 against a build with a [five-line minimum-deposit check](examples/meteora/minimum-deposit.patch). The check compares raw units and ignores token decimals, so it rejects a real deposit of **0.00034558 WBTC**. The other two deposits behave the same. The mainnet build matches the recorded status, logs, compute units and balance changes for all three. Run `fly demo --control` to compare the mainnet build with itself. The result is `IDENTICAL`.

[How the example was captured](examples/meteora/README.md) · [Read the example report](docs/meteora-report.md)

## Test your own upgrade

```sh
npm install -g github:anamansari062/fly      # or clone, npm ci, npm link

# Capture the program's transactions from slots you choose, then replay them with your build
fly test --program <PROGRAM_ID> --slot 300000000-300000010 --candidate target/deploy/my_program.so

# Re-run the saved fixtures offline, for example in CI
fly replay .fly/fixtures --candidate target/deploy/my_program.so
```

## Watch live mainnet traffic

`fly watch` streams a program's transactions from mainnet over [Yellowstone gRPC](https://github.com/rpcpool/yellowstone-grpc) and replays each one against your build as soon as its block is confirmed. You see how the upgrade handles real traffic before you deploy it.

```sh
# Needs a Yellowstone gRPC endpoint: add FLY_GRPC_URL (and FLY_GRPC_TOKEN) to ~/.config/fly/env
fly watch --program <PROGRAM_ID> --candidate target/deploy/my_program.so

# Only transactions that touch one pool, stop after 50 replays or 10 minutes
fly watch -p cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG -a <POOL_ADDRESS> -c new.so -n 50 -d 600
```

The stream also carries every write to the accounts Fly tracks, so Fly can rebuild the exact state each transaction saw. That includes the effect of earlier transactions in the same block, which archive and latest state can't capture. Stop with Ctrl-C at any time. Fly writes the report for what it replayed and exits with the same codes as `fly test`. Replays that changed behavior are saved as fixtures (`--keep breaking|changed|all|none`, default `changed`), so a live regression becomes a `fly replay` test in CI.

Fly learns which accounts matter only when a transaction first uses them, so the first transactions after a start are a warm-up. See [live state](#live-state-fly-watch).

### Devnet

Add `--cluster devnet` to `fly test`, `fly watch` or `fly dump` to test against devnet traffic instead. Devnet reads its own keys (`FLY_DEVNET_RPC_URL`, `FLY_DEVNET_GRPC_URL`, `FLY_DEVNET_GRPC_TOKEN`, `FLY_DEVNET_ARCHIVE_URL`), so mainnet and devnet endpoints can live in the same `~/.config/fly/env`. Without `FLY_DEVNET_RPC_URL`, Fly uses the public devnet RPC. Set `FLY_CLUSTER=devnet` to make devnet the default.

```sh
fly test --cluster devnet -p <PROGRAM_ID> -s <slots> -c target/deploy/my_program.so
fly watch --cluster devnet -p <PROGRAM_ID> -c target/deploy/my_program.so
```

Before reading anything, Fly asks the RPC for its genesis hash and stops if the RPC belongs to the other cluster. Fixtures record their cluster, so `fly replay` labels results as devnet.

Live capture reads from Solana RPC. For busy programs, set an archive key so each account is read as of the transaction's slot. See [keys and configuration](#keys-and-configuration).

The default output lists each transaction with one line, then expands only the ones that behaved differently. Add `--verbose` for every step and the full comparison table, or `--json` for automation. Every run also writes a Markdown and JSON report under `reports/`.

| Exit code | Meaning |
|---|---|
| `0` | No new failures. Review any changed logs or compute in the report. |
| `1` | The run was incomplete or inconclusive, for example when a replay didn't match mainnet. |
| `2` | `BREAKING`: a transaction that succeeded with the deployed program fails with your build. |

To re-record the demo above, run `scripts/record-demo.sh` (needs [VHS](https://github.com/charmbracelet/vhs)).

## How Solana is used

Fly fetches the transaction, its execution metadata, the accounts it used and the deployed program from Solana RPC. [LiteSVM](https://github.com/LiteSVM/litesvm) runs the transaction with the original build and your updated `.so` on the same inputs. Fly checks the original replay against mainnet status, logs, compute units and balance changes. It excludes unreliable comparisons from confirmed failures.

Omit `--candidate` to check replay accuracy alone.

## Commands

| Command | What it does |
|---|---|
| `fly demo [--control]` | Replay the bundled Meteora example with the demo build, or with the mainnet build as a control. It needs no keys or network, writes its report to a temporary folder and exits `0`. |
| `fly test -p <program> -s <slots…> [-c new.so]` | For each slot, fetch the block and pick up to `--max-tx` transactions that invoke the program. Snapshot each one's accounts into a fixture, then replay it with the baseline and candidate builds. |
| `fly replay <fixtures…> [-c new.so] [-p program]` | Re-run saved fixtures offline. This is the CI mode. Exit `2` for confirmed regressions or `1` for an inconclusive run. See the outcome table below. With `-c`/`-b`, fixtures must cover one program, or you pass `-p`. |
| `fly watch -p <program> [-c new.so] [-a account…]` | **Live.** Stream the program's transactions over Yellowstone gRPC and replay each against the baseline and candidate as its block confirms. `-n` stops after that many replays (default 25, at most 500), `-d` after that many seconds, Ctrl-C at once. `--keep` picks which replays to save as fixtures. |
| `fly dump -p <program> [-s slot] -o out.so [--cluster devnet]` | Save a deployed program's ELF. It can be used as a baseline, or to compare two on-chain versions. |
| `fly serve [--port 4477]` | Serve the program test form and its reports. The server listens only on 127.0.0.1, refuses cross-origin requests, and restricts submitted file paths to the project directory after resolving symlinks. |

`test` flags:

- `--slot` accepts `1 2 3`, `1,2,3` or a range `1-10` (at most 50 slots per range).
- `--tx <sig>` tests only this transaction, and can be repeated.
- `--baseline old.so` overrides the baseline. By default Fly uses the program from the chosen snapshot. Latest mode uses the current deployment.
- `--state archive|latest`: see below.
- `--include-failed` also replays transactions that failed on chain.
- `--cluster mainnet|devnet` picks the cluster (see [devnet](#devnet)).
- `--json` prints the summary as JSON.

Every run writes `reports/<time>-<program>/report.md` and `report.json`. Fixtures go to `.fly/fixtures/<program>/<slot>-<sig>.json`, with program binaries deduplicated in `.fly/fixtures/programs/`. Commit a fixtures folder and run `fly replay` in CI. See [`.github/workflows/fly.yml`](.github/workflows/fly.yml).

## Web UI

`fly serve` opens the same tests in a local browser form at [localhost:4477](http://127.0.0.1:4477/). The website at [fly.anamansari062.com](https://fly.anamansari062.com/) shows the demo and links here. It doesn't run tests.

### Try the Meteora example in the browser

1. Run `fly serve`, open [localhost:4477](http://127.0.0.1:4477/) and select **Use example**.
2. Select **Run test**. Fly replays three recorded deposits from the PSTR / WBTC pool on Meteora DAMM v2. You don't need a wallet, API key or build.
3. Expand **New failure** to compare the original program with a demo build that requires at least **0.0004 WBTC** per deposit.

The original build reproduced all three mainnet results. The demo build rejected the deposit at slot 481656267 because its WBTC portion was only **0.00034558 WBTC**. The other two deposits succeeded with different compute usage. The simulation moves no funds. See [how the example was captured](examples/meteora/README.md).

## Website

[fly.anamansari062.com](https://fly.anamansari062.com/) is a static page that plays the demo recording and points to the `fly demo` command and this repository. Its source is in `site/`. `scripts/build-site.sh` copies it, the shared fonts and artwork from `web/`, and `docs/demo.mp4` into `dist-site/`, which Vercel serves (see `vercel.json`). It has no server code and needs no secrets.

## Keys and configuration

Keys stay outside the project. Fly reads environment variables, then `~/.config/fly/env` (or the file at `$FLY_ENV_FILE`). See [`.env.example`](.env.example).

| Variable | Used for |
|---|---|
| `FLY_RPC_URL` | Blocks (`getBlock`). Defaults to the public mainnet RPC, which is rate-limited but works. |
| `FLY_CLUSTER` | Optional. `mainnet` (default) or `devnet`, for commands run without `--cluster`. |
| `FLY_DEVNET_RPC_URL`, `FLY_DEVNET_GRPC_URL`, `FLY_DEVNET_GRPC_TOKEN`, `FLY_DEVNET_ARCHIVE_URL` | The same settings for `--cluster devnet`. Mainnet keys are never used on devnet, and `ALCHEMY_API_KEY` only covers mainnet. |
| `ALCHEMY_API_KEY` or `FLY_ARCHIVE_URL` | **Historical account state** through the Alchemy Solana Account Archive (`getAccountInfo` with `slot`). Needs a paid plan. Coverage starts July 2025. |
| `FLY_GRPC_URL` | `fly watch`. Any Yellowstone (Dragon's Mouth) gRPC endpoint, such as Triton One, Helius LaserStream, QuickNode or Shyft. Most need a paid plan. |
| `FLY_GRPC_TOKEN` | Optional. The `x-token` for that endpoint, if the provider uses one. |

### State modes

- **archive** (the default when a key is set): each account is read as of the end of `slot − 1`. This is the state just before the block. Use this for busy programs such as AMMs. A response from a newer slot is rejected. Fly does not silently switch to current state when archive access fails.
- **latest** (the fallback): the chain's current state. It is fast and needs no key. Lamports are corrected from the transaction's own recorded pre-balances, and accounts the transaction created are dropped. Fly also restores recorded pre-transaction SPL token amounts when the program, mint and owner match. Other fields, including authorities, can still reflect the current snapshot. A missing account cannot be reconstructed from its balance alone. Latest reads use base64+zstd when supported and fall back to plain base64 on older Node releases or RPC endpoints.

For Meteora DAMM v2 deposits captured with latest state, Fly also looks for the preceding finalized swap. It checks the program, pool, price range and both vault balances before restoring the pool price. It can follow one intervening position fee claim. Missing history, ambiguous ordering or mismatched vaults leave the price untouched. This adds up to three RPC requests per eligible transaction. A full archive is still preferable for active pools.

### Live state (`fly watch`)

The stream runs at `processed` commitment, so it delivers every write to a tracked account, tagged with the transaction that made it and a global write version. Fly holds each slot until it is confirmed. Slots on forks that never confirm are dropped. It then takes the slot's transactions in block order. Each account's input state is its last write in that slot from before the transaction's own writes, or else its state at the end of the previous slot.

When a transaction uses an account for the first time, Fly subscribes to it and reads it once over RPC (`getMultipleAccounts` at `processed`, after the server acknowledges the new subscription). From then on, the stream keeps it exact. Until then the account comes from the archive at `slot − 1` if one is configured. Otherwise it comes from current state, with lamports and SPL token amounts reset from the transaction's recorded pre-balances. Without an archive, a transaction that wrote an untracked account Fly can't rebuild this way is skipped as *warming up*. Common cases are a pool's first appearance or a program-owned position. The report counts these skips. After a reconnect, Fly drops its cache and reads every tracked account again.

Each replay still goes through the usual check against the mainnet result, so a mistake in the rebuilt state shows up as `DIVERGED` and is never reported as a regression. Live mode is CLI only. The client library ships prebuilt for macOS and x64 Linux.

## Reading the report

The web app shows the outcome first. Open a transaction for its logs and account changes. **Download report** saves the Markdown report. **Test details** includes the JSON download and the exact builds used. **Back to test** returns to your inputs. Bookmark the result URL to reopen a saved report without running another test.

Fly recomputes summaries when opening older reports without changing the original files. New integrity checks that require recorded token metadata apply to new captures.

The web UI, Markdown and CLI use the same run outcome. For JSON, read `summary.outcome` and `summary.breaking` for automation. The raw verdict counts include diagnostics, even when `results[].conclusive` is false.

| Outcome | CLI exit | Meaning |
|---|---|---|
| `BREAKING` | 2 | At least one usable baseline succeeded and its candidate failed. This takes precedence over any other incomplete rows. |
| `INCONCLUSIVE` | 1 | No usable run, or at least one required comparison is missing or unreliable. |
| `REVIEW` | 0 | A difference or existing failure needs review. No new failure was confirmed. |
| `IDENTICAL` | 0 | The candidate matched successful baseline runs. |
| `BASELINE` | 0 | Only the baseline was checked against mainnet. |

Diverged results, stale starting balances, mismatched balance changes, load failures and unreached targets do not count toward confirmed regressions or compute totals. Intentional sample limits do not make a run inconclusive.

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

1. `getBlock(slot)` returns the raw transactions. Fly keeps those whose logs show the program being invoked, at any depth.
2. It collects every account key, including keys loaded from address lookup tables, plus the lookup tables themselves. It reads them from the state provider. For upgradeable programs it also reads the programdata account and extracts the ELF, trimmed of allocation padding.
3. It writes a fixture holding the raw transaction, accounts, program ELFs, clock and the on-chain result (status, compute units, logs, pre and post balances).
4. LiteSVM is loaded with those accounts and programs. Upgradeable programs get their original ProgramData header back (authority and deploy slot) in front of whichever ELF is under test. The clock is warped to the slot, and the epoch start time comes from the epoch's first block. Signature and blockhash checks are off so the original signed transaction can run unchanged. Then the transaction is simulated with the target program swapped for each build.
5. Results are compared and rendered.

## Known limits

- **Order within a slot.** For `fly test`, state is taken at the start of the slot. Transactions earlier in the same block are not applied first, and the report notes the transaction's position. `fly watch` applies them in order (see [live state](#live-state-fly-watch)).
- **Version 1 transactions** are now common on mainnet, but LiteSVM can't execute them yet. They are listed under *skipped*.
- **Feature set.** LiteSVM enables all runtime features rather than the cluster's set at that slot. Devnet often activates features before mainnet does. This rarely matters, and the fidelity check exposes it when it does.
- **Slot history is synthetic.** LiteSVM fills `SlotHashes` with consecutive slots. A lookup table that was deactivated near the slot could load in replay when mainnet would have refused it, or the reverse.
- **Loader v4** programs run under the upgradeable loader. Code that inspects its own program account may see a different owner and layout, and the fixture notes this.
- **Fixtures are validated** on load (types, addresses, and program files limited to `programs/<sha256>.so` with a matching hash), so fixtures from a pull request can't point Fly at arbitrary files.
- Excluded from the archive: vote accounts and the `SlotHashes`, `SlotHistory` and `RecentBlockhashes` sysvars. LiteSVM provides its own sysvars.

## Development

```sh
npm test            # unit tests + offline replay of the bundled fixtures, and a recorded gRPC stream
npm run typecheck
```

The main modules in `src/` are `capture.ts` (block → fixture), `meteora.ts` (prior swap prices), `state.ts` (archive and latest providers), `simulate.ts` (LiteSVM), `compare.ts` (verdicts), `report.ts` (Markdown, JSON and the `--verbose` table), `terminal.ts` (the default terminal view), `runner.ts` (the test and replay flows), `live.ts` (rebuilding state from a stream), `yellowstone.ts` (the gRPC adapter), `watch.ts` (the live flow), `server.ts` with `web/index.html` (UI), and `cli.ts`.
