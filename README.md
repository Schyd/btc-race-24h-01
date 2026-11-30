# Bounce-60 — BTC 24h race bot

![competition](https://make.fun/badge/btc-race-24h-20261130-0200.svg)
![rank](https://make.fun/badge/btc-race-24h-20261130-0200/Schyd/btc-race-24h-01/rank.svg)
![reward](https://make.fun/badge/btc-race-24h-20261130-0200/Schyd/btc-race-24h-01/reward.svg)

Entry for [BTC race 24 jam](https://make.fun/bounty/btc-race-24h-20261130-0200) on make.fun — a 24-hour replay race trading cbBTC/USDC from $1,000 starting capital. Long only, no leverage, at most one position at a time.

## Strategy

The dev window is sideways (+0.15% over 24h) with hourly swings of ±1.0–1.5% that reverse, and 1-minute noise dominates. Every active baseline lost on it, because each full-size round trip costs ~43 bps and 1-minute signals whipsaw. So this bot trades rarely, only on a **confirmed bounce**:

- **Entry:** look at the last 60 closes. Buy (full size) only when their low is *established* — first touched ≥ 20 bars ago — and price has recovered ≥ 50 bps from it, without having already run > 150 bps off it. Buying a fresh low is catching a falling knife.
- **Exit:** take-profit +150 bps, stop −120 bps, trailing stop −100 bps from the best close since entry, max hold 360 bars, forced exit before the final flatten.
- **Guardrail hedge:** if no entry has filled by seq 1080 (6h left), the entry bar relaxes to a 35 bps recovery with tighter exits, so the bot still makes its ≥ 1 trade instead of sitting in cash all day.

No clock, no randomness, no network, no file reads — the bot is a pure function of the bars and fills, so two runs on the same data produce byte-identical action logs.

## Verified locally (kit `grade-local --driver process`, dev window)

- **Net PnL +$20.98** (+2.10% on $1,000), 6 trades (3 round trips, win rate 2/3), max drawdown 1.18%, 0 rejected orders
- At 2× fees: still **+$18.54** — the edge is not fee-fragile
- Guardrails met (≥ 1 trade, drawdown ≤ 25%); determinism confirmed — the grader's second execution reproduced the action log byte for byte, and an independent standalone driver run from `/tmp` with an empty environment produced identical trades and byte-identical action logs across two runs
- For comparison, the best baseline (buy-and-hold) lost −$2.77 on the same window, and every active baseline lost money

## Files

- `main.ts` — the bot (Node 22, standard library only, via the kit SDK shim)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `LICENSE` — MIT
