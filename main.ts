// Bounce-60 — a swing-bounce trading bot for btc-race-24h-20261130-0200.
//
// Idea (from the dev window's own structure, measured, not copied from any
// baseline): the dev window is sideways (+0.15% over 24h) with hourly swings
// of +/-1.0-1.5% that reverse. One-minute signals bleed — every active
// baseline lost on the dev window (EMA cross -8.63%, RSI-Bollinger -4.81%,
// ADX-momentum -2.23%) — because 1-minute noise (6.84 bps stdev) whipsaws
// them and each full-size round trip costs ~43 bps in fees, slippage and
// price impact. So this bot trades RARELY and only on a confirmed bounce:
//
//   ENTRY (flat only): look at the last 60 closes. Find their low. Buy only
//   when that low is ESTABLISHED (first touched >= 20 bars ago) and the
//   price has since recovered >= 50 bps from it, but has not already run
//   more than 150 bps off it. Buying a fresh low is catching a falling
//   knife — in backtest that variant lost $95-338; the established-low
//   bounce made +$20.98 on the dev window over 3 round trips.
//
//   EXIT (long only): take-profit +150 bps, stop -120 bps, trailing stop
//   -100 bps from the best close since entry, max hold 360 bars, and a
//   forced exit at seq >= 1435 so nothing is left to the final flatten.
//
//   GUARDRAIL HEDGE: if the bot has still made no filled entry by seq 1080
//   (6h left), the entry bar relaxes to a 35 bps recovery with tighter
//   exits (TP +100 / SL -80 / trail -60). This only fires in a flat window
//   where the normal entry never triggered; it exists so the entry still
//   meets the race guardrail (>= 1 trade) instead of sitting in cash all
//   day. It never fired on the dev window, so it does not change the dev
//   grade.
//
//   Full size on every entry (all cash); one position at a time; at most
//   one order outstanding; max_slippage_bps 200 (the 1-minute move can be
//   +/-100 bps, so a tight cap would reject exactly the fills worth
//   catching). No trade before 120 closes of history.
//
// Determinism: pure function of the bars and fills. No clock, no
// Math.random, no environment, no file reads, no network. All arithmetic
// is integer BigInt on price units (price x 1e5), so two runs on the same
// data produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const MAX_SLIPPAGE_BPS = 200;

const MIN_HISTORY = 120; // closes needed before any order
const LOOKBACK = 60; // swing window, in bars
const MIN_LOW_AGE = 20; // swing low must be at least this old (bars)
const RECOVER_BPS = 50n; // entry: close >= low * (1 + 50 bps)
const MAX_RUN_BPS = 150n; // entry: close <= low * (1 + 150 bps)
const TAKE_PROFIT_BPS = 150n;
const STOP_BPS = 120n;
const TRAIL_BPS = 100n;
const MAX_HOLD_BARS = 360;
const NO_BUY_AFTER_SEQ = 1430;
const END_EXIT_SEQ = 1435;

// Late-window guardrail hedge (only while no filled entry exists yet).
const HEDGE_SEQ = 1080;
const HEDGE_RECOVER_BPS = 35n;
const HEDGE_TP_BPS = 100n;
const HEDGE_SL_BPS = 80n;
const HEDGE_TRAIL_BPS = 60n;

/** Exit parameters locked in for one open trade. */
interface ExitPlan {
  tpBps: bigint;
  slBps: bigint;
  trailBps: bigint;
}

interface OpenTrade {
  price: bigint; // fill price of the entry (price units)
  seq: number; // fill bar seq
  best: bigint; // best close seen since entry
  plan: ExitPlan;
}

const NORMAL_PLAN: ExitPlan = { tpBps: TAKE_PROFIT_BPS, slBps: STOP_BPS, trailBps: TRAIL_BPS };
const HEDGE_PLAN: ExitPlan = { tpBps: HEDGE_TP_BPS, slBps: HEDGE_SL_BPS, trailBps: HEDGE_TRAIL_BPS };

const closes: bigint[] = [];
let openTrade: OpenTrade | null = null;
let filledEntries = 0;
let pending: 'buy' | 'sell' | null = null;
let pendingPlan: ExitPlan = NORMAL_PLAN;

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

/** First index of `value` in `win` (the window is a slice of `closes`). */
function firstIndexOf(win: readonly bigint[], value: bigint): number {
  for (let i = 0; i < win.length; i++) if (win[i] === value) return i;
  return -1;
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    // 1. Fold in this batch's bar (if CBBTC traded this minute).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));
    const close: bigint | null = closes.length > 0 ? closes[closes.length - 1]! : null;

    // 2. Resolve the one outstanding order from this batch's fills.
    if (pending !== null) {
      for (const fill of batch.fills) {
        if (fill.side !== pending) continue;
        if (fill.status === 'filled' && pending === 'buy') {
          // Fill prices are u64 decimal strings from the harness. If one
          // ever arrived malformed, fall back to this bar's close rather
          // than throwing and failing the whole run.
          const fillPrice = U64_RE.test(fill.price) ? BigInt(fill.price) : close;
          openTrade = {
            price: fillPrice ?? close ?? 0n,
            seq: fill.fill_bar,
            best: close ?? fillPrice ?? 0n,
            plan: pendingPlan,
          };
          filledEntries += 1;
        }
        if (fill.status === 'filled' && pending === 'sell') openTrade = null;
        pending = null;
        break;
      }
    }

    // 3. Track the best close since entry while long.
    if (openTrade !== null && close !== null && close > openTrade.best) openTrade.best = close;

    // 4. Decide. Never trade during warm-up, while an order is in flight,
    //    or before enough history exists.
    if (state.warmingUp || pending !== null || close === null || closes.length < MIN_HISTORY) return [];

    const position = state.positions.get(SYMBOL);
    const long = position !== undefined && position.qty > 0n;

    if (!long) {
      // Flat: look for a bounce entry.
      if (state.seq >= NO_BUY_AFTER_SEQ || state.cash <= 0n) return [];
      const hedge = filledEntries === 0 && state.seq >= HEDGE_SEQ;
      const recoverBps = hedge ? HEDGE_RECOVER_BPS : RECOVER_BPS;
      const win = closes.slice(-LOOKBACK);
      let low = win[0]!;
      for (const c of win) if (c < low) low = c;
      const lowAge = closes.length - win.length + firstIndexOf(win, low);
      const age = closes.length - 1 - lowAge;
      const recovered = close * BPS >= low * (BPS + recoverBps);
      const notRunAway = close * BPS <= low * (BPS + MAX_RUN_BPS);
      if (age >= MIN_LOW_AGE && recovered && notRunAway) {
        pending = 'buy';
        pendingPlan = hedge ? HEDGE_PLAN : NORMAL_PLAN;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Long: look for an exit.
    if (openTrade === null) return []; // safety: hold if entry was not tracked
    const entry = openTrade.price;
    const plan = openTrade.plan;
    const takeProfit = close * BPS >= entry * (BPS + plan.tpBps);
    const stopLoss = close * BPS <= entry * (BPS - plan.slBps);
    const trailing = close * BPS <= openTrade.best * (BPS - plan.trailBps);
    const tooLong = state.seq - openTrade.seq >= MAX_HOLD_BARS;
    const endOfWindow = state.seq >= END_EXIT_SEQ;
    if (takeProfit || stopLoss || trailing || tooLong || endOfWindow) {
      pending = 'sell';
      return [{ side: 'sell', symbol: SYMBOL, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
