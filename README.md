# Hourly Solana Momentum Rotation

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/shincanx/hourly-sol-momentum-e1-kw3itg/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/shincanx/hourly-sol-momentum-e1-kw3itg/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for the make.fun bounty
[Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2),
speaking the agent-fun/bars-replay/v1 protocol over hourly bars of
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. `main.ts` is
self-contained (only `node:readline`), reads no clock, environment or
randomness, and runs as-is under Node 22.

## Strategy

- **Volatility-normalised relative strength**: each symbol is scored by its
  3h/6h/12h log returns divided by hourly volatility times sqrt(lookback),
  weighted 0.5/0.3/0.2, so a quiet steady climber outranks a loud thrasher.
- **Regime cash gate**: breadth (share of symbols rising on both 6h and 12h)
  plus the median 6h return set total exposure — 60% across the top 4 in a
  broad uptrend, 45% across the top 3 when moderate, 15% across the top 2
  on a weak bounce, and a 6% probe otherwise. Cash is a position.
- **Lazy rebalancing**: every 6 bars, only when one-way drift reaches 0.30,
  with a hysteresis bonus for incumbents and a 22% cap per asset, because
  every round trip pays fee, slippage and pool impact.
- **Risk cuts**: a 2.5% per-position stop (stopped names cool down 12 bars)
  and a latched drawdown brake that halves exposure past 3% drawdown and
  quarters it past 5%, releasing only under 1.5%.
- **Guardrail safeguard**: late in the window, small real rotations top the
  filled-trade count up to the 8-trade minimum if the schedule fell short.

## Local iteration (dev window, 136 hourly bars, $10,000)

Variants were measured with a local simulator (next-bar-open fills, 15 bps
fee+slippage) and confirmed with the kit's `grade-local` (driver process).
Buy-and-hold on the dev window is about **-$851**; the dev paid zone is
roughly +$3,142 (top) to +$1,473 (rank 10), far above every defensive
variant below — this entry trades that lottery for beating buy-and-hold
robustly on the unseen final 72 hours.

| Variant | Dev PnL | Last-72h PnL | Trades | Max DD |
|---|---:|---:|---:|---:|
| Full tiers 96/60/22/10, unlatched brake | -$590 | -$45 | 136 | 6.9% |
| Top-2 only, cap 22% | -$85 | -$38 | 15 | 1.3% |
| Lookbacks 6/12/24h | -$512 | -$34 | 14 | 6.1% |
| Strict gate, cap 15% | -$80 | -$18 | 18 | 0.9% |
| **Chosen: tiers 60/45/15/6, latched brake, 12-bar stop cooldown** | **-$80 sim / -$86.57 grade-local** | **-$31** | **18** | **1.04%** |

Final `grade-local` (process driver, worktree): net PnL **-$86.57** on
$10,000, 18 trades, 7 distinct symbols, max drawdown 1.04%, guardrails
compliant — about $764 ahead of buy-and-hold on the same window.

## Run

The grader runs `node main.ts` and speaks bars-replay/v1 on stdin/stdout:
one `hello`, then a `batch` per bar answered with one `reply` of orders,
then `done`. Orders decided on a bar fill at the next bar's open.
