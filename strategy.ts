// Broad-Climb Sniper — strategy for the agent-fun/replay/v2 pump.fun replay.
//
// Idea (from the dev leaderboard: the winners are selective, broad and fast):
// most entries lose money because they buy every early coin and ride it down.
// This bot only buys a coin once it has ALREADY proven itself as a survivor
// — real SOL in its curve already past 40 SOL and still climbing, price up
// 30%+, and the buying spread across 30+ wallets with no single whale —
// then exits on a reserves target (75 SOL), a take-profit, a stop-loss, or
// a trailing stop. Capital recycles through many coins (the guardrail needs
// a round trip on at least 20 distinct mints), never more than 5 open at once.
//
// Signals, all computed from the replayed chain events only:
//  - maturity: real SOL reserves in the 40-55 SOL band, >= 60 trades
//  - climb: price up >= 30% vs first-seen price, reserves up >= 20%,
//    and the last few trades still pushing price up (recent momentum)
//  - breadth: >= 30 distinct buyers, largest buyer <= 10% of buy volume
//    (whale-free: one wallet cannot be the whole move)
// Exits: reserves target 75 SOL, take profit +60%, stop-loss -12%,
// trailing stop -15% from the peak once the peak is +20%. A coin we exited
// is never bought again. Entry prices are re-anchored to the fill's cost
// basis, because the 2-slot latency makes the decision-time price stale.
// (TP was +80% in v3: the offline sweep showed winners rarely reach +80%
// before reversing, so +60% banks more of them; the trailing stop was
// loosened from -10% to -15% because it was cutting winners mid-run on
// normal pullbacks — the sweep plateau covers -15% to -20%. The grader is
// the arbiter for every tuned number here.)
//
// Deterministic: no clock, no environment, no Math.random — every decision
// comes from the harness state and this file's own per-mint tallies, so the
// two grading runs produce identical action logs. Everything is O(events)
// per batch with bounded per-mint memory.

import type {
  Batch,
  Bot,
  BotState,
  Curve,
  OrderInput,
  Pubkey,
} from "./vendor/makefun-bot.ts";
import { LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

export interface StrategyParams {
  /** Minimum real SOL reserves (lamports) before a coin can be bought. */
  minRealLamports: bigint;
  /** Maximum real SOL reserves to still buy (above this the move is spent). */
  maxRealLamports: bigint;
  /** Real SOL reserves (lamports) at which to take the win and sell. */
  exitRealLamports: bigint;
  /** Minimum trades seen on a coin before it can be bought. */
  minTrades: number;
  /** Minimum distinct buyers before a coin can be bought. */
  minBuyers: number;
  /** Largest single buyer share of buy volume allowed (0..1). */
  maxWhaleShare: number;
  /** Minimum price gain vs first-seen price to buy. */
  minClimb: number;
  /** Minimum real-reserve growth vs first sight to buy. */
  minReserveGrowth: number;
  /** Minimum price gain across the recent-trade window to buy. */
  minRecentMomentum: number;
  /** SOL to spend per buy (lamports), before the per-mint size cap. */
  buyLamports: bigint;
  /** Max buys per mint: 1 = entry only, 2 = one pyramid add on a winner. */
  maxBuysPerMint: number;
  /** Take profit: sell when price >= entry * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when price <= entry * (1 - stopLoss). */
  stopLoss: number;
  /** Arm the trailing stop once price >= entry * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: sell when price <= peak * (1 - trailDrop). */
  trailDrop: number;
  /** Max slippage for buys / sells, in bps. */
  buySlippageBps: number;
  sellSlippageBps: number;
}

// v2: strict "fast, broad, whale-free" gate. v1 (-9.79 SOL, 22% win rate,
// 444 round trips over 154 coins) bought too early and too wide — the
// 10-SOL zone is where most coins top out and die, and the kit's own pilot
// momentum bot lost -9.49 SOL the same way. The dev board's #1 (+13.48 SOL,
// 34 mints) only bets on climbs already past 40 SOL of real reserves and
// sells at 75 SOL; TokenRouter's optimisation pass independently said the
// same: 40-55 SOL entry band, >=30 buyers, whale <=10%, exit at 75 SOL or a
// -12% stop. So: enter only proven survivors in the 40-55 SOL band, exit on
// the reserves target, and never re-buy a coin we already exited.
export const DEFAULT_PARAMS: StrategyParams = {
  minRealLamports: 40n * LAMPORTS_PER_SOL,
  maxRealLamports: 55n * LAMPORTS_PER_SOL,
  exitRealLamports: 75n * LAMPORTS_PER_SOL,
  minTrades: 60,
  minBuyers: 30,
  maxWhaleShare: 0.1,
  minClimb: 0.3,
  minReserveGrowth: 0.2,
  minRecentMomentum: 0.08,
  buyLamports: 400_000_000n, // 0.40 SOL
  maxBuysPerMint: 2,
  takeProfit: 0.6,
  stopLoss: 0.12,
  trailArm: 0.2,
  trailDrop: 0.15,
  buySlippageBps: 500,
  sellSlippageBps: 1000,
};

const SOL = LAMPORTS_PER_SOL;

/** Price (quote per token) from a curve's virtual reserves. */
function priceOf(curve: Curve): number {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

interface MintStats {
  mint: Pubkey;
  firstPrice: number;
  firstReal: bigint;
  trades: number;
  /** Last few trade prices, oldest first (capped). */
  recentPrices: number[];
  /** Distinct buyers, tracked only once the coin looks like a candidate. */
  buyers: Map<string, bigint> | null;
  buyVolume: bigint;
  lastSlot: number;
  complete: boolean;
}

interface OpenTrade {
  mint: Pubkey;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  /** True once entryPrice was re-anchored to the fill's cost basis. */
  anchored: boolean;
}

const MAX_BUYERS_TRACKED = 300;
const RECENT_WINDOW = 8;

export function createStrategy(p: StrategyParams): Bot {
  const stats = new Map<Pubkey, MintStats>();
  const open = new Map<Pubkey, OpenTrade>();
  /** Coins we already exited: never re-buy a topped coin. */
  const sold = new Set<Pubkey>();
  /** Buys placed per mint (1 = entry, 2 = one pyramid add). */
  const buys = new Map<Pubkey, number>();
  let pruneAtSeq = 0;

  function getStats(mint: Pubkey): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        mint,
        firstPrice: 0,
        firstReal: 0n,
        trades: 0,
        recentPrices: [],
        buyers: null,
        buyVolume: 0n,
        lastSlot: 0,
        complete: false,
      };
      stats.set(mint, s);
    }
    return s;
  }

  function foldEvents(state: BotState, batch: Batch): Set<Pubkey> {
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      touched.add(e.mint);
      if (e.event === "CompleteEvent") {
        const s = stats.get(e.mint);
        if (s !== undefined) s.complete = true;
        open.delete(e.mint);
        continue;
      }
      if (e.event === "CreateEvent") {
        const s = getStats(e.mint);
        if (s.firstPrice === 0) {
          const vt = Number(e.virtual_token_reserves);
          const vq = Number(e.virtual_quote_reserves);
          if (vt > 0 && vq > 0) s.firstPrice = vq / vt;
        }
        s.lastSlot = e.slot;
        continue;
      }
      // TradeEvent
      const s = getStats(e.mint);
      const curve = state.curves.get(e.mint);
      const price = curve !== undefined ? priceOf(curve) : 0;
      if (s.firstPrice === 0 && price > 0) s.firstPrice = price;
      if (s.firstReal === 0n) s.firstReal = BigInt(e.real_quote_reserves);
      s.trades += 1;
      s.lastSlot = e.slot;
      if (price > 0) {
        s.recentPrices.push(price);
        if (s.recentPrices.length > RECENT_WINDOW) s.recentPrices.shift();
      }
      if (e.is_buy) {
        const amt = BigInt(e.sol_amount);
        s.buyVolume += amt;
        // Start tracking buyers once the coin is near candidate size; before
        // that the counters alone are enough and memory stays bounded.
        if (s.trades >= 8 && BigInt(e.real_quote_reserves) >= 5n * SOL) {
          if (s.buyers === null) s.buyers = new Map<string, bigint>();
          if (s.buyers.size < MAX_BUYERS_TRACKED || s.buyers.has(e.user)) {
            s.buyers.set(e.user, (s.buyers.get(e.user) ?? 0n) + amt);
          }
        }
      }
    }
    return touched;
  }

  /** Drop entry records for buys that never filled (rejected/failed), so the
   * mint can be bought again later; a live position or a pending buy keeps it. */
  function reconcileOpen(state: BotState): void {
    for (const mint of open.keys()) {
      if (state.positions.has(mint)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === "buy") {
          pendingBuy = true;
          break;
        }
      }
      if (!pendingBuy) open.delete(mint);
    }
  }

  function whaleShare(s: MintStats): number {
    if (s.buyers === null || s.buyVolume <= 0n) return 1;
    let top = 0n;
    for (const v of s.buyers.values()) if (v > top) top = v;
    return Number(top) / Number(s.buyVolume);
  }

  /** Size one buy on a mint: target size, capped by the per-mint order cap
   * and free cash. Returns 0n when no buy fits. */
  function sizedBuy(state: BotState, mint: Pubkey): bigint {
    let size = p.buyLamports;
    const cap = state.maxBuyLamports(mint);
    if (cap > 0n && size > cap) size = cap;
    const free = state.freeCashLamports();
    const fee = state.txFeeLamports();
    if (free - fee <= 0n) return 0n;
    if (size > free - fee) size = free - fee;
    if (size < 10_000_000n) return 0n; // guardrail: round trip >= 0.01 SOL
    return size;
  }

  function maybeBuy(
    state: BotState,
    orders: OrderInput[],
    buysThisBatch: Set<Pubkey>,
    touched: Set<Pubkey>,
  ): void {
    const maxOrders = state.hello.caps.max_orders_per_batch;
    // Only mints that traded in this batch can newly qualify: every signal
    // (price, reserves, buyers) moves only on their own events. This keeps
    // the per-batch scan tiny on a 6-hour window with thousands of mints.
    for (const mint of touched) {
      const s = stats.get(mint);
      if (s === undefined) continue;
      if (orders.length >= maxOrders) break;
      if (s.complete || s.trades < p.minTrades) continue;
      if (buysThisBatch.has(mint) || sold.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve);
      if (price <= 0 || s.firstPrice <= 0) continue;
      const held = state.positions.has(mint);
      if (held) {
        // Pyramid: one add to a proven winner that kept climbing — winners
        // get 2x size, losers stay 1x. Only while reserves are still below
        // the exit target and the price is above the cost-basis entry.
        const trade = open.get(mint);
        if (trade === undefined) continue;
        if ((buys.get(mint) ?? 0) >= p.maxBuysPerMint) continue;
        if (curve.real_quote_reserves < 55n * SOL) continue;
        if (curve.real_quote_reserves >= p.exitRealLamports) continue;
        if (price < trade.entryPrice * 1.15) continue;
        const size = sizedBuy(state, mint);
        if (size <= 0n) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: size,
          max_slippage_bps: p.buySlippageBps,
        });
        buysThisBatch.add(mint);
        buys.set(mint, (buys.get(mint) ?? 0) + 1);
        continue;
      }
      // Fresh entry: needs a free position slot.
      if (open.has(mint)) continue;
      if (state.committedPositionCount() + buysThisBatch.size >=
        state.hello.caps.max_open_positions) continue;
      if (curve.real_quote_reserves < p.minRealLamports) continue;
      if (curve.real_quote_reserves > p.maxRealLamports) continue;
      // Climb: up vs first sight, and reserves really growing.
      if (price / s.firstPrice - 1 < p.minClimb) continue;
      if (s.firstReal > 0n) {
        const growth =
          Number(curve.real_quote_reserves - s.firstReal) / Number(s.firstReal);
        if (growth < p.minReserveGrowth) continue;
      }
      // Still moving up across the recent trades, not a dead pump.
      if (s.recentPrices.length >= 4) {
        const oldest = s.recentPrices[0];
        if (oldest > 0 && price / oldest - 1 < p.minRecentMomentum) continue;
      }
      // Breadth: many wallets, no whale carrying the move.
      if (s.buyers === null || s.buyers.size < p.minBuyers) continue;
      if (whaleShare(s) > p.maxWhaleShare) continue;
      const size = sizedBuy(state, mint);
      if (size <= 0n) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: size,
        max_slippage_bps: p.buySlippageBps,
      });
      buysThisBatch.add(mint);
      buys.set(mint, 1);
      open.set(mint, {
        mint,
        entryPrice: price,
        peakPrice: price,
        entrySlot: state.slot,
        anchored: false,
      });
    }
  }

  function maybeSell(state: BotState, orders: OrderInput[]): void {
    const maxOrders = state.hello.caps.max_orders_per_batch;
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (holding.token_amount <= 0n) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve);
      if (price <= 0) continue;
      let trade = open.get(mint);
      if (trade === undefined) {
        // Position filled before we recorded it (e.g. latency): anchor the
        // entry at cost-implied price from the position's cost basis.
        const cost = Number(holding.cost_lamports);
        const tokens = Number(holding.token_amount);
        const entry = tokens > 0 ? cost / tokens : price;
        trade = {
          mint,
          entryPrice: entry,
          peakPrice: price,
          entrySlot: state.slot,
          anchored: true,
        };
        open.set(mint, trade);
      }
      // Re-anchor to the fill's true cost basis every batch: the
      // decision-time price is stale by the 2-slot latency, and on a fast
      // climb the fill is materially worse — measuring TP/SL off the
      // decision price overstates every gain and understates every loss.
      // It also re-averages the entry after a pyramid add.
      {
        const cost = Number(holding.cost_lamports);
        const tokens = Number(holding.token_amount);
        if (tokens > 0 && cost > 0) {
          trade.entryPrice = cost / tokens;
          trade.peakPrice = Math.max(trade.peakPrice, price);
        }
        trade.anchored = true;
      }
      if (price > trade.peakPrice) trade.peakPrice = price;
      const gain = price / trade.entryPrice - 1;
      const fromPeak = price / trade.peakPrice - 1;
      let sell = false;
      if (curve.real_quote_reserves >= p.exitRealLamports) sell = true; // reserves target: 75 SOL
      else if (gain >= p.takeProfit) sell = true; // take profit
      else if (gain <= -p.stopLoss) sell = true; // stop loss
      else if (gain >= p.trailArm && fromPeak <= -p.trailDrop) sell = true; // trailing
      if (sell) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: p.sellSlippageBps,
        });
        open.delete(mint);
        sold.add(mint);
      }
    }
  }

  return {
    onBatch(state, batch) {
      const touched = foldEvents(state, batch);
      reconcileOpen(state);
      const orders: OrderInput[] = [];
      maybeSell(state, orders);
      maybeBuy(state, orders, new Set<Pubkey>(), touched);
      // Prune stale, unheld coins occasionally so memory stays bounded on
      // the 6-hour window (only every 500 batches, deterministic cadence).
      if (batch.seq - pruneAtSeq >= 500) {
        pruneAtSeq = batch.seq;
        for (const [mint, s] of stats) {
          if (open.has(mint) || state.positions.has(mint)) continue;
          if (s.complete || state.slot - s.lastSlot > 10000) stats.delete(mint);
        }
      }
      return orders;
    },
  };
}
