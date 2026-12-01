// Fresh-launch flip bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most memecoin launches either rug or rocket in their first few slots,
// and the tape in those slots tells them apart. This bot watches every coin
// from its CreateEvent and buys a small fixed stake only in the first few
// slots, only when the launch looks organic: the creator put in a modest
// amount of their own SOL, a handful of other wallets (not a crowd, not
// nobody) bought in with them, the creator has not sold, and nobody has
// dumped yet. It then flips out fast — take-profit, stop-loss, trailing stop,
// creator sell, or a hard hold limit — and never touches the coin again.
//
// The sizing is deliberately small and the hold deliberately short: with a
// 1.25% curve fee plus a tx fee on every order, a launch trade only pays if
// it is in and out before the crowd that chases the same move arrives.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** SOL staked in one launch (single buy, no adds). */
  stakeSol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: SOL window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers before entry: window. */
  minBuyers: number;
  maxBuyers: number;
  /** Largest share of bought SOL that others may have sold before entry. */
  maxSoldShare: number;
  /** Price now over the create price: window. */
  minRunup: number;
  maxRunup: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell when close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Once peak value reaches cost * (1 + trailArm), sell below peak * (1 - trail). */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 4,
  stakeSol: 0.08,
  minRealSol: 0.3,
  maxRealSol: 30,
  minDevBuySol: 0.2,
  maxDevBuySol: 2.0,
  minBuyers: 2,
  maxBuyers: 3,
  maxSoldShare: 0.1,
  minRunup: 0.95,
  maxRunup: 3.0,
  buySlipBps: 10_000,
  takeProfit: 0.15,
  stopLoss: 0.12,
  trailArm: 0.15,
  trail: 0.1,
  maxHold: 10,
  staleSlots: 200,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Coin {
  mint: Pubkey;
  created: number;
  creator: string;
  vq0: number;
  vt0: number;
  devBuy: number;
  buyers: Set<string>;
  bought: number;
  soldByOthers: number;
  devSold: boolean;
  lastTrade: number;
  done: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            created: e.slot,
            creator: e.creator,
            vq0: Number(e.virtual_quote_reserves),
            vt0: Number(e.virtual_token_reserves),
            devBuy: 0,
            buyers: new Set(),
            bought: 0,
            soldByOthers: 0,
            devSold: false,
            lastTrade: e.slot,
            done: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTrade = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.created) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
          }
        } else if (e.event === 'CompleteEvent') {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Forget sells that have landed.
      for (const mint of [...selling]) {
        let pending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') pending = true;
        }
        if (!pending) selling.delete(mint);
      }
      // Forget positions that are gone.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint)) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { opened: now, peakValue: 0, devSoldAtOpen: coins.get(mint)?.devSold ?? false };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        const c = coins.get(mint);
        let exit = false;
        if (value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened >= p.maxHold) exit = true;
        if (!exit && c !== undefined && exitOnDevSell(c, h)) exit = true;
        if (!exit && c !== undefined && now - c.lastTrade >= p.staleSlots) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: fresh launches that look organic.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = now - c.created;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
        if (c.devBuy < p.minDevBuySol || c.devBuy > p.maxDevBuySol) continue;
        if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        if (c.bought > 0 && c.soldByOthers > c.bought * p.maxSoldShare) continue;
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        if (c.vq0 <= 0 || c.vt0 <= 0 || vt <= 0) continue;
        const runup = (vq * c.vt0) / (vt * c.vq0);
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(c.mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        c.done = true;
        open++;
      }
      return orders;
    },
  };
}

/** Exit once the creator sells after the position opened. */
function exitOnDevSell(c: Coin, h: Held): boolean {
  return c.devSold && !h.devSoldAtOpen;
}
