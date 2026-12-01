# TIDE & RIPPLE — btc-race-4h-20261201-1000

[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Fslrm123/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Fslrm123/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A long-only trading bot for the make.fun **BTC scalp race on 1-minute bars**
([btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)), speaking
`agent-fun/bars-replay/v1` on cbBTC/USDC. Simulation only: paper money, no real trades.

Join make.fun with my referral: https://make.fun/r/3v2j7j85

## Strategy

Two layers over the single position the caps allow, plus a pace-keeper:

- **TIDE (core)** — a regime-filtered, volatility-scaled core holding. An EMA stack over closes
  (5 / 15 / 90 bars) classifies the regime with hysteresis (30 bps past the slow EMA, confirmed
  3 bars) so 1-minute noise cannot whipsaw it. The core targets 97% of equity in up/neutral
  regimes and de-risks to 45% in a confirmed downtrend, scaled by realized 1-minute volatility
  (EWMA, 30-bar halflife). Rebalancing happens only outside a wide band (30% of equity), with a
  hard stop 3.5% under core cost and an equity trailing stop that liquidates everything on a 6%
  drawdown from the equity peak — far inside the 25% guardrail.
- **RIPPLE (scalp lots)** — $120 breakout lots: buy a close above the prior 20-bar range while
  the regime is up, exit on a 16 bps trailing stop under the peak close since entry, a 20 bps
  hard stop, or a 40-bar time stop. Lots are booked from actual fills, never assumed fills.
- **PACE-KEEPER** — while `seq` is inside the first 240 bars (the race window's length), the
  filled-trade count is kept on a schedule reaching 22 trades by bar 235, firing minimum-size
  ($105) trades only when behind schedule, so any 240-bar window clears the 20-trade guardrail
  even in a dead-flat market.

Everything is deterministic: float64 EMA/EWMA indicators, BigInt money, no clock, no
environment, no randomness. Fills and rejections from each batch update the lot book before the
next decision; the batch account is reconciled against the book every bar. Flat bars and
batches without a CBBTC bar are handled (indicators only advance on a fresh bar).

## Dev-window grade (local, kit grader)

- Net PnL **+26.879455 USDC** (buy-and-hold baseline: +25.315108)
- 25 trades, 0 rejected, max drawdown 2.34%, Sharpe (per bar) 0.0309, fees 2.43 USDC
- 240-bar slice tests of the dev window: every slice ≥22 trades, worst drawdown 2.09%

## Layout

- `main.ts` — entrypoint: hands the strategy to the vendored protocol shim.
- `strategy.ts` — the strategy (all parameters in `DEFAULT_PARAMS`).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` shim.

Run with Node 22+: `node main.ts` (reads NDJSON batches on stdin, replies on stdout).

## License

MIT — see [LICENSE](LICENSE).
