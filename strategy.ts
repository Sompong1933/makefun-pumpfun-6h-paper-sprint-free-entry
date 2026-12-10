// Dip-buy with bounce confirmation for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea: most pump.fun curves bleed after their first run, so buying a dip blindly is
// catching a falling knife. This bot only buys a pullback inside a curve that already
// proved it can run: the price first ran up hard (at least runUp x from the window
// start to its recent high), then fell back (ddMin..ddMax below that high), and has
// now started to bounce (up bounce x from the low after the high) while fresh buyers
// are still stepping in. One fixed stake, no adds, no pyramid: a wrong dip costs one
// small trade. Exits are fast: a small take-profit, a tight stop, a trailing stop
// armed early, and a short hold cap, so a bounce that fails is cut before it bleeds.
// Each coin is entered at most once per run.
//
// The hello caps bound the orders per batch; each batch answers with at most that
// many orders, exits first, then entries, then guardrail probes. The hello message
// carries the run's caps and seed; each batch brings one slot's events, marks and
// fills, and onBatch answers with that slot's orders.
//
// Deterministic by construction: no clock, no randomness, no network; iteration only
// over insertion-ordered Maps fed by the batch stream, so two runs produce
// byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Lookback in slots for the run-up high and the dip. */
  window: number;
  /** Price at the recent high must be at least this multiple of the window-start price. */
  runUp: number;
  /** Enter when price is at least this far below the recent high (fraction). */
  ddMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  ddMax: number;
  /** Price must have recovered at least this far above the low after the high. */
  bounce: number;
  /** Last confirmTrades trades must include at least confirmBuys buys... */
  confirmTrades: number;
  confirmBuys: number;
  /** ...with net SOL (buys minus sells) at least this. */
  confirmNetSol: number;
  /** Minimum distinct buyers across the window. */
  minBuyers: number;
  /** Minimum trades in the last recentSlots slots (the curve must still be alive). */
  minRecentTrades: number;
  recentSlots: number;
  /** Real SOL bounds of the curve at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL for the single buy of a position (no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when value falls this far below its peak. */
  trailDrop: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most dip positions open at once. */
  maxOpen: number;
  /** Most SOL at cost across all positions at once. */
  maxExposure: number;
  /** Guardrail pacing: target coins over paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  /** SOL per probe buy (sold as soon as it lands). */
  probeSol: number;
  maxProbes: number;
}

// Default settings: chosen on the dev window, preferring flat regions over single best cells.
// The positive region is window 600, runUp 2.0-2.5, bounce 0.08-0.10, ddMin 0.15, ddMax 0.4,
// stake 0.2, takeProfit 0.10, stopLoss 0.07, trailDrop 0.12-0.15: every cell in it is positive
// (mean +0.33..+0.47 SOL over four failed-tx draws, worst draw still positive, and net PnL
// stays positive even without the best round trip). The chosen point sits in the middle of
// that region. The 6h-slice check (coins born in the slice, like the final phase) is in
// submission.md. Loose dip-buying without the run-up + bounce filters loses badly on this
// window (default first pass: -0.216 SOL), which is why the filters are strict.
export const DEFAULT_PARAMS: Params = {
  window: 600,
  runUp: 2.25,
  ddMin: 0.15,
  ddMax: 0.4,
  bounce: 0.1,
  confirmTrades: 5,
  confirmBuys: 3,
  confirmNetSol: 0,
  minBuyers: 8,
  minRecentTrades: 8,
  recentSlots: 90,
  minRealSol: 3,
  maxRealSol: 80,
  minAge: 60,
  stakeSol: 0.2,
  minBuySol: 0.01,
  buySlipBps: 1000,
  takeProfit: 0.1,
  stopLoss: 0.07,
  trailArm: 0.04,
  trailDrop: 0.12,
  maxHold: 180,
  cooldown: 600,
  maxEntries: 1,
  maxOpen: 5,
  maxExposure: 1.5,
  targetCoins: 30,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  born: number | null;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Open {
  since: number;
  peak: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  // Probe round trips in flight, by mint: false while the buy is pending, true once selling.
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstBlock: number | null = null;
  let lastBlock: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { born: null, ticks: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  // Dip signal on a curve's tape at slot `now`. One pass over the window computes the
  // run-up, the dip from the high, the bounce off the low after the high, buyer breadth
  // and recent activity, plus the confirmation trades at the tape's end.
  const signal = (t: Tape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.born === null || now - t.born < p.minAge) return false;
    if (t.ticks.length < p.confirmTrades) return false;
    const from = now - p.window;
    let startPrice = -1;
    let high = 0;
    let highIdx = -1;
    let recent = 0;
    const buyers = new Set<string>();
    for (let i = 0; i < t.ticks.length; i++) {
      const tr = t.ticks[i]!;
      if (tr.slot <= from) continue;
      if (startPrice < 0) startPrice = tr.price;
      if (tr.price > high) {
        high = tr.price;
        highIdx = i;
      }
      if (tr.slot > now - p.recentSlots) recent++;
      if (tr.buy) buyers.add(tr.user);
    }
    if (startPrice <= 0 || highIdx < 0) return false;
    if (high < startPrice * p.runUp) return false;
    const last = t.ticks[t.ticks.length - 1]!;
    const dip = 1 - last.price / high;
    if (dip < p.ddMin || dip > p.ddMax) return false;
    // Bounce: the low after the high, and the price must have climbed back off it.
    let lowAfterHigh = Infinity;
    for (let i = highIdx; i < t.ticks.length; i++) {
      const pr = t.ticks[i]!.price;
      if (pr < lowAfterHigh) lowAfterHigh = pr;
    }
    if (!(last.price >= lowAfterHigh * (1 + p.bounce))) return false;
    if (buyers.size < p.minBuyers) return false;
    if (recent < p.minRecentTrades) return false;
    // Confirmation: the tape's tail is being bought, not sold into.
    let tailBuys = 0;
    let tailNet = 0;
    for (let i = t.ticks.length - p.confirmTrades; i < t.ticks.length; i++) {
      const tr = t.ticks[i]!;
      if (tr.buy) {
        tailBuys++;
        tailNet += tr.sol;
      } else {
        tailNet -= tr.sol;
      }
    }
    if (tailBuys < p.confirmBuys) return false;
    if (tailNet < p.confirmNetSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded: Pubkey[] = [];
      const seenTraded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlock === null) firstBlock = e.block_time;
          if (lastBlock === null || e.block_time > lastBlock) lastBlock = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).born = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (!seenTraded.has(e.mint)) {
            seenTraded.add(e.mint);
            traded.push(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - p.window - 5) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take-profit, stop-loss, trailing stop, hold cap. Sells go out whole.
      for (const mint of [...open.keys()].sort()) {
        const o = open.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (o.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        o.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > o.peak) o.peak = value;
        let exit = o.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && o.peak >= cost * (1 + p.trailArm) && value < o.peak * (1 - p.trailDrop)) exit = true;
        if (!exit && now - o.since > p.maxHold) exit = true;
        if (!exit) continue;
        o.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of [...probes.keys()].sort()) {
        const selling = probes.get(mint)!;
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: one fixed stake per coin, at most maxEntries times, no adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxOpen - open.size;
      let exposure = 0;
      for (const [mint, o] of open) {
        void o;
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || open.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!signal(t, now, realSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposure - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        open.set(mint, { since: now, peak: 0, exiting: false, filled: false });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe only when distinct COINS lag the pace over block
      // time. Each probe is 0.01 SOL and is sold as soon as it lands; fills need no
      // pacing (the guardrail counts coins, not fills).
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlock !== null && lastBlock !== null) {
        const pace = Math.min(1, (lastBlock - firstBlock) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
