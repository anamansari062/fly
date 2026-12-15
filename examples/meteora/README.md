# Meteora deposit example

From the Fly project root, run the same comparison as **Super mode → Use example → Run test**.

```sh
npm run fly -- replay examples/meteora/fixtures --candidate examples/meteora/minimum-deposit.so
```

Fly runs both programs locally on three recorded PSTR / WBTC deposits. The baseline reproduces the recorded status, compute units, logs and balance changes for all three. The [demo change](minimum-deposit.patch) requires at least 40,000 raw units of token B. In this pool that means 0.0004 WBTC. The smallest deposit fails, so the CLI exits with code 2. Omit `--candidate` to check the baseline alone.

| Deposit slot | WBTC deposited | Preceding swap slot | Demo build |
| --- | ---: | --- | --- |
| 481555430 | 0.00041177 | 481555379 | Succeeds |
| 481605903 | 0.00124286 | 481605827 | Succeeds |
| 481656267 | 0.00034558 | 481656139 | Fails the minimum |

## How the sample was captured

[Powered by CoinGecko API](https://www.coingecko.com/en/api)

CoinGecko supplied the deposit events and historical USD values for Meteora DAMM v2 pool `73RprAQoNNjijUHswghSgVVv4GZZeVk7m7HQWpEdizqB`. The fixtures contain the original signed mainnet transactions, transaction metadata and deployed program binaries. The replay computes a new result each time.

These are selected deposits with reconstructed inputs. Fly restored pre-transaction lamports and SPL amounts from transaction metadata. For each deposit, the pool's square-root price came from the last preceding swap for this pool. The swap signature is in each fixture’s notes. The transaction at slot 481605884 between the second swap and deposit only claimed position fees. Both vault balances were checked against their latest preceding recorded balances.

To audit the price, decode the preceding swap's Meteora inner instruction for the Anchor `EvtSwap2` event. After checking the event discriminator and pool address, read the 16 little-endian bytes at offset 100 of the instruction, including the event CPI prefix. This is `swap_result.next_sqrt_price`. Those bytes populate `Pool.sqrt_price` at offset 456 in the saved pool account, including its discriminator. The deposit's expected outputs are unchanged.

Other pool fields come from the latest snapshot at capture time. Exact replay validates the observable behavior of these three deposits. It does not establish that every historical account field is available. Manually entered addresses continue to fetch fresh events and use the configured state provider.

## Candidate source

The candidate was built from [Meteora DAMM v2 at bc7c433](https://github.com/MeteoraAg/damm-v2/tree/bc7c433f8dc05196dd32344d6076437651baf1ed) with [the minimum-deposit patch](minimum-deposit.patch). The build used Solana platform tools v1.57, the locked `cp-amm` release target `sbpfv3-solana-solana` and `llvm-objcopy --strip-all`. This intentionally flawed build is for local testing.

The Meteora software is subject to the [Meteora Noncommercial Licence](METEORA-LICENSE.md).

Required Notice: All underlying software code is subject to the licence set out at https://github.com/MeteoraAg/damm-v2.
