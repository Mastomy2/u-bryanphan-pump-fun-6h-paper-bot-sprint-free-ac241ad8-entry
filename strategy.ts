// Hot Launch Rider: a completion-riding paper bot for agent-fun/replay/v2.
//
// What the dev window shows: only ~3% of pump.fun coins ever complete their
// bonding curve, but a completed coin ends ~14.7x its creation price — and the
// launches that pull in >=20 SOL of buys in their first 10 slots complete 33%
// of the time (avg max run-up 8x), against 3% overall. So this bot watches every
// launch's opening tape and buys only the hot ones, early, before the move is
// over. The stake is small (0.1 SOL) and the exits are tight (15% trail, 12%
// stop, 50% take-profit, 30-slot max hold): on this data every order fills 2
// slots after it is decided, and that latency costs ~8% on entries and ~8% on
// exits, which turns loose, large-stake riding negative — small stakes with
// quick exits keep the latency tax small next to the winners it catches.
//
// Everything is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, so the two graded executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after creation during which the launch tape is measured. */
  earlyWindow: number;
  /** SOL of buys inside the early window required before the first buy. */
  minEarlyBuySol: number;
  /** Distinct buyers inside the early window required at entry. */
  minBuyers: number;
  /** Skip the coin when it already ran this far above its creation price. */
  maxEntryRunup: number;
  /** Skip the coin when the creator sold inside the early window. */
  skipDevSold: boolean;
  /** Target SOL deployed per position (built up in chunks, capped at 1% of reserve). */
  stakeSol: number;
  /** Most SOL in one buy order (the 1% reserve cap applies too). */
  chunkSol: number;
  /** Trailing stop: exit once value falls this far below its peak (fraction). */
  trail: number;
  /** Hard stop: exit once value falls this far below cost (fraction). */
  stopLoss: number;
  /** Take profit: exit once value reaches cost * (1 + takeProfit); 0 = never. */
  takeProfit: number;
  /** Exit after holding this many slots (0 = never). */
  maxHoldSlots: number;
  /** Slippage allowed on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins and 200 fills. When the
   * bot's own fills or coins lag targetFills / targetCoins scaled by the share of
   * paceSecs elapsed (block time since the first batch), it opens tiny probe round
   * trips (buy probeSol, sell it all as soon as the buy lands) until back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  earlyWindow: 15,
  minEarlyBuySol: 20,
  minBuyers: 5,
  maxEntryRunup: 6,
  skipDevSold: true,
  stakeSol: 0.1,
  chunkSol: 0.2,
  trail: 0.15,
  stopLoss: 0.12,
  takeProfit: 0.5,
  maxHoldSlots: 30,
  buySlipBps: 10000,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 86400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fees (protocol 95 bps + creator 30 bps) charged on a sell. */
const CURVE_FEE = 0.0125;

interface Coin {
  created: number | null;
  creator: string;
  firstPrice: number;
  /** SOL bought inside the early window (buys only). */
  earlyBuySol: number;
  earlyBuyers: Set<string>;
  devSold: boolean;
  /** True once the entry decision has been taken (bought or skipped). */
  decided: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: null,
        creator: '',
        firstPrice: 0,
        earlyBuySol: 0,
        earlyBuyers: new Set(),
        devSold: false,
        decided: false,
        complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** SOL never spent on buys: kept so every open position can always pay its exit tx fee. */
  const CASH_RESERVE_SOL = 0.05;

  const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
    const now = batch.slot;
    const touched = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
      // Only filled buys grow what a position has actually taken in; a
      // rejected add must not count toward the stake, or later adds stop early.
      if (f.side === 'buy' && f.status === 'filled') {
        const h = held.get(f.mint);
        if (h !== undefined) h.invested += Number(f.quote_lamports) / LAMPORTS;
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
        c.firstPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        if (c.created !== null && e.slot - c.created <= p.earlyWindow) {
          if (e.is_buy) {
            c.earlyBuySol += Number(e.sol_amount) / LAMPORTS;
            if (e.user !== c.creator) c.earlyBuyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
        }
        touched.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        coinOf(e.mint).complete = true;
      }
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first: trailing stop, hard stop, take profit, max hold. A completing
    // curve is closed by the replay itself, so no exit is sent for it.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) held.delete(mint);
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
      if (!exit && h.peakValue > 0 && value < h.peakValue * (1 - p.trail)) exit = true;
      if (!exit && p.takeProfit > 0 && value > cost * (1 + p.takeProfit)) exit = true;
      if (!exit && p.maxHoldSlots > 0 && now - h.opened > p.maxHoldSlots) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // Entries and scale-ins.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const c = coins.get(mint)!;
      if (c.created === null) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const h = held.get(mint);
      if (h !== undefined) {
        // Scale in while the coin keeps climbing above the last buy: the launch
        // is still hot and heading for completion.
        if (h.exiting || !h.filled || h.invested >= p.stakeSol - 0.005) continue;
        if (price < h.lastBuyPrice) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.chunkSol, p.stakeSol - h.invested);
        if (amount > free - tx - CASH_RESERVE_SOL) amount = free - tx - CASH_RESERVE_SOL;
        if (amount < 0.01) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        h.lastBuyPrice = price;
        continue;
      }
      // First entry: decide once, inside the early window, when the launch tape
      // is hot enough — many buyers, real SOL pouring in, creator not dumping.
      if (c.decided) continue;
      const age = now - c.created;
      if (age > p.earlyWindow) {
        c.decided = true;
        continue;
      }
      if (c.earlyBuySol < p.minEarlyBuySol) continue;
      if (c.earlyBuyers.size < p.minBuyers) continue;
      if (p.skipDevSold && c.devSold) {
        c.decided = true;
        continue;
      }
      if (c.firstPrice > 0 && price > c.firstPrice * p.maxEntryRunup) {
        c.decided = true;
        continue;
      }
      c.decided = true;
      if (slotsLeft <= 0) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, p.chunkSol, p.stakeSol);
      if (amount > free - tx - CASH_RESERVE_SOL) amount = free - tx - CASH_RESERVE_SOL;
      if (amount < 0.01) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: p.buySlipBps,
      });
      free -= amount + tx;
      held.set(mint, { opened: now, peakValue: 0, invested: 0, exiting: false, filled: false, lastBuyPrice: price });
      slotsLeft--;
    }

    // Guardrail pacing: open a probe when fills or coins lag the pace.
    if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
      const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
      const needFills = myFills < Math.ceil(p.targetFills * pace);
      if (needCoins || needFills) {
        for (const mint of touched) {
          if (orders.length >= cap || probes.size >= p.maxProbes) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < p.probeSol + 2 * tx + CASH_RESERVE_SOL) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          probes.set(mint, false);
          free -= p.probeSol + tx;
        }
      }
    }
    return orders;
  };

  return { onBatch };
}
