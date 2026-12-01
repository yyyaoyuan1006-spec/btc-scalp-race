# AI session transcript — BTC scalp race bot build

Bounty: BTC scalp race on 1-minute bars (make.fun, btc-race-4h-20261201-1000)
Built: 2026-12-01 evening (Beijing time), by an AI coding agent (Muse subagent)
working for GitHub user yyyaoyuan1006-spec.
Deliverable: main.ts (TypeScript, Node 22, stdlib only) + vendor/makefun-bars.ts
(kit SDK shim, vendored byte-for-byte).

## What the agent was asked to do

Build a paper-trading bot for the make.fun BTC scalp race: $100 prize, 50 paid
places, deadline Dec 2 18:00 Beijing, free entry. The bot must first pass a
dev gate (net PnL > $0 on a frozen 24 h dev window, 2026-11-30 10:00 UTC to
2026-12-01 10:00 UTC, 1,440 one-minute bars of cbBTC/USDC on Orca Whirlpool),
then race 4 h live. Race guardrails: at least 20 trades and max drawdown
at most 25%. Rules: long only, no leverage, at most 1 open position, buys
at least $100, at most 1 order per bar, orders fill at the next bar's open,
4 bps fee + 2 bps slippage + price impact. No network, no wall clock,
deterministic (two runs on the same data must produce identical orders).

## What the agent did

1. Found the bounty page and downloaded the kit. Read RULES.txt and
   competition.yaml and verified the rules above against the kit.
2. Analysed the dev window first (signal analysis, before building):
   - Dips below EMA20 in an uptrend (close above EMA120) recover strongly
     (+17 bps in 10 bars, +29 bps in 30 bars for a dip of at least 10 bps).
   - The same dip in a downtrend recovers about 0 bps.
   - Sharp 1-minute drops are momentum, not bounces (a -15 bps 1-min drop
     in an uptrend is followed by -10.5 bps over the next 10 bars).
   - EMA12/48 cross-ups are a real but lagging signal; the exit, not the
     entry, decides whether it pays.
3. Built an exact integer-arithmetic simulator of the harness (sim.py) and
   validated it against the kit grader on buy-and-hold (identical numbers).
4. Tested 25+ strategy variants in the simulator (trend-following,
   deep-dip mean reversion, hybrids, trend-ride, combined entries). Most
   lost money. The winning family: uptrend dip-buy with trailing-stop /
   take-profit-drip / max-hold exits.
5. Ported the winner to TypeScript (main.ts) and verified it with the kit's
   own grader (grade-local, 3 runs): identical results every run.

## Chosen strategy (V10)

Uptrend dip-buy, $100 clips, take-profit drip. Buy a dip of at least 10 bps
below EMA20, only when the close is above EMA120 (uptrend); $100 per bar
while the dip persists, max 10 clips ($1,000). Exits: hard stop -40 bps,
trailing stop 30 bps once +20 bps in profit, take-profit drip (sell one
$100 clip per bar while at least +60 bps in profit), max hold 60 bars, sell
everything if the trend breaks (close below EMA120). At most 1 order per
bar. max_slippage_bps 100.

## Verified results (kit grader, frozen 24 h dev window)

- Net PnL: +$8.44 (+0.8441%)
- Trades: 58 (10 round trips, 4 wins)
- Fees: $3.92
- Max drawdown: 0.75%
- Exposure: 0.109
- valid: true, no error, no rule flags
- Determinism: identical action_log_sha256 across all 3 runs;
  grader L1 check reproduced: true
- Dev gate: PASS (PnL > $0)

The dip family is robust, not a single tuned point: all 12 combinations of
EMA span (12/15/20) x dip threshold (8/10/12/15) pass the gate (+$3.88 to
+$10.40). Removing the trend filter loses money at every dip threshold.

## Honest assessment (recorded by the agent)

Dev gate: high confidence of passing. Top-50 on the race window: genuinely
uncertain, roughly a coin flip. The bot only trades in an uptrend; if the
4 h race window is a downtrend or flat it trades about 0 times and fails
the 20-trade guardrail. If it is an uptrend it makes about 20-23 trades
and its dip edge should earn a few dollars — a plausible $1-$3 place
(15th-50th pay $1 each), not a top-10 finish. Realistic race outcome:
$0 or $1-$3.

## Bugs found and fixed during the build

- A getattr-on-dict bug that made the first trend variant emit 0 trades.
- A cross-up confirmation that could never fire in the same bar as the
  cross (the gap must rise through the threshold).

## Files

- main.ts — the bot (6,510 bytes)
- vendor/makefun-bars.ts — kit SDK shim, byte-for-byte copy
  (SHA-256 9677370b...5c8, matches the kit manifest)
- TEST-REPORT.md — full per-variant table, signal analysis, lessons
