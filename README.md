# kairn-free-solana-tidy

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/gateof21th/kairn-free-solana-tidy/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/gateof21th/kairn-free-solana-tidy/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Regime-aware cross-sectional momentum bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`, TypeScript, no dependencies beyond the vendored SDK).

## Strategy

- **History first:** wait 6 hourly bars, then enter in tranches (40% / 70% / 100%
  of target weight at bars 6 / 10 / 14) to spread entry-timing risk; rebalance
  every 24 bars after that.
- **Score:** volatility-normalised momentum — log returns over 3h/6h/12h
  (weights 0.5/0.3/0.2) divided by trailing hourly volatility scaled by
  sqrt(lookback), favouring steady trends over one-bar spikes. Hourly
  volatility is floored at 0.2% so a dead-flat (stale/halted) symbol cannot
  top the ranking on a trivial drift divided by near-zero vol.
- **Regime filter:** if the median symbol's score is clearly positive
  (> 0.15, a broad uptrend rather than noise), hold the top 4 symbols at
  ~24.2% each (near fully invested under the 25% weight cap). Otherwise hold
  the top 4 at only 10% each and keep ~60% in cash — in a flat or falling
  tape cash is what beats buy-and-hold, while the small long book still
  participates if the tape turns.
- **Hysteresis:** a held symbol still ranked in the top 6 is kept instead of
  churned; 10bps fees each way punish needless rotation.
- **Disaster guard:** exit to cash if equity falls 18% from its peak,
  protecting the 25% max-drawdown guardrail.
- Sells settle before dependent buys (next batch), resizes only on >0.2%
  equity drift, 500bps slippage bound, fully deterministic (no clock, no
  randomness, no lookahead — orders fill at the next bar's open).

Parameters were tuned on the dev window with rolling cold-start 72h windows
(the final window's shape) plus a sign-mirrored copy of the dev data as an
uptrend robustness check, preferring parameter neighbourhoods that were stable
across both rather than the single best dev number.

## Dev results (kit `grade-local`, process driver)

Dev window is a broad downtrend (all 7 symbols down 3–15%):

| | Net PnL | Trades | Max drawdown |
|---|---|---|---|
| This bot | **-656.60 USDC** (-6.57%) | 30 over 6 symbols | 10.76% |
| Buy-and-hold baseline | -869.34 USDC (-8.69%) | 7 | 10.92% |

Margin over buy-and-hold on dev: **+212.74 USDC**, guardrails met
(min trades, drawdown), 0 rejected orders, reproduced byte-for-byte on regrade.

## Layout

- `main.ts` — the strategy (entrypoint, Node 22+)
- `vendor/makefun-bars.ts` — vendored bars-replay SDK from the competition kit
- `.makefun/owner.json` — ownership claim file
- `LICENSE` — MIT
