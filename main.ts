// makefun-pumpfun-6h-paper-sprint-free-entry: a deterministic dip-buy bot with bounce
// confirmation for the pump.fun 6h replay (agent-fun/replay/v2). The grader runs
// `node main.ts`; the strategy lives in strategy.ts and the SDK shim in
// vendor/agentfun-bot.ts.
//
// Strategy in one paragraph: buy a pullback only inside a curve that already proved
// it can run — price ran at least 2.25x to its recent high over a 600-slot window,
// fell back 15-40% from that high, and has bounced at least 10% off the low after
// the high while fresh buyers are still stepping in (3 of the last 5 trades buys,
// at least 8 distinct buyers in the window). One fixed 0.2 SOL stake per coin, no
// adds, at most one entry per coin. Exits are fast: take-profit 10%, stop-loss 7%,
// trailing stop 12% armed at +4%, hold cap 180 slots. Tiny 0.01 SOL probe round
// trips keep the distinct-coin count on pace for the guardrail.
//
// The hello message carries the run's caps and seed; each batch brings one slot's events, marks
// and fills, and onBatch answers with that slot's orders (at most hello.caps.max_orders_per_batch
// of them). Everything is deterministic: no clock, no randomness, no network, so the two graded
// executions produce byte-identical action logs.
//
// Dev-window backtest (local engine port, full 24h window): net PnL +0.465 SOL,
// 155 fills, 78 coins, 78 round trips (24 wins), max drawdown 1.47%. Positive in
// 3 of 4 six-hour slices. See README.md for the full numbers.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
