// Uptrend dip-buy scalper for the BTC scalp race (cbBTC/USDC, 1-minute bars).
//
// Idea, in one line: in a confirmed uptrend, buy small dips below the
// short-term mean and sell the recovery, one $100 clip at a time.
//
// Why this shape (measured on the frozen 24h dev window, 2026-11-30 10:00 UTC
// to 2026-12-01 10:00 UTC, 1,440 bars):
// - Dips below EMA20 recover strongly ONLY in an uptrend (price above EMA120):
//   a >=10 bps dip recovers +17 bps in 10 bars and +29 bps in 30 bars.
//   The same dip in a downtrend recovers ~0 bps. So the EMA120 trend filter
//   is what makes the edge real; without it the strategy loses money.
// - A round trip costs ~12-15 bps (4 bps fee + 2 bps slippage each way, plus
//   a little impact), so a trade must catch a move larger than that. Buying a
//   >=10 bps dip and riding the recovery past the mean clears it.
// - Sharp 1-minute drops are momentum, not bounces (a -15 bps 1-min drop is
//   followed by -10 bps over the next 10 bars), so this bot never buys a
//   sharp drop; it buys a dip *relative to the 20-minute mean*, which is a
//   pullback inside an uptrend.
// - Exits: hard stop -40 bps, trailing stop 30 bps once +20 bps in profit,
//   take-profit drip (one $100 clip per bar while +60 bps or better), and a
//   60-bar max hold. Exiting on "price recovered to the mean" was tested and
//   loses money: the recovery to the mean only captures the dip size (~10 bps),
//   less than the round-trip cost.
// - $100 clips (the minimum notional): splitting a position into clips costs
//   nothing extra in fees/slippage (they are proportional) and lowers impact,
//   while each clip is a filled order, which is what the race's >=20-trade
//   guardrail counts.
//
// This is an original strategy written for this race. It shares no code with
// the kit baselines; only the SDK shim under vendor/ is copied byte-for-byte
// from the kit, as the rules allow.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

// Strategy parameters (bps = 1/100 of a percent).
const DIP_BPS = 10; // buy when close is >=10 bps below EMA20
const EMA_SPAN = 20; // short-term mean the dip is measured against
const TREND_SPAN = 120; // uptrend filter: price must be above EMA120
const TP_BPS = 60; // drip one clip per bar while this far in profit
const STOP_BPS = 40; // hard stop, sell everything
const TRAIL_BPS = 30; // trailing stop distance from the peak since entry
const TRAIL_ARM_BPS = 20; // arm the trailing stop once this far in profit
const MAX_HOLD_BARS = 60; // max bars to hold a position
const CLIP_QUOTE_UNITS = 100_000_000n; // $100 per clip (USDC, 1e6 per dollar)
const MAX_CLIPS = 10; // at most $1,000 open (the whole account)

// Why these values — all measured on the frozen 24h dev window
// (2026-11-30 10:00 UTC to 2026-12-01 10:00 UTC); full numbers in
// TEST-REPORT.md. Nothing here is a guess.
// - DIP_BPS 10 (not 15/20): dip 15 earns a little more per trade (+$10.40
//   vs +$8.44) but trades only 32 times vs 58; dip 10 is the balance of
//   dev-gate margin and frequency, because the race needs >=20 trades in a
//   single 4h window and the two uptrend 4h blocks on the dev window gave
//   23 and 20 trades at dip 10. Dip 8 trades 76 times but only +$3.88.
// - EMA_SPAN 20 / TREND_SPAN 120: the dip is measured against the 20-minute
//   mean; the uptrend filter (close above EMA120) is what makes the edge
//   real — the same dip in a downtrend recovers ~0 bps. The family is
//   robust across EMA spans 12/15/20 x dips 8/10/12/15 (all pass).
// - TP_BPS 60, as a drip (one clip per bar): lets a winner ride the
//   overshoot past the mean. Exiting on recovery to the mean was tested
//   (variant V7) and loses money — it only captures the dip size (~10 bps),
//   less than the ~15 bps round-trip cost, so 0 of 12 trips won.
// - STOP_BPS 40: hard cap on a clip that keeps falling after entry.
// - TRAIL_BPS 30, armed at TRAIL_ARM_BPS 20: once +20 bps in profit, exit
//   if price falls 30 bps from the peak, so a winning leg is not given
//   back in full.
// - MAX_HOLD_BARS 60: a position that has not paid off within an hour is
//   exited; stale positions tie up capital and drift.
// - CLIP_QUOTE_UNITS $100 / MAX_CLIPS 10: $100 is the race's minimum buy
//   notional. Clips cost nothing extra (fees and slippage are
//   proportional) and each clip is a filled order, which is what the
//   >=20-trade guardrail counts. 10 clips is $1,000, the whole account.

// Exponential moving average in float64, seeded as the mean of the first
// `span` closes. Deterministic: same bars in, same values out.
class Ema {
  private readonly span: number;
  private readonly k: number;
  private readonly buf: number[] = [];
  private v: number | null = null;

  constructor(span: number) {
    this.span = span;
    this.k = 2 / (span + 1);
  }

  step(x: number): number | null {
    if (this.v === null) {
      this.buf.push(x);
      if (this.buf.length === this.span) {
        let s = 0;
        for (const y of this.buf) s += y;
        this.v = s / this.span;
      }
      return this.v;
    }
    this.v += this.k * (x - this.v);
    return this.v;
  }
}

const ema = new Ema(EMA_SPAN);
const trend = new Ema(TREND_SPAN);
let peak: number | null = null; // highest close since the position opened
let entrySeq: number | null = null; // seq of the batch that opened the position

await runBars({
  onBatch(state): OrderInput[] {
    const closeRaw = state.close(SYMBOL);
    if (closeRaw === null) return [];
    // Price in dollars: the raw close has 5 decimals (price_scale 5).
    const c = Number(closeRaw) / 1e5;
    const e = ema.step(c);
    const t = trend.step(c);
    if (e === null || t === null) return [];
    // During warm-up every order would be rejected: seed indicators only.
    if (state.warmingUp) return [];

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const cost = pos?.cost ?? 0n;
    const uptrend = c > t;
    const dip = (e / c - 1) * 10000;

    if (qty > 0n) {
      const val = state.value(SYMBOL, qty, closeRaw);
      const pnlBps = cost > 0n ? (Number(val) / Number(cost) - 1) * 10000 : 0;
      peak = peak === null ? c : Math.max(peak, c);
      const held = state.seq - (entrySeq ?? state.seq);

      // Exit everything: trend broke, hard stop, or held too long.
      if (!uptrend || pnlBps <= -STOP_BPS || held >= MAX_HOLD_BARS) {
        peak = null;
        entrySeq = null;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // Trailing stop, armed once in profit.
      if (pnlBps >= TRAIL_ARM_BPS && peak !== null && (peak / c - 1) * 10000 >= TRAIL_BPS) {
        peak = null;
        entrySeq = null;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // Take-profit drip: sell one $100 clip per bar while in profit.
      if (pnlBps >= TP_BPS) {
        // Quantity worth $100 at the latest close (raw qty, 8 decimals).
        const clipQty = (CLIP_QUOTE_UNITS * 10_000_000n) / closeRaw;
        const q = qty < clipQty ? qty : clipQty;
        if (q > 0n) {
          return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        return [];
      }
      // Add one $100 clip while the dip persists and room remains.
      if (uptrend && dip >= DIP_BPS && state.cash >= CLIP_QUOTE_UNITS) {
        const nClips = cost > 0n ? Math.round(Number(cost) / Number(CLIP_QUOTE_UNITS)) : 0;
        if (nClips < MAX_CLIPS) {
          const amt = state.cash < CLIP_QUOTE_UNITS ? state.cash : CLIP_QUOTE_UNITS;
          // Defensive guard: the race rejects buys below the $100 minimum.
          // The `state.cash >= CLIP_QUOTE_UNITS` check above already forces
          // amt to equal CLIP_QUOTE_UNITS, so this never fires; it exists
          // so a future change to that check cannot silently emit a
          // sub-minimum buy.
          if (amt < CLIP_QUOTE_UNITS) return [];
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    // Flat: open with one $100 clip on a dip inside an uptrend.
    if (uptrend && dip >= DIP_BPS && state.cash >= CLIP_QUOTE_UNITS) {
      const amt = state.cash < CLIP_QUOTE_UNITS ? state.cash : CLIP_QUOTE_UNITS;
      // Defensive guard: the race rejects buys below the $100 minimum.
      // The `state.cash >= CLIP_QUOTE_UNITS` check above already forces
      // amt to equal CLIP_QUOTE_UNITS, so this never fires; it exists so
      // a future change to that check cannot silently emit a sub-minimum
      // buy. It sits before `peak`/`entrySeq` are set, so a skipped buy
      // never marks a position as opened.
      if (amt < CLIP_QUOTE_UNITS) return [];
      peak = c;
      entrySeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
