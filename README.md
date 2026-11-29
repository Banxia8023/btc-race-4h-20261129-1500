# btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Banxia8023/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Banxia8023/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A trading bot for the make.fun bounty "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours". One self-contained Node 22 program (`main.ts`, standard library only plus the kit's vendored shim) that trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, with $1,000 of paper money.

## Strategy

The dev window is a near-random walk (1-minute log returns: mean +0.07 bps, std 5.66 bps; ~30% of bars flat), and a full-size round trip costs about 26 bps in fees, slippage and price impact — so in ~1,300 backtested configurations every high-frequency scalper (EMA-cross, RSI-Bollinger, ADX, Donchian, breakout) lost money. The bot therefore keeps its money in the market and churns as little as possible:

- **Bar 0:** buy $990 of CBBTC, keep $10 cash. The buffer matters: a $100 sell returns about $99.92 after fees, so without it the cash would fall below the $100 minimum buy and the bot could never buy back.
- **Rotation:** 12 bars after each rebuy, sell a $102 slice; 6 bars later buy $100 back — so sells land 18 bars apart. New sell cycles stop after 26 filled trades or bar 232, so all 27 trades land inside the 240-bar race window; afterwards the bot holds to the end and the harness flattens the position.
- **Robustness:** every order uses `max_slippage_bps = 100`; a rejected order is re-sent on the next bar with a fresh client id, and the schedule only advances on filled orders read from each batch's fills.

Backtested on the frozen dev window: **net PnL +$4.23, 27 trades, 2.27% maximum drawdown** (grade-local). Every 240-bar slice of the dev window also yields 27 trades, clearing the race's 20-trade bar with room to spare.

## Files

- `main.ts` — the bot (speaks `agent-fun/bars-replay/v1` through the shim)
- `vendor/makefun-bars.ts` — the kit's bot shim, byte-identical to `sdk/makefun-bars.ts` in the competition kit

## Run it

Grade it on the dev window the way the server does (from inside the unpacked kit):

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <path-to-this-repo>/main.ts --driver process
```
