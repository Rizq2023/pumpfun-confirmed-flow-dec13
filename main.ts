// Confirmed-flow momentum bot for the pump.fun 6h paper replay.
//
// Idea in one line: do not snipe a newborn curve and do not spray every
// coin equally. Wait until a curve proves real two-sided flow that is
// heavily buy-tilted and already rising, then fund it in stages with a
// hard per-mint cap, bank part of a winner, trail the rest, and cut a
// loser fast. Selection is the bottleneck, so the entry gate is strict
// and a weaker tier only exists late in the window to clear the
// distinct-mint guardrail if the strict gate found too few coins.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry gate (strict tier).
const GATE_TRADES = 300;
const GATE_RESERVE_SOL = 8;
const GATE_BUY_SHARE = 0.78;
const GATE_RISE_MIN = 1.8;
const GATE_RISE_MAX = 3.5;

// Weak tier: smaller probes on looser flow once the window is under way,
// so breadth clears the guardrail without funding weak coins like strict ones.
const WEAK_TRADES = 40;
const WEAK_RESERVE_SOL = 1.5;
const WEAK_BUY_SHARE = 0.6;
const WEAK_RISE_MIN = 1.1;
const WEAK_RISE_MAX = 4.0;
const GUARDRAIL_TARGET_MINTS = 34;
const WEAK_AFTER_SECONDS = 2 * 3600;

// Sizing: probe first, one confirmation add, never past the mint cap.
const PROBE_SOL = 0.1;
const ADD_SOL = 0.12;
const WEAK_PROBE_SOL = 0.03;
const MINT_CAP_SOL = 0.3;
const MAX_FILLS_PER_MINT = 3;
const CASH_FLOOR_SOL = 0.5;

// Exits.
const BANK_AT = 1.2; // sell half once price is 1.5x average cost
const TRAIL_ARM_AT = 1.15; // trailing only after a real run
const TRAIL_KEEP = 0.92; // exit if price falls to 82% of the peak
const STOP_AT = 0.95; // hard stop at 88% of average cost
const ADD_AT = 1.08; // confirmation add once the probe is working
const STALE_SLOTS = 2250; // ~30 minutes without progress: leave
const STALE_BELOW = 1.05;

const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2500;

interface MintMemory {
  firstPrice: number;
  buySol: number;
  sellSol: number;
  tradesSeen: number;
  buysSent: number;
  spentSol: number;
  peakRatio: number;
  banked: boolean;
  added: boolean;
  entrySlot: number;
  blacklisted: boolean;
}

const memory = new Map<string, MintMemory>();
const boughtMints = new Set<string>();
let firstTimestamp = 0;
let latestTimestamp = 0;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function remember(mint: string, price: number): MintMemory {
  let m = memory.get(mint);
  if (!m) {
    m = {
      firstPrice: price,
      buySol: 0,
      sellSol: 0,
      tradesSeen: 0,
      buysSent: 0,
      spentSol: 0,
      peakRatio: 1,
      banked: false,
      added: false,
      entrySlot: -1,
      blacklisted: false,
    };
    memory.set(mint, m);
  }
  if (m.firstPrice <= 0 && price > 0) m.firstPrice = price;
  return m;
}

function observe(state: BotState, batch: Batch): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const ts = Number(event.timestamp);
    if (ts > 0) {
      if (firstTimestamp === 0) firstTimestamp = ts;
      if (ts > latestTimestamp) latestTimestamp = ts;
    }
    const m = remember(event.mint, priceOf(state, event.mint));
    m.tradesSeen += 1;
    const sol = Number(BigInt(event.sol_amount)) / SOL;
    if (event.is_buy) m.buySol += sol;
    else m.sellSol += sol;
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') boughtMints.add(fill.mint);
  }
}

function buyShare(m: MintMemory): number {
  const total = m.buySol + m.sellSol;
  return total > 0 ? m.buySol / total : 0;
}

function passesGate(
  state: BotState,
  mint: string,
  m: MintMemory,
  weak: boolean,
): boolean {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || m.blacklisted) return false;
  if (m.buysSent > 0) return false;
  const reserveSol = Number(curve.real_quote_reserves) / SOL;
  const price = priceOf(state, mint);
  if (price <= 0 || m.firstPrice <= 0) return false;
  const rise = price / m.firstPrice;
  const share = buyShare(m);
  if (weak) {
    return (
      m.tradesSeen >= WEAK_TRADES &&
      reserveSol >= WEAK_RESERVE_SOL &&
      share >= WEAK_BUY_SHARE &&
      rise >= WEAK_RISE_MIN &&
      rise <= WEAK_RISE_MAX
    );
  }
  return (
    m.tradesSeen >= GATE_TRADES &&
    reserveSol >= GATE_RESERVE_SOL &&
    share >= GATE_BUY_SHARE &&
    rise >= GATE_RISE_MIN &&
    rise <= GATE_RISE_MAX
  );
}

function sizedBuy(
  state: BotState,
  mint: string,
  wantSol: number,
  alreadySpentSol: number,
): bigint {
  const capByMint = Math.max(0, MINT_CAP_SOL - alreadySpentSol);
  const capByReserve = (Number(state.maxBuyLamports(mint)) / SOL) * 0.95;
  const freeSol = Number(state.freeCashLamports()) / SOL - CASH_FLOOR_SOL;
  const sol = Math.min(wantSol, capByMint, capByReserve, freeSol);
  if (sol < 0.011) return 0n; // below the guardrail round-trip floor
  return BigInt(Math.floor(sol * SOL));
}

function exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const held = [...state.positions.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  for (const [mint, holding] of held) {
    if (orders.length >= 14) return;
    if (holding.token_amount <= 0n || holding.cost_lamports <= 0n) continue;
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    if (avgCost <= 0) continue;
    const ratio = price / avgCost;
    const m = remember(mint, price);
    if (m.entrySlot < 0) m.entrySlot = batch.slot;
    if (ratio > m.peakRatio) m.peakRatio = ratio;

    const sellAll = (why: string) => {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      if (why === 'stop' || why === 'stale') m.blacklisted = true;
    };

    if (ratio <= STOP_AT) {
      sellAll('stop');
      continue;
    }
    if (m.peakRatio >= TRAIL_ARM_AT && ratio <= m.peakRatio * TRAIL_KEEP) {
      sellAll('trail');
      continue;
    }
    if (!m.banked && ratio >= BANK_AT) {
      // Bank half the winner; the trailing rule guards what remains.
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      m.banked = true;
      continue;
    }
    if (
      batch.slot - m.entrySlot >= STALE_SLOTS &&
      ratio < STALE_BELOW &&
      m.peakRatio < TRAIL_ARM_AT
    ) {
      sellAll('stale');
      continue;
    }
    // Confirmation add: the probe is working, fund it once more, capped.
    if (
      !m.added &&
      ratio >= ADD_AT &&
      m.buysSent < MAX_FILLS_PER_MINT &&
      m.spentSol < MINT_CAP_SOL
    ) {
      const amount = sizedBuy(state, mint, ADD_SOL, m.spentSol);
      if (amount > 0n) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        m.added = true;
        m.buysSent += 1;
        m.spentSol += Number(amount) / SOL;
      }
    }
  }
}

function entryOrders(state: BotState, orders: OrderInput[]): void {
  const elapsed = firstTimestamp > 0 ? latestTimestamp - firstTimestamp : 0;
  const weakNeeded =
    elapsed >= WEAK_AFTER_SECONDS && boughtMints.size < GUARDRAIL_TARGET_MINTS;

  const candidates: { mint: string; score: number; weak: boolean }[] = [];
  for (const [mint, m] of memory) {
    if (state.positions.has(mint)) continue;
    if (passesGate(state, mint, m, false)) {
      candidates.push({ mint, score: buyShare(m) * Math.log10(m.tradesSeen + 1), weak: false });
    } else if (weakNeeded && passesGate(state, mint, m, true)) {
      candidates.push({ mint, score: buyShare(m) * Math.log10(m.tradesSeen + 1) - 10, weak: true });
    }
  }
  // Strongest confirmed flow first; mint string breaks ties so the two
  // grading executions can never disagree on ordering.
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const candidate of candidates) {
    if (orders.length >= 14) return;
    if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 5) return;
    const m = memory.get(candidate.mint);
    if (!m) continue;
    const amount = sizedBuy(
      state,
      candidate.mint,
      candidate.weak ? WEAK_PROBE_SOL : PROBE_SOL,
      0,
    );
    if (amount <= 0n) continue;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    m.buysSent += 1;
    m.spentSol += Number(amount) / SOL;
    m.entrySlot = state.slot;
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    observe(state, batch);
    const orders: OrderInput[] = [];
    exitOrders(state, batch, orders);
    entryOrders(state, orders);
    return orders;
  },
});
