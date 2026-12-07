# STRATEGY.md — BTC Ledger bot (muse002 / acct_02)

## Idea in one line

Trade rarely, only on a strong confirmed uptrend, size 40% of holdings per
entry, and cut every position fast when the trend breaks — because the score is
final BTC × (1 − worst drawdown), a 0.3% fee per trade and a deep drawdown
hurt far more than a missed wiggle helps.

## Signals (per asset: ETH, SOL, RAY, quoted in BTC)

All indicators run on the log of the candle close (exact integer pBTC prices
are compared as `BigInt` for the ledger; indicator math is float log-price,
fully deterministic — no randomness anywhere).

- **Trend:** fast EMA (span 6 candles = 90 min) vs slow EMA (span 24 candles
  = 6 h) of log close.
- **Momentum:** log-return over the last 12 candles (3 h).
- **Buy** 40% of total holdings when all of these hold:
  - fast EMA sits above slow EMA by more than 0.003 log points,
  - 12-candle momentum is above +1.8%,
  - the asset is not currently held, not inside its 2-hour post-sell cooldown,
  - the portfolio is not inside the drawdown-guard cooldown,
  - total exposure across all positions is below 85% of holdings,
  - the BTC balance can actually pay for the buy (checked against the bot's
    own ledger, net of buys still waiting to fill),
  - the step is not past 272 (orders decided near the end never fill).
- **Sell 100% of the position** when any of these fires:
  - 12-candle momentum falls below −1.2%,
  - the position's value falls below 97% of its peak since entry (trailing
    stop, 3%),
  - the portfolio drawdown guard fires (see below).

No exit on a bare EMA cross-down: in a slow grind the momentum and trailing
stop do the exiting with fewer whipsaw trades.

## Drawdown protection

- The bot keeps its own ledger (BTC balance + quantities per asset, pending
  orders, fills at the next candle's open with the 0.3% fee), mirroring the
  replay rules exactly, so it always knows its estimated total holdings E and
  the peak E so far.
- If E falls below 97% of peak E, the guard fires: sell every position
  immediately and pause all new buys for 24 steps (6 hours).

## Why this shape

- The practice window (1–4 Dec 2026) showed the naive candle-momentum
  baseline flipping ~440 times and finishing at ~0.62 BTC: the 0.3% fee per
  trade eats any edge from 15-minute noise (per-candle volatility is only
  ~0.3–0.45%). So the entry bar is deliberately high (+1.8% over 3 h) and the
  bot trades a handful of times per window, not hundreds.
- Sizing 40% (not 100%) keeps a cash buffer so one bad entry cannot sink the
  portfolio, and the 85% exposure cap leaves room to exit without forced
  selling.
- Everything is trend/momentum + drawdown control. The thresholds were picked
  on the practice window (the one sample we have), so they may not transfer —
  the bar is deliberately high and the trade count low to limit how much damage
  a mis-tuned threshold can do on unseen data.

## Practice-window result (grade-local, `--driver process`)

- Score **1.0364 BTC** (final 1.0544 BTC, worst drawdown 1.71%, 4 trades,
  0.0074 BTC fees) — vs the momentum baseline's 0.6209 BTC on the same window.
- Robustness checks on sub-windows of the same data: flat first two days
  0.9930 (2 trades, 0.71% drawdown), rally day 1.0363 — the bot loses little
  when there is no trend and captures most of it when there is one.
- Two consecutive grade-local runs give the identical score (deterministic).
