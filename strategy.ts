// Hybrid sniper + momentum-filter bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea, in one paragraph: every new coin is watched from its CreateEvent. The bot buys a coin
// only inside a short window after creation, only once its real SOL reserve is big enough for a
// meaningful order (the 1%-of-reserve size cap), only when the creator has not sold and has not
// bundled an absurd launch buy, and only when the early tape shows momentum: the price already
// up from its first trade, net SOL flowing in over a short window, several distinct buyers. One
// buy per coin, sized to the 1%-of-reserve cap (stake target 0.40 SOL; the cap binds first on
// most dev trades, so the bot usually buys the cap). The position is then sold whole on the first of: take-profit against
// its cost basis, stop-loss, a hold-time cap, or (variant) the curve nearing completion at 85 SOL
// real reserve. When all 5 slots are committed and a fresh candidate passes the strict filter,
// the worst underwater position may be sold to free its slot (rank-based cycling, variant).
// A pacing fallback keeps the 20-coin guardrail reachable: if the count of coins traded lags the
// pace toward 30 coins in the first 6 hours, the momentum filter is dropped to a weak run-up
// threshold (the rug guards stay) until the run is back on pace.
//
// A pure function of the batches it is fed: no clock, no randomness, no I/O, iteration only over
// insertion-ordered maps fed by the batch stream, so two executions produce byte-identical
// action logs. All money math is integer lamports; price comparisons are cross-multiplied
// bigint ratios, never floats.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lamports to spend on one coin (one buy, no adds). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: at most this many lamports. */
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Trades seen before entry. */
  minTrades: number;
  /** Price now over the first-trade price, as bps (0 = filter off). */
  minRunupBps: number;
  /** Net buy flow window (slots) and what it must show (lamports, buys minus sells). */
  flowWindow: number;
  minFlowLamports: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). Sells always go out wide open. */
  buySlippageBps: number;
  /** Exit when liquidation value is this far over cost (bps). */
  tpBps: number;
  /** Exit when liquidation value is this far under cost (bps). */
  slBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Pre-exit when the curve's real SOL reserve reaches this (lamports); 0 = off. */
  preExitRq: number;
  /** Trailing stop: once value reaches cost * (1 + trailArmBps), exit on a fall of trailBps from the best value. Both huge = off. */
  trailArmBps: number;
  trailBps: number;
  /** First take-profit: sell tp1PartBps of the position once value is tp1Bps over cost. tp1Bps huge = off. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Rank-based slot cycling: sell the worst underwater position for a strict candidate. */
  cycle: boolean;
  /** Pacing: loosen the momentum filter once this many seconds have passed and the run is behind pace. */
  looseAfterSecs: number;
  /** In loose mode, keep this weaker run-up filter (bps; 0 = none). */
  looseMinRunupBps: number;
  /** Target distinct coins traded by paceHorizonSecs. */
  paceTargetCoins: number;
  /** Pacing horizon (seconds): the final window is 6h. */
  paceHorizonSecs: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 400_000_000,
  minBuyLamports: 10_000_000,
  minAge: 0,
  maxAge: 5,
  minRealSol: 500_000_000,
  maxRealSol: 60_000_000_000,
  maxDevBuy: 2_500_000_000,
  minBuyers: 5,
  minTrades: 3,
  minRunupBps: 7000,
  flowWindow: 30,
  minFlowLamports: 0,
  skipDevSold: true,
  buySlippageBps: 1000,
  tpBps: 1500,
  slBps: 1200,
  maxHold: 300,
  preExitRq: 0,
  trailArmBps: 500,
  trailBps: 1000,
  tp1Bps: 1_000_000,
  tp1PartBps: 5000,
  cycle: false,
  looseAfterSecs: 900,
  looseMinRunupBps: 1500,
  paceTargetCoins: 30,
  paceHorizonSecs: 21_600,
};

const FEE_BPS = 125n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against the first-trade price, not these. */
  firstVq: bigint;
  firstVt: bigint;
  firstSeen: boolean;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades inside the flow window (older ones pruned as new ones come). */
  recent: Tick[];
  buySent: boolean;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  /** Best liquidation value seen (for the trailing stop). */
  best: bigint;
  tookTp1: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let firstTime: number | null = null;
  let nowTime = 0;
  /** Distinct mints with at least one filled buy. */
  const traded = new Set<Pubkey>();

  function newCoin(mint: Pubkey, slot: number, creator: Pubkey): Coin {
    const c: Coin = {
      mint,
      createSlot: slot,
      creator,
      firstVq: 0n,
      firstVt: 1n,
      firstSeen: false,
      devBuy: 0n,
      trades: 0,
      buyers: new Set(),
      bought: 0n,
      soldByOthers: 0n,
      devSold: false,
      lastTradeSlot: slot,
      recent: [],
      buySent: false,
      done: false,
      complete: false,
    };
    coins.set(mint, c);
    return c;
  }

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) newCoin(e.mint, e.slot, e.creator);
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (c === undefined) c = newCoin(e.mint, e.slot, e.creator);
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        if (!c.firstSeen) {
          c.firstSeen = true;
          c.firstVq = BigInt(e.virtual_quote_reserves);
          c.firstVt = BigInt(e.virtual_token_reserves);
        }
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** Liquidation value of a position now (curve fees and one tx fee deducted), or null if unknown. */
  function positionValue(state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): bigint | null {
    let mk: { vq: bigint; vt: bigint } | undefined;
    for (const m of batch.marks) {
      if (m.mint === mint) {
        mk = { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) };
        break;
      }
    }
    if (mk === undefined) {
      const cv = state.curves.get(mint);
      if (cv === undefined) return null;
      mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
    }
    return sellValue(tokens, mk.vq, mk.vt) - state.txFeeLamports();
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const tx = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // Fills: track cost basis (tx fees paid), open/close held records, retry a buy that was
      // refused for slippage while its entry window is still open.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled') {
          traded.add(f.mint);
          if (h === undefined) held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, tookTp1: false });
        }
        if (f.side === 'buy' && f.status === 'rejected') {
          const c = coins.get(f.mint);
          if (c !== undefined) {
            // A slippage refusal is transient (the price may settle); anything else is final.
            if (f.reason === 'max_slippage') c.buySent = false;
            else c.done = true;
          }
        }
        if (f.side === 'buy' && f.status === 'failed') {
          const c = coins.get(f.mint);
          if (c !== undefined) c.done = true;
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Pacing: are we behind the run toward paceTargetCoins distinct coins by paceHorizonSecs?
      let loose = false;
      if (firstTime !== null) {
        const elapsed = nowTime - firstTime;
        if (elapsed > P.looseAfterSecs) {
          const expected = (P.paceTargetCoins * Math.min(elapsed, P.paceHorizonSecs)) / P.paceHorizonSecs;
          if (traded.size < expected - 3) loose = true;
        }
      }

      // ---- Exits first: TP / SL / hold cap / near-completion pre-exit. ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, tookTp1: false };
          held.set(mint, h);
        }
        const value = positionValue(state, batch, mint, pos.token_amount);
        if (value === null) continue;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          // First take-profit: sell part of the position, keep the rest running.
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              if (c !== undefined) c.done = true;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (P.preExitRq > 0) {
          const cv = state.curves.get(mint);
          if (cv !== undefined && cv.real_quote_reserves >= BigInt(P.preExitRq)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // ---- Entries. ----
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || c.buySent) continue;
        const age = state.slot - c.createSlot;
        if (age < P.minAge) continue;
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        // Rug guards (always on, even in loose mode).
        if (P.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        if (c.devBuy > BigInt(P.maxDevBuy)) {
          c.done = true;
          continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers) continue;
        // Momentum filter (dropped to the weaker loose threshold when the run is behind pace).
        if (!loose) {
          if (c.firstSeen) {
            const vq = curve.virtual_quote_reserves;
            const vt = curve.virtual_token_reserves;
            // runup = priceNow / priceFirst - 1, in bps, via cross-multiplication.
            const runup = (vq * c.firstVt * BPS) / (vt * c.firstVq) - BPS;
            if (runup < BigInt(P.minRunupBps)) continue;
          } else continue;
          if (flow(c, state.slot) < BigInt(P.minFlowLamports)) continue;
        } else if (P.looseMinRunupBps > 0) {
          if (!c.firstSeen) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          const runup = (vq * c.firstVt * BPS) / (vt * c.firstVq) - BPS;
          if (runup < BigInt(P.looseMinRunupBps)) continue;
        }
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        // Slot cycling: no free slot — sell the worst underwater position for this candidate.
        if (open >= maxOpen) {
          if (!P.cycle) continue;
          let worstMint: Pubkey | null = null;
          let worstRatio: bigint | null = null;
          for (const [mint, pos] of state.positions) {
            if (selling.has(mint)) continue;
            const h2 = held.get(mint);
            const v = positionValue(state, batch, mint, pos.token_amount);
            if (v === null || h2 === undefined) continue;
            const b2 = pos.cost_lamports + h2.txPaid;
            if (b2 <= 0n) continue;
            const ratio = (v * BPS) / b2;
            if (worstRatio === null || ratio < worstRatio) {
              worstRatio = ratio;
              worstMint = mint;
            }
          }
          if (worstMint === null || worstRatio === null || worstRatio >= BPS) continue;
          const pos = state.positions.get(worstMint)!;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint: worstMint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          selling.add(worstMint);
          const wc = coins.get(worstMint);
          if (wc !== undefined) wc.done = true;
          open -= 1;
        }
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.buySent = true;
        open += 1;
      }
      return orders;
    },
  };
}

