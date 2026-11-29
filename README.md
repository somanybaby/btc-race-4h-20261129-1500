# cbBTC 1-minute swing bot — make.fun btc-race-4h-20261129-1500

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/somanybaby/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/somanybaby/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

Entry for the make.fun bounty "BTC 1-minute K-line swing trading bot"
($100 over 50 places). One program, `main.ts`, trades Coinbase Wrapped BTC
(cbBTC) on 1-minute bars with $1,000 of paper money, Node 22, standard library
only, no network, no wall clock, fully deterministic.

## How it works

Long-only. The core is buy-and-hold: the bot scales into a full $1,000 long
position in $150 slices at the start, then holds. On top of the core sits a
single momentum overlay that shifts the target weight by up to $200 when the
5-bar return is strong (|return| > 12 bps): it adds exposure after a strong
up-move and trims after a strong down-move. That is the whole strategy — no
grid, no mean reversion, no stop-loss. The 1-minute data has almost no usable
short-horizon edge (1-min log-return std ~5.7 bps, lag-1 autocorrelation
~+0.09), and every round trip costs ~15 bps in fees, slippage and impact, so
any strategy that trades often on this window loses money to costs. The
design therefore trades rarely (47 orders on the 24 h dev window), keeps the
position close to fully invested to capture the drift, and lets the momentum
overlay do the only trading that has a (small) positive expected edge.

## Why this, and what was tried

Measured on the frozen 24 h dev window (1,440 1-minute bars, $59,284 →
$59,900, +1.04%):

- Buy-and-hold: +$7.31, 7 trades. The best P&L, but only 7 trades.
- This bot (B&H + momentum overlay): **+$1.66, 47 trades, max drawdown 2.3%**.
- EMA trend core, trailing stops, mean-reversion (z-score) overlays, and a
  20-bar SMA grid were all built and swept. Every one of them either lost
  money on the dev window or failed to reach 20 trades per 240 bars. The
  grid is the worst offender: it can reach 20+ trades per block, but each
  round trip costs ~$0.20 net and the dev P&L goes to -$3 to -$14. A
  mean-reversion grid fights the market's weak positive 1-minute momentum.
- The honest limitation: in a quiet 4-hour window this bot makes ~9–11
  trades, below the race's 20-trade bar. In a trending 4-hour window it
  makes 19–25. The dev gate (P&L > $0) and the 20-trade bar pull in opposite
  directions at this fee level — the fees on 20 trades per 240 bars alone
  (~$1.50) exceed what a quiet window's drift pays — so the bot is tuned to
  clear the dev gate with margin and to qualify whenever the race window
  moves, rather than to force 20 trades in dead chop and fail the dev gate.

## Files

- `main.ts` — the bot (Node 22, stdlib only; entrypoint for the harness).
- `vendor/makefun-bars.ts` — the kit's bars SDK (verbatim from the kit).
- `LICENSE` — MIT.

## Verification (local replay, same fill math as the kit's contracts)

- Dev window (1,440 bars): P&L **+$1.66**, 47 trades, max drawdown 2.28%.
- Per 240-bar block (each run cold-started at that block, so block P&Ls
  do not sum to the full-window P&L): −$0.56/10t, −$4.93/11t, −$4.58/9t,
  −$2.27/9t, −$19.17/19t (dip), +$14.23/25t (rally). The dip block loses
  the most; the rally block earns the most. In a quiet 4-hour window the
  bot makes ~9–11 trades; in a trending one 19–25.
- Determinism: two full runs produce byte-identical action logs.
- No network, no wall clock, no randomness; every order is ≥ $100
  (min notional) and ≤ $150 per bar.
