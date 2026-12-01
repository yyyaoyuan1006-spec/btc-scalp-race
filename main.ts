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
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    // Flat: open with one $100 clip on a dip inside an uptrend.
    if (uptrend && dip >= DIP_BPS && state.cash >= CLIP_QUOTE_UNITS) {
      const amt = state.cash < CLIP_QUOTE_UNITS ? state.cash : CLIP_QUOTE_UNITS;
      peak = c;
      entrySeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
