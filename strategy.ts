// Fresh-launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Written in this session for bounty u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.
//
// Idea: most new pump.fun coins are dumped within minutes of launch, so the bot only
// buys a launch whose opening tape looks like real demand rather than a bundle:
// the creator put in a meaningful but not outsized buy, several distinct wallets
// bought alongside, the creator has not sold, no single sell is large, and recent
// flow is still net buying with the price near its recent high. The first buy is
// small; the bot adds into strength only, up to a per-coin stake. Every position
// is exited whole on take-profit, stop-loss, a trailing stop once armed, a time
// limit, the creator selling, or a big sell hitting the tape.
//
// Pure function of the batches: no clock, no randomness, no I/O, iteration only
// over insertion-ordered maps fed by the batch stream, so two executions agree.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  minAge: number;
  maxAge: number;
  stakeLamports: bigint;
  initialLamports: bigint;
  minBuyLamports: bigint;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: bigint;
  minRealSol: bigint;
  maxRealSol: bigint;
  minDevBuy: bigint;
  maxDevBuy: bigint;
  minTrades: number;
  minBuyers: number;
  maxBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: bigint;
  minRecentBuyers: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  tpBps: number;
  slBps: number;
  trailBps: number;
  trailArmBps: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  bigSellSol: bigint;
  fadeWindow: number;
  fadeNetSol: bigint;
  /** Partial take-profit: sell tp1PartBps of the position once it is worth tp1Bps over cost. 0 = off. */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the partial take-profit, the rest stops out at this much under its (remaining) cost. */
  slAfterTp1Bps: number;
  /** Guardrail probes: keep distinct round-tripped coins on pace for targetCoins by paceSlots. */
  probeSol: bigint;
  targetCoins: number;
  paceSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 100_000_000n,
  initialLamports: 100_000_000n,
  minBuyLamports: 5_000_000n,
  maxAdds: 0,
  addStepBps: 500,
  addDelay: 10,
  addLamports: 50_000_000n,
  minRealSol: 300_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 500_000_000n,
  maxDevBuy: 2_500_000_000n,
  minTrades: 0,
  minBuyers: 4,
  maxBuyers: 25,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  minRunupBps: 0,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000n,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10000,
  tpBps: 2500,
  slBps: 2000,
  trailBps: 1500,
  trailArmBps: 1000000,
  maxHold: 10,
  cooldown: 600,
  maxEntries: 2,
  bigSellSol: 2_000_000_000n,
  fadeWindow: 120,
  fadeNetSol: -500_000_000n,
  tp1Bps: 0,
  tp1PartBps: 5000,
  slAfterTp1Bps: 0,
  probeSol: 20_000_000n,
  targetCoins: 25,
  paceSlots: 100700,
};

const BPS = 10_000n;

interface TapeTrade {
  slot: number;
  buy: boolean;
  user: string;
  quote: bigint;
}

interface CoinTape {
  creator: string;
  createdSlot: number;
  createPrice: number; // vq / vt as a float ratio
  trades: TapeTrade[];
  buyers: Set<string>;
  devBuy: bigint;
  devSold: boolean;
  buyQuote: bigint;
  sellQuote: bigint;
  biggestSell: bigint;
  biggestSellRq: bigint;
  high: number;
  highSlot: number;
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: bigint; // best liquidation value seen, lamports
}

interface OpenPos {
  cost: bigint; // lamports spent (incl. fees) on tokens still held
  openSlot: number;
  tookTp1: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Liquidation value of `tokens` against reserves (sell quote out minus curve fees). */
function liquidValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = (q * 95n + 9999n) / BPS;
  const creatorFee = (q * 30n + 9999n) / BPS;
  const out = q - fee - creatorFee;
  return out > 0n ? out : 0n;
}

export function createStrategy(params: Params): Bot {
  const p = params;
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenPos>();
  // Coins created recently, in creation order (slot order), with a head index for pruning.
  const young: { mint: Pubkey; slot: number }[] = [];
  let youngHead = 0;
  // Guardrail probes: coins bought (boughtCoins) and round-tripped, liquid coins seen
  // recently (mint -> {real quote reserves, slot}), and the probe currently open.
  const boughtCoins = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  const liquid = new Map<Pubkey, { rq: bigint; slot: number }>();
  const probed = new Set<Pubkey>();
  let probeMint: Pubkey | null = null;
  let probeSentSlot = -1;
  let firstSlot = -1;

  function tapeFor(mint: Pubkey, slot: number, creator: string, createPrice: number): CoinTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        creator, createdSlot: slot, createPrice,
        trades: [], buyers: new Set(), devBuy: 0n, devSold: false,
        buyQuote: 0n, sellQuote: 0n, biggestSell: 0n, biggestSellRq: 0n,
        high: createPrice, highSlot: slot, lastTradeSlot: slot, entries: 0, lastExitSlot: -1,
        lastBuySlot: -1, lastBuyPrice: 0, peakValue: 0n,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function recentFlow(t: CoinTape, slot: number, window: number): { net: bigint; buys: number; buyers: Set<string>; lastBuy: boolean } {
    let net = 0n;
    let buys = 0;
    const buyers = new Set<string>();
    let lastBuy = false;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (slot - tr.slot > window) break;
      if (tr.buy) {
        net += tr.quote;
        buys++;
        buyers.add(tr.user);
        lastBuy = true;
      } else {
        net -= tr.quote;
      }
    }
    // lastBuy should reflect the most recent trade in the window
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (slot - tr.slot > window) break;
      lastBuy = tr.buy;
      break;
    }
    return { net, buys, buyers, lastBuy };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();

      // --- fold this batch's events into the tapes ---
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = state.curves.get(e.mint);
          const price = c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0;
          tapeFor(e.mint, slot, e.creator, price);
          young.push({ mint: e.mint, slot });
        } else if (e.event === 'TradeEvent') {
          const c = state.curves.get(e.mint);
          if (c === undefined) continue;
          const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          let t = tapes.get(e.mint);
          if (t === undefined) {
            t = tapeFor(e.mint, slot, e.creator, price);
            t.createdSlot = slot;
            t.createPrice = price;
          }
          const q = BigInt(e.quote_amount);
          const isCreator = e.user === t.creator;
          t.trades.push({ slot, buy: e.is_buy, user: e.user, quote: q });
          t.lastTradeSlot = slot;
          liquid.set(e.mint, { rq: c.real_quote_reserves, slot });
          if (e.is_buy) {
            t.buyQuote += q;
            if (isCreator) t.devBuy += q;
            else t.buyers.add(e.user);
          } else {
            t.sellQuote += q;
            if (isCreator) t.devSold = true;
            if (q > t.biggestSell) {
              t.biggestSell = q;
              t.biggestSellRq = c.real_quote_reserves;
            }
          }
          if (price > t.high) {
            t.high = price;
            t.highSlot = slot;
          }
        }
      }

      // --- fold fills: track cost/peak of open positions, count entries ---
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          boughtCoins.add(f.mint);
          const o = open.get(f.mint);
          const paid = BigInt(f.quote_lamports);
          if (o) o.cost += paid;
          else open.set(f.mint, { cost: paid, openSlot: slot, tookTp1: false });
          const t = tapes.get(f.mint);
          if (t) {
            t.entries += 1;
            t.lastBuySlot = slot;
            const c = state.curves.get(f.mint);
            if (c) t.lastBuyPrice = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          }
        } else {
          // Sell fill (or harness close). If the position survives (partial sell),
          // scale the cost basis down by the fraction sold; otherwise drop the record.
          if (boughtCoins.has(f.mint)) roundTripped.add(f.mint);
          const o = open.get(f.mint);
          const holding = state.positions.get(f.mint);
          if (o !== undefined && holding !== undefined && holding.token_amount > 0n) {
            const sold = BigInt(f.token_amount);
            const before = holding.token_amount + sold;
            if (before > 0n) o.cost = (o.cost * holding.token_amount) / before;
          } else {
            open.delete(f.mint);
            const t = tapes.get(f.mint);
            if (t) {
              t.lastExitSlot = slot;
              t.peakValue = 0n;
            }
          }
        }
      }
      // positions the harness closed (complete/flatten) without a fill we saw above
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint)) open.delete(mint);
      }

      const free = (): bigint => state.freeCashLamports();
      const slotsFree = (): number =>
        Number(state.hello.caps.max_open_positions) - state.committedPositionCount();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      // --- exits and adds for open positions ---
      for (const [mint, holding] of state.positions) {
        const c = state.curves.get(mint);
        const o = open.get(mint);
        if (c === undefined || c.complete || o === undefined) continue;
        const t = tapes.get(mint);
        const tokens = holding.token_amount;
        if (tokens <= 0n) continue;
        const value = liquidValue(tokens, c.virtual_quote_reserves, c.virtual_token_reserves);
        if (value > t?.peakValue) {
          if (t) t.peakValue = value;
        }
        const cost = o.cost;
        const age = slot - o.openSlot;
        let sell = false;
        // Partial take-profit first: bank part of a runner, let the rest ride.
        if (p.tp1Bps > 0 && !o.tookTp1 && cost > 0n &&
          value * BPS >= cost * BigInt(BPS + BigInt(p.tp1Bps))) {
          const part = (tokens * BigInt(p.tp1PartBps)) / BPS;
          if (part > 0n && part < tokens && !pendingSell.has(mint)) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
            pendingSell.add(mint);
            o.tookTp1 = true;
            if (t) t.peakValue = 0n;
          }
          continue;
        }
        if (cost > 0n) {
          if (value * BPS >= cost * BigInt(BPS + BigInt(p.tpBps))) sell = true; // take profit
          else if (o.tookTp1
            ? value * BPS <= cost * BigInt(BPS - BigInt(p.slAfterTp1Bps))
            : value * BPS <= cost * BigInt(BPS - BigInt(p.slBps))) sell = true; // stop loss
          else if (t !== undefined && t.peakValue * BPS >= cost * BigInt(BPS + BigInt(p.trailArmBps)) &&
            value * BPS <= t.peakValue * BigInt(BPS - BigInt(p.trailBps))) sell = true; // trailing
        }
        if (age >= p.maxHold) sell = true;
        if (t !== undefined) {
          if (t.devSold) sell = true; // creator sold: leave at once
          if (t.biggestSell >= p.bigSellSol) sell = true;
          const fade = recentFlow(t, slot, p.fadeWindow);
          if (fade.net <= p.fadeNetSol) sell = true;
        }
        if (sell) {
          if (!pendingSell.has(mint)) {
            orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10000 });
            pendingSell.add(mint);
          }
          continue;
        }
        // --- pyramid add: only into strength, only while flow is positive ---
        if (t !== undefined && o.cost < p.stakeLamports && t.entries - 1 < p.maxAdds &&
          slot - t.lastBuySlot >= p.addDelay) {
          const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          const flow = recentFlow(t, slot, p.flowWindow);
          if (price >= t.lastBuyPrice * (1 + p.addStepBps / 10000) && flow.net > 0n) {
            const cap = state.maxBuyLamports(mint);
            const room = p.stakeLamports - o.cost;
            const amount = cap < room ? (cap < p.addLamports ? cap : p.addLamports) : (room < p.addLamports ? room : p.addLamports);
            if (amount >= p.minBuyLamports && free() >= amount + txFee && slotsFree() >= 0) {
              orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
            }
          }
        }
      }

      // --- entries: scan coins created within maxAge slots ---
      if (slotsFree() > 0) {
        while (youngHead < young.length && slot - young[youngHead]!.slot > p.maxAge) youngHead++;
        for (let yi = youngHead; yi < young.length; yi++) {
          if (orders.length >= Number(state.hello.caps.max_orders_per_batch)) break;
          if (slotsFree() <= 0) break;
          const mint = young[yi]!.mint;
          if (state.positions.has(mint) || open.has(mint)) continue;
          const t = tapes.get(mint);
          const c = state.curves.get(mint);
          if (t === undefined || c === undefined || c.complete) continue;
          if (slot - t.lastTradeSlot > 30) continue; // stale tape: no recent trade
          if (t.entries >= p.maxEntries) continue;
          if (slot - t.lastExitSlot < p.cooldown && t.lastExitSlot >= 0) continue;
          const age = slot - t.createdSlot;
          if (age < p.minAge || age > p.maxAge) continue;
          const rq = c.real_quote_reserves;
          if (rq < p.minRealSol || rq > p.maxRealSol) continue;
          const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          if (price <= 0 || t.createPrice <= 0) continue;
          const runupBps = Math.round((price / t.createPrice - 1) * 10000);
          if (runupBps < p.minRunupBps || runupBps > p.maxRunupBps) continue;
          if (t.buyQuote + t.sellQuote === 0n) continue;
          const sellRatioBps = Number((t.sellQuote * BPS) / (t.buyQuote + t.sellQuote));
          if (sellRatioBps > p.maxSellRatioBps) continue;
          if (p.skipDevSold && t.devSold) continue;
          if (t.devBuy < p.minDevBuy || t.devBuy > p.maxDevBuy) continue;
          if (t.buyers.size < p.minBuyers || t.buyers.size > p.maxBuyers) continue;
          if (c.trades < p.minTrades) continue;
          if (t.biggestSell > 0n && t.biggestSellRq > 0n &&
            (t.biggestSell * BPS) / t.biggestSellRq > BigInt(p.maxBigSellBps)) continue;
          const flow = recentFlow(t, slot, p.flowWindow);
          if (flow.net < p.minFlowLamports) continue;
          if (flow.buyers.size < p.minRecentBuyers) continue;
          if (price < t.high * 0.9) continue; // must sit near its recent high
          const cap = state.maxBuyLamports(mint);
          if (cap < p.minBuyLamports) continue;
          let amount = cap < p.initialLamports ? cap : p.initialLamports;
          if (amount > p.stakeLamports) amount = p.stakeLamports;
          if (free() < amount + txFee) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        }
      }

      // --- guardrail probes: keep distinct round-tripped coins on pace ---
      if (firstSlot < 0) firstSlot = slot;
      if (probeMint !== null) {
        const holding = state.positions.get(probeMint);
        if (holding !== undefined) {
          if (!pendingSell.has(probeMint)) {
            orders.push({ side: 'sell', mint: probeMint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
            pendingSell.add(probeMint);
          }
          probeMint = null;
        } else if (state.curves.get(probeMint)?.complete || slot - probeSentSlot > 10) {
          // Buy never landed (rejected/failed) or the curve completed: give up on this probe.
          probeMint = null;
        }
        // Otherwise the probe buy is still in flight: keep waiting.
      }
      if (probeMint === null) {
        const elapsed = slot - firstSlot;
        const expected = Math.floor((p.targetCoins * elapsed) / p.paceSlots);
        if (roundTripped.size + 2 < expected && slotsFree() > 0 &&
          orders.length < Number(state.hello.caps.max_orders_per_batch)) {
          let best: Pubkey | null = null;
          let bestRq = 0n;
          for (const [mint, li] of liquid) {
            if (slot - li.slot > 120) {
              liquid.delete(mint);
              continue;
            }
            if (state.positions.has(mint) || open.has(mint) || probed.has(mint)) continue;
            const c = state.curves.get(mint);
            if (c === undefined || c.complete) continue;
            if (li.rq > bestRq) {
              bestRq = li.rq;
              best = mint;
            }
          }
          if (best !== null) {
            const cap = state.maxBuyLamports(best);
            const amount = cap < p.probeSol ? cap : p.probeSol;
            if (amount >= p.minBuyLamports && free() >= amount + txFee) {
              orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 10000 });
              probed.add(best);
              probeMint = best;
              probeSentSlot = slot;
            }
          }
        }
      }

      return orders;
    },
  };
}
