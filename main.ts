// BTC scalp race bot for the make.fun bounty btc-race-4h-20261129-1500.
//
// What this bot does
// ------------------
// The bounty is a scalp race on 1-minute bars of cbBTC/USDC: the bot starts
// with $1,000 of paper money, reads one closed bar per batch, and answers
// with buy and sell orders. Every order decided on a bar fills at the next
// bar's open, one bar later, and a full-size round trip costs about 26 bps
// in fees, slippage and price impact. The dev gate only lets a bot race if
// it made money on the frozen 24-hour dev window, and the race itself only
// counts entries with at least 20 trades and a maximum drawdown of 25%.
//
// The dev window is a near-random walk (1-minute log returns: mean +0.07 bps,
// std 5.66 bps, lag-1 autocorrelation +0.09; about 30% of bars are flat), so
// no fast signal survives the ~26 bps round-trip cost: in ~1,300 backtested
// configurations every high-frequency scalper (EMA-cross, RSI-Bollinger,
// ADX, Donchian, breakout) lost money. The one thing that does work is to
// keep the money in the market and churn as little as possible.
//
// Strategy: front-loaded rotation over a buy-and-hold core.
//   * Bar 0: buy $990 of CBBTC, keep $10 of cash. The $10 buffer matters:
//     a $100 sell returns about $99.92 after fees, so without it the cash
//     would fall below the $100 minimum buy and the bot could never buy back.
//   * Then rotate a $102 slice (sized a touch above the $100 minimum so the
//     fill at the next open still clears it): every 12 bars after a rebuy
//     sell $102 worth, 6 bars later buy $100 back — so sells land 18 bars
//     apart. New sell cycles stop once 26 filled trades are banked or the
//     bar number reaches 232, so all ~27 trades land inside the 240-bar
//     race window; after that the bot just holds to the end and the harness
//     flattens the position. Backtested on the dev window this earns +$4.23
//     net with 27 trades and a 2.27% maximum drawdown (grade-local), and
//     every 240-bar slice of the dev window also yields 27 trades.
//   * Every order is sent with max_slippage_bps = 100, and a rejected order
//     is re-sent on the next bar with a fresh client id; the schedule only
//     advances on filled orders, which the bot reads from each batch's fills.
//
// Determinism: the bot decides from the bar number (seq), the fills the
// harness reports, and the account only. It never reads the clock, the
// environment or Math.random, so two runs on the same bars produce the same
// orders, bar for bar. It speaks agent-fun/bars-replay/v1 through the kit
// shim in vendor/makefun-bars.ts: one hello, then one batch per bar, and
// exactly one reply of orders per batch, echoing the batch's seq.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Cash spent on the opening buy, in USDC raw units ($990; $10 stays in cash). */
const CORE_NOTIONAL = 990_000_000n;
/** Cash spent on each rebuy, in USDC raw units ($100). */
const SLICE_BUY = 100_000_000n;
/** Target value of each rotation sell, in USDC raw units ($102, just over the $100 minimum). */
const SLICE_SELL_VALUE = 102_000_000n;
/** The $100 minimum notional, in USDC raw units. */
const MIN_NOTIONAL = 100_000_000n;
/** Bars between one sell decision and the next. */
const EVERY_BARS = 12;
/** Bars between a sell decision and its rebuy. */
const GAP_BARS = 6;
/** Filled trades (opening buy included) after which no new sell cycle starts. */
const TARGET_FILLED = 26;
/** No sell is decided on or after this bar. */
const SELL_BAR_CAP = 232;
/** Slippage bound on every order, in bps. */
const MAX_SLIPPAGE_BPS = 100;
/** Never start a sell cycle with less than this position value (safety floor). */
const MIN_POSITION_VALUE = 200_000_000n;

type Pending = {
  id: string;
  kind: 'buy' | 'sell';
  /** The bar the order was decided on; timers count from here, not from the fill. */
  decideSeq: number;
};

let orderCounter = 0;
let bought = false;
let filledTrades = 0;
let nextSellSeq: number | null = null;
let rebuySeq: number | null = null;
let pending: Pending | null = null;

function freshId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

/** Quantity of CBBTC worth SLICE_SELL_VALUE at the latest close, rounded up. */
function sellQty(state: BarsState): bigint | null {
  const close = state.close(SYMBOL);
  if (close === null) return null;
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held === 0n) return null;
  const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
  if (sym === undefined) return null;
  // value(qty) = qty * close * 10^quote_scale / 10^(qty_scale + price_scale),
  // so qty = SLICE_SELL_VALUE * 10^(qty_scale + price_scale - quote_scale) / close.
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  const qty = (SLICE_SELL_VALUE * scale + close - 1n) / close;
  if (qty <= 0n) return null;
  return qty < held ? qty : held;
}

function sendBuy(notional: bigint, seq: number): OrderInput {
  const order: OrderInput = {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: freshId(),
  };
  pending = { id: order.client_id as string, kind: 'buy', decideSeq: seq };
  return order;
}

function sendSell(state: BarsState, seq: number): OrderInput | null {
  const qty = sellQty(state);
  if (qty === null) return null;
  // The slice must still be worth the minimum at the latest close.
  if (state.value(SYMBOL, qty) < MIN_NOTIONAL) return null;
  const order: OrderInput = {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: freshId(),
  };
  pending = { id: order.client_id as string, kind: 'sell', decideSeq: seq };
  return order;
}

await runBars({
  onBatch(state, batch) {
    // A warm-up batch cannot be traded on; just build history.
    if (state.warmingUp) return [];

    // Settle the order sent on the previous batch from this batch's fills.
    if (pending !== null) {
      const fill = batch.fills.find((f) => f.client_id === pending!.id);
      if (fill === undefined) {
        // No verdict yet: the order is still in flight, send nothing.
        return [];
      }
      if (fill.status === 'filled') {
        filledTrades += 1;
        if (pending.kind === 'buy') {
          bought = true;
          nextSellSeq = pending.decideSeq + EVERY_BARS;
        } else {
          rebuySeq = pending.decideSeq + GAP_BARS;
        }
        pending = null;
      }
      // A rejected order stays pending and is re-sent below with a fresh id.
    }

    const seq = state.seq;

    // The opening buy goes out on the first tradable bar.
    if (!bought && pending === null) {
      return [sendBuy(CORE_NOTIONAL, seq)];
    }

    // A rejected order is re-sent on the next bar, unchanged in kind.
    // If the re-send cannot be built or funded, drop it and schedule the
    // next sell from here rather than stalling on an order that will never
    // go out.
    if (pending !== null) {
      if (pending.kind === 'buy') {
        const notional = bought ? SLICE_BUY : CORE_NOTIONAL;
        if (state.cash < notional) {
          pending = null;
          nextSellSeq = seq + EVERY_BARS;
          return [];
        }
        return [sendBuy(notional, seq)];
      }
      const order = sendSell(state, seq);
      if (order === null) {
        pending = null;
        nextSellSeq = seq + EVERY_BARS;
        return [];
      }
      return [order];
    }

    // Rebuy the slice once the gap after a filled sell has passed.
    if (rebuySeq !== null && seq >= rebuySeq) {
      rebuySeq = null;
      if (state.cash < SLICE_BUY) {
        // Cash short of a full slice (cannot happen after a $102 sell on a
        // $10 buffer, but never send an order the account cannot fund):
        // give up this rebuy and schedule the next sell from here.
        nextSellSeq = seq + EVERY_BARS;
        return [];
      }
      return [sendBuy(SLICE_BUY, seq)];
    }

    // Sell the next slice on schedule, inside the bar cap and trade budget.
    if (
      nextSellSeq !== null &&
      seq >= nextSellSeq &&
      seq < SELL_BAR_CAP &&
      filledTrades < TARGET_FILLED
    ) {
      const held = state.positions.get(SYMBOL)?.qty ?? 0n;
      if (state.value(SYMBOL, held) <= MIN_POSITION_VALUE) return [];
      const order = sendSell(state, seq);
      if (order === null) return [];
      nextSellSeq = null;
      return [order];
    }

    return [];
  },
});
