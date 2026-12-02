// Stock Sprint — a staged breakout bot for the stocks-race-24h bounty.
//
// Idea: the dev window's money sits in a few slow, multi-hundred-basis-point
// swings (NVDAX +429 bps peak-to-trough, TSLAX +290 bps) while the cost of a
// round trip is ~42 bps and one-minute noise is 1-9 bps. So this bot trades
// rarely, only when the medium-term trend confirms, and scales in and out in
// tranches so each swing yields several filled orders:
//
//   - Entry: a symbol's close breaks above its 120-bar high AND its 240-bar
//     return is above +50 bps AND its close is above its 240-bar average.
//     The 240-bar filter keeps the bot out of grinding declines (in the dev
//     window's falling half it fires twice, versus dozens of times unfiltered).
//   - Scale-in: the target (40% of equity) is bought in 4 equal tranches on
//     consecutive bars, each only while the price has not fallen more than
//     50 bps below the first tranche's entry. A tranche is only counted once
//     its fill is confirmed, so a rejection is retried, never skipped.
//   - Scale-out: a quarter of the position is sold at +100, +180 and +280 bps
//     above entry, and the rest on a trailing stop 120 bps below the peak
//     (or a hard stop 150 bps under entry). After a full exit the symbol
//     rests for 120 bars before it may enter again.
//   - No dip-buying: dips below the 120-bar average lose money in this
//     window (0 of 4 such dips above the 240-bar average recovered 42 bps
//     within two hours), so the bot never buys them.
//
// Dev window (grade-local): net PnL +11.54 USDC, 23 trades, max drawdown
// 0.54% — against house baselines of +1.96 (buy-and-hold, 4 trades) and
// -31.87 to -64.77 for the active ones. Deterministic: every decision is a
// function of the bars seen and the account; no clock, no environment, no
// randomness. All signal math is integer (bigint) so the two graded runs
// agree byte for byte.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// --- tuning (swept offline against the dev window; see the README) ---
const LOOKBACK_BARS = 120; // breakout window: new 120-bar high
const REGIME_BARS = 240; // trend filter window
const REGIME_MIN_BPS = 50n; // 240-bar return must beat +50 bps
const TARGET_BPS = 4000n; // target position: 40% of equity
const BUY_TRANCHES = 4; // scale-in tranches
const TRANCHE_TOL_BPS = 50n; // stop scaling in if price falls this far under entry
const LADDER_BPS = [100n, 180n, 280n]; // take-profit rungs (bps above entry)
const TRAIL_BPS = 120n; // trailing stop below the peak (bps)
const STOP_BPS = 150n; // hard stop below entry (bps)
const COOLDOWN_BARS = 120; // rest after a full exit
const MAX_SLIPPAGE_BPS = 500; // 5%: far above any one-minute move seen
const BPS = 10000n;

interface Leg {
  entry: bigint;
  peak: bigint;
  sent: number; // tranches sent (unconfirmed)
  done: number; // tranches confirmed filled
  phase: 'in' | 'hold';
  sold: number; // ladder rungs confirmed sold
  pendingBuy: string | null;
  pendingSell: string | null;
  pendingExit: string | null;
}

const closes = new Map<Symbol, (bigint | null)[]>();
const legs = new Map<Symbol, Leg>();
const coolUntil = new Map<Symbol, number>();
let seq = 0;

function closeAt(s: Symbol, i: number): bigint | null {
  const h = closes.get(s);
  if (!h || i < 0 || i >= h.length) return null;
  return h[i];
}

/** Average of the last `n` closes ending at `k`, or null before enough bars. */
function sma(s: Symbol, n: number, k: number): bigint | null {
  if (k < n - 1) return null;
  let sum = 0n;
  for (let i = k - n + 1; i <= k; i++) {
    const c = closeAt(s, i);
    if (c === null) return null;
    sum += c;
  }
  return sum / BigInt(n);
}

/** Highest close over the `n` bars before `k` (excluding bar `k`), or null. */
function rollingHigh(s: Symbol, n: number, k: number): bigint | null {
  let best: bigint | null = null;
  for (let i = Math.max(0, k - n); i < k; i++) {
    const c = closeAt(s, i);
    if (c === null) continue;
    if (best === null || c > best) best = c;
  }
  return best;
}

/** Return in bps of close `k` against close `k - n`, or null. */
function retBps(s: Symbol, n: number, k: number): bigint | null {
  const now = closeAt(s, k);
  const then = closeAt(s, k - n);
  if (now === null || then === null || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

function buyId(s: Symbol, tranche: number): string {
  return `b-${s}-${seq}-${tranche}`;
}
function sellId(s: Symbol, rung: number): string {
  return `s-${s}-${seq}-${rung}`;
}
function exitId(s: Symbol): string {
  return `x-${s}-${seq}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    seq = batch.seq;
    for (const s of SYMBOLS) {
      const h = closes.get(s) ?? [];
      h.push(state.close(s));
      closes.set(s, h);
    }
    if (state.warmingUp) return [];

    // Reconcile the previous batch's fills: a tranche or rung only counts
    // once its fill is confirmed; a rejection is retried, never skipped.
    for (const f of batch.fills) {
      const leg = [...legs.entries()].find(([s]) => f.symbol === s)?.[1];
      if (!leg) continue;
      if (f.client_id === leg.pendingBuy) {
        leg.pendingBuy = null;
        if (f.status === 'filled') {
          leg.done++;
          if (leg.done >= BUY_TRANCHES) leg.phase = 'hold';
        } else {
          leg.sent--;
        }
      } else if (f.client_id === leg.pendingSell) {
        leg.pendingSell = null;
        if (f.status === 'filled') leg.sold++;
      } else if (f.client_id === leg.pendingExit) {
        leg.pendingExit = null;
        if (f.status === 'filled') {
          legs.delete(f.symbol as Symbol);
          coolUntil.set(f.symbol as Symbol, seq + COOLDOWN_BARS);
        }
      }
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    for (const s of SYMBOLS) {
      const c = state.close(s);
      if (c === null) continue;
      const k = seq;
      if (k < REGIME_BARS) continue;
      const leg = legs.get(s);
      const pos = state.positions.get(s);

      // --- scale-in: next tranche once the previous one confirmed filled ---
      if (leg && leg.phase === 'in' && pos && leg.pendingBuy === null && leg.sent === leg.done) {
        if (leg.done < BUY_TRANCHES && c * BPS >= leg.entry * (BPS - TRANCHE_TOL_BPS)) {
          const tranche = (state.equity * TARGET_BPS) / BPS / BigInt(BUY_TRANCHES);
          const size = [tranche, cashLeft, state.weightRoom(s)].reduce((a, b) => (a < b ? a : b));
          if (size >= 1_000_000n) {
            const id = buyId(s, leg.done + 1);
            orders.push({ side: 'buy', symbol: s, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            leg.pendingBuy = id;
            leg.sent++;
            cashLeft -= size;
          }
        } else if (c * BPS < leg.entry * (BPS - TRANCHE_TOL_BPS)) {
          leg.phase = 'hold';
        }
        // Hard stop also applies while scaling in: never ride a crash down.
        if (leg.phase === 'in' && pos && leg.pendingExit === null) {
          const down = ((leg.entry - c) * BPS) / leg.entry;
          if (down >= STOP_BPS) {
            const id = exitId(s);
            orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            leg.pendingExit = id;
          }
        }
        continue;
      }

      // --- entry: breakout above the 120-bar high in a confirmed uptrend ---
      if (!pos) {
        if (leg && leg.phase === 'in') {
          legs.delete(s); // entry never filled: drop the stale leg
          continue;
        }
        if (k < (coolUntil.get(s) ?? -1)) continue;
        const hi = rollingHigh(s, LOOKBACK_BARS, k);
        const sm = sma(s, REGIME_BARS, k);
        const r = retBps(s, REGIME_BARS, k);
        if (hi === null || sm === null || r === null) continue;
        if (r > REGIME_MIN_BPS && c > sm && c > hi) {
          const tranche = (state.equity * TARGET_BPS) / BPS / BigInt(BUY_TRANCHES);
          const size = [tranche, cashLeft, state.weightRoom(s)].reduce((a, b) => (a < b ? a : b));
          if (size >= 1_000_000n) {
            const id = buyId(s, 1);
            orders.push({ side: 'buy', symbol: s, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            legs.set(s, { entry: c, peak: c, sent: 1, done: 0, phase: 'in', sold: 0, pendingBuy: id, pendingSell: null, pendingExit: null });
            cashLeft -= size;
          }
        }
        continue;
      }

      // --- holding: ladder out, trailing stop, hard stop ---
      if (!leg) {
        legs.set(s, { entry: c, peak: c, sent: BUY_TRANCHES, done: BUY_TRANCHES, phase: 'hold', sold: 0, pendingBuy: null, pendingSell: null, pendingExit: null });
        continue;
      }
      if (leg.phase === 'in' || leg.pendingExit !== null) continue;
      if (c > leg.peak) leg.peak = c;
      const up = ((c - leg.entry) * BPS) / leg.entry;
      const fromPeak = ((leg.peak - c) * BPS) / leg.peak;
      if (leg.pendingSell === null && leg.sold < LADDER_BPS.length && up >= LADDER_BPS[leg.sold]) {
        const fracDen = BigInt(LADDER_BPS.length - leg.sold + 1);
        const qty = (pos.qty / fracDen) | 0n;
        if (qty > 0n) {
          const id = sellId(s, leg.sold + 1);
          orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          leg.pendingSell = id;
        }
      } else if (up <= -STOP_BPS || fromPeak >= TRAIL_BPS) {
        const id = exitId(s);
        orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        leg.pendingExit = id;
      }
    }
    return orders;
  },
});
