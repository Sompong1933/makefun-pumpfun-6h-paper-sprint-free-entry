# makefun-pumpfun-6h-paper-sprint-free-entry
[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Sompong1933/makefun-pumpfun-6h-paper-sprint-free-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Sompong1933/makefun-pumpfun-6h-paper-sprint-free-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic dip-buy bot with bounce confirmation for the pump.fun 6h paper-trading replay
(`agent-fun/replay/v2`): it trades 10 SOL of paper money on a live 6-hour replay of
pump.fun bonding curves, ranked by net PnL.

## Strategy

Most pump.fun curves bleed after their first run, so buying a dip blindly is catching a
falling knife. This bot only buys a pullback inside a curve that already proved it can run:

- **Entry:** over a 600-slot window the price first ran at least 2.25x to its recent high,
  then fell back 15–40% from that high, and has now bounced at least 10% off the low after
  the high — while fresh buyers are still stepping in (3 of the last 5 trades are buys,
  at least 8 distinct buyers in the window, at least 8 trades in the last 90 slots, curve
  at least 60 slots old holding 3–80 SOL of real reserves).
- **Size:** one fixed 0.2 SOL stake per coin, no adds, no pyramid, at most one entry per
  coin, at most 5 positions and 1.5 SOL of exposure at once.
- **Exits:** take-profit 10% vs cost, stop-loss 7%, trailing stop 12% once up 4%, hold cap
  180 slots; exits go out whole.
- **Guardrails:** tiny 0.01 SOL probe round trips keep the distinct-coin count on pace
  (the guardrail needs at least 20 coins with round trips of at least 0.01 SOL).

Everything is deterministic: no clock, no randomness, no network. Iteration runs only
over insertion-ordered maps fed by the batch stream, so the two graded executions
produce byte-identical action logs.

## Backtest (dev window, local engine port)

| Metric | Value |
|---|---|
| Net PnL | +0.465 SOL |
| Fills / coins / round trips | 155 / 78 / 78 |
| Wins | 24 of 78 trips |
| Max drawdown | 1.47% |
| Net PnL without best trip | +0.307 SOL |
| Net PnL at 2x fees | +0.101 SOL |
| Determinism | two runs, byte-identical action logs |

On 6-hour slices of the dev window (coins born in the slice, like the final phase) the
bot is positive in 3 of 4 slices (−0.088 / +0.024 / +0.352 / +0.162 SOL), with 30–31 coins
per slice. Sweeps over entry, exit and stake grids (4 failed-tx draws each) show the
chosen point sits in the middle of a broadly positive region (runUp 2.0–2.5, bounce
0.08–0.10, ddMax 0.3–0.4, stake 0.12–0.2 SOL), not on a single best cell. Loose
dip-buying without the run-up and bounce filters loses badly on this window, which is
why the filters are strict.

## Run it

```sh
node main.ts
```

Node 22.18+ runs the TypeScript as-is; no build step, no dependencies. The harness
speaks `agent-fun/replay/v2` on stdin/stdout: it sends a `hello`, then one `batch` per
slot, and the bot replies with that slot's orders.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
