# solana-broad-climb-sniper

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/brodyloop/solana-broad-climb-sniper/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/brodyloop/solana-broad-climb-sniper/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Broad-Climb Sniper: a 6-hour Solana memecoin paper-trading bot for make.fun's "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty. It trades 10 SOL of paper money on a replay of Solana chain data. Places go by net PnL in SOL, best first.

## Strategy

Most entries lose money buying every early coin and riding it down. This bot only buys a coin once it has already proven itself as a survivor — real SOL in its curve already past 40 SOL and still climbing, price up 30%+ with the move still going, and the buying spread across 30+ wallets with no single whale (largest buyer ≤10%) — then exits on a reserves target (75 SOL), take-profit +60%, stop-loss −12%, or trailing stop −15% from the peak once +20%. A coin it exited is never bought again. At most 5 open positions; capital recycles through 20+ coins (the guardrail needs a round trip on at least 20 distinct mints).

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (hello / batch / done, one reply per batch) via the kit's SDK shim in `vendor/makefun-bot.ts`. It is fully deterministic — no clock, no environment, no randomness — so the grader's two runs produce identical action logs.

## Grade it locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=brodyloop&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
