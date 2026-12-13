// Conservative pump.fun paper-replay bot, rewritten 2026-12-13 for the
// Dec 13 free replay field. Same strategy family as our earlier
// conservative entry, re-implemented here from its parameter sheet:
// confirmed momentum only, small tranches, a hard drawdown budget,
// and cheap probe round trips to bank the distinct-coin guardrail.
//
// Why so defensive: earlier amplified sizing lost several percent on
// tapes where baseline sizing lost far less, and every round trip
// pays roughly 2.5% in curve fees plus transaction fees, so trade
// count is a cost centre. The bot therefore caps momentum buys,
// demands flow that is broad (many buyers), deep (real reserves),
// and still accelerating, and it would rather sit in cash than
// chase a move that has already exhausted itself.
//
// Everything is a pure function of the hello / batch / orders / slot
// stream: no clock, no randomness, no environment reads, so the two
// grading executions produce byte-identical order logs.
//
// Parameter summary (see STRATEGY.md for the full sheet): 0.05 SOL
// tranches, at most 0.15 SOL per coin and 0.75 SOL in total, at most
// 24 momentum buys; entries need 3 SOL net inflow over 40 slots from
// at least 10 buys by 8 distinct buyers on a curve with 15 SOL real
// reserve, price up 18-65% and within 2% of its window high, flow
// accelerating; exits are a -4% stop, a trailing stop armed at +5%
// that gives back 3.5%, half off at +12%, a 220-slot time stop,
// creator-sell and flow-fade exits; marked equity at 99% of start
// halts new momentum and 97.2% (or 3% under the peak) flattens all.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type BotState,
  type Batch,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// Flow measurement: a 40-slot window over 160 slots of retained prints.
const FLOW_WINDOW = 40;
const PRINT_RETENTION = 160;
const RECENT_WINDOW = 20;

// Momentum confirmation thresholds.
const NEED_INFLOW = 3n * SOL; // net signed quote over the window
const NEED_BUYS = 10;
const NEED_BUYERS = 8; // distinct buyer wallets
const RISE_FLOOR = 0.18; // window price rise must be real ...
const RISE_CEILING = 0.65; // ... but not already exhausted
const NEAR_HIGH = 0.98; // last price at least 98% of the window high
const NEED_ACCEL = 1.1; // newer half inflow beats older half by 10%
const NEED_RESERVE = 15n * SOL; // real quote reserve for depth

// Sizing: half-size tranches, tight per-coin and total caps.
const TRANCHE = SOL / 20n; // 0.05 SOL
const COIN_CAP = (SOL * 15n) / 100n; // 0.15 SOL
const TOTAL_CAP = (SOL * 75n) / 100n; // 0.75 SOL
const SMALLEST_BUY = SOL / 100n; // 0.01 SOL
const ADD_COOLDOWN = 45; // slots between tranches on one coin
const REENTRY_WAIT = 360; // slots before re-entering a closed coin
const MOMENTUM_BUDGET = 24; // hard cap on momentum buys, whole run
const NEW_PER_BATCH = 1;

// Exits.
const STOP = -0.04;
const TRAIL_ARM = 0.05;
const TRAIL_GIVEBACK = 0.035;
const HALF_TAKE = 0.12;
const TIME_STOP = 220; // slots
const ADD_STEP = 1.06; // pyramid only 6% above the last buy
const FADE_AFTER = 100; // slots held before flow-fade exits apply
const FADE_FLOW = -(SOL / 2n); // 20-slot net outflow that ends it

// Probes: minimum-size round trips on deep curves.
const PROBE_SIZE = SOL / 100n;
const PROBE_RESERVE = 30n * SOL;
const PROBE_GOAL = 21; // banked distinct coins, one above guardrail
const PROBES_PER_BATCH = 2;

// Drawdown budget on marked equity.
const HALT_RATIO = 0.99; // stop new momentum below 99% of start
const FLATTEN_RATIO = 0.972; // sell everything at 97.2% of start
const PEAK_DROP = 0.03; // ... or 3% below the equity peak

const BUY_BPS = 600;
const SELL_BPS = 2500;

interface Print {
  slot: number;
  flow: bigint; // signed quote lamports, buys positive
  buyer: Pubkey | null;
  price: number;
}

interface Watch {
  prints: Print[];
  lastPrice: number;
  creator: Pubkey | null;
  creatorSoldSlot: number; // -1 while the creator has not sold
}

interface PositionNote {
  openedSlot: number;
  entryPrice: number;
  peakPrice: number;
  lastBuyPrice: number;
  halfSold: boolean;
  probe: boolean;
}

const watches = new Map<Pubkey, Watch>();
const notes = new Map<Pubkey, PositionNote>();
const banked = new Set<Pubkey>();
const lastBuyAt = new Map<Pubkey, number>();
const reentryAt = new Map<Pubkey, number>();
let startingCash = 0n;
let equityPeak = 0n;
let flattening = false;
let momentumSent = 0;

function watchOf(mint: Pubkey): Watch {
  let w = watches.get(mint);
  if (!w) {
    w = { prints: [], lastPrice: 0, creator: null, creatorSoldSlot: -1 };
    watches.set(mint, w);
  }
  return w;
}

function spotPrice(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// What a sell into the curve would realise before fees. Marking at
// spot would flatter equity and delay the drawdown stop.
function liquidationValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n || tokens === 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  return (tokens * curve.virtual_quote_reserves) / (vt + tokens);
}

function markedEquity(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, holding] of state.positions) {
    total += liquidationValue(state, mint, holding.token_amount);
  }
  return total;
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function exposure(state: BotState, mint?: Pubkey): bigint {
  let total = 0n;
  for (const [m, holding] of state.positions) {
    if (mint === undefined || m === mint) total += holding.cost_lamports;
  }
  for (const p of state.pending.values()) {
    if (p.order.side !== 'buy') continue;
    if (mint === undefined || p.order.mint === mint) {
      total += BigInt(p.order.quote_lamports);
    }
  }
  return total;
}

interface FlowStats {
  inflow: bigint;
  buys: number;
  buyers: number;
  rise: number;
  nearHigh: number;
  accel: number;
  recentFlow: bigint;
}

function flowStats(w: Watch, nowSlot: number): FlowStats | null {
  const windowStart = nowSlot - FLOW_WINDOW;
  const midpoint = nowSlot - FLOW_WINDOW / 2;
  let inflow = 0n;
  let older = 0n;
  let newer = 0n;
  let recentFlow = 0n;
  let buys = 0;
  const buyers = new Set<Pubkey>();
  let firstPrice = 0;
  let high = 0;
  for (const print of w.prints) {
    if (print.slot > nowSlot - RECENT_WINDOW) recentFlow += print.flow;
    if (print.slot <= windowStart) continue;
    if (firstPrice === 0) firstPrice = print.price;
    if (print.price > high) high = print.price;
    inflow += print.flow;
    if (print.slot <= midpoint) older += print.flow;
    else newer += print.flow;
    if (print.buyer !== null) {
      buys += 1;
      buyers.add(print.buyer);
    }
  }
  if (firstPrice === 0 || high === 0 || w.lastPrice === 0) return null;
  const accel = older > 0n ? Number(newer) / Number(older) : newer > 0n ? 2 : 0;
  return {
    inflow,
    buys,
    buyers: buyers.size,
    rise: w.lastPrice / firstPrice - 1,
    nearHigh: w.lastPrice / high,
    accel,
    recentFlow,
  };
}

function confirmed(stats: FlowStats): boolean {
  return (
    stats.inflow >= NEED_INFLOW &&
    stats.buys >= NEED_BUYS &&
    stats.buyers >= NEED_BUYERS &&
    stats.rise >= RISE_FLOOR &&
    stats.rise <= RISE_CEILING &&
    stats.nearHigh >= NEAR_HIGH &&
    stats.accel >= NEED_ACCEL
  );
}

function absorbBatch(state: BotState, batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const w = watchOf(event.mint);
      w.creator = event.creator;
      const vt = BigInt(event.virtual_token_reserves);
      if (vt > 0n) w.lastPrice = Number(BigInt(event.virtual_quote_reserves)) / Number(vt);
    } else if (event.event === 'TradeEvent') {
      const w = watchOf(event.mint);
      if (w.creator === null) w.creator = event.creator;
      const vt = BigInt(event.virtual_token_reserves);
      const price =
        vt > 0n ? Number(BigInt(event.virtual_quote_reserves)) / Number(vt) : w.lastPrice;
      const quote =
        BigInt(event.quote_amount) > 0n ? BigInt(event.quote_amount) : BigInt(event.sol_amount);
      w.prints.push({
        slot: event.slot,
        flow: event.is_buy ? quote : -quote,
        buyer: event.is_buy ? event.user : null,
        price,
      });
      w.lastPrice = price;
      if (!event.is_buy && w.creator !== null && event.user === w.creator) {
        w.creatorSoldSlot = event.slot;
      }
      const cutoff = batch.slot - PRINT_RETENTION;
      while (w.prints.length > 0 && w.prints[0].slot <= cutoff) w.prints.shift();
    }
  }

  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.side !== 'buy') continue;
    if (BigInt(fill.quote_lamports) >= SMALLEST_BUY) banked.add(fill.mint);
    lastBuyAt.set(fill.mint, fill.slot);
    const price = spotPrice(state, fill.mint);
    const note = notes.get(fill.mint);
    if (note) {
      if (note.probe) note.openedSlot = fill.slot; // clock from ownership
      note.lastBuyPrice = price;
      if (price > note.peakPrice) note.peakPrice = price;
    } else {
      notes.set(fill.mint, {
        openedSlot: fill.slot,
        entryPrice: price,
        peakPrice: price,
        lastBuyPrice: price,
        halfSold: false,
        probe: false,
      });
    }
  }

  for (const mint of [...notes.keys()]) {
    const gone =
      !state.positions.has(mint) &&
      !pendingSide(state, mint, 'buy') &&
      !pendingSide(state, mint, 'sell');
    if (gone) {
      notes.delete(mint);
      reentryAt.set(mint, batch.slot + REENTRY_WAIT);
    }
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (pendingSide(state, mint, 'sell')) continue;
    const note = notes.get(mint);
    const price = spotPrice(state, mint);
    const value = liquidationValue(state, mint, holding.token_amount);
    const ret =
      holding.cost_lamports > 0n ? Number(value) / Number(holding.cost_lamports) - 1 : 0;
    const watch = watches.get(mint);
    if (note && price > note.peakPrice) note.peakPrice = price;
    const peakRet =
      note && note.entryPrice > 0 ? note.peakPrice / note.entryPrice - 1 : 0;
    const heldSlots = note ? batch.slot - note.openedSlot : 0;

    let sellAll = flattening || note?.probe === true || ret <= STOP;
    if (!sellAll && note && peakRet >= TRAIL_ARM && price <= note.peakPrice * (1 - TRAIL_GIVEBACK)) {
      sellAll = true;
    }
    if (!sellAll && note && heldSlots >= TIME_STOP) sellAll = true;
    if (!sellAll && note && watch && watch.creatorSoldSlot >= note.openedSlot) sellAll = true;
    if (!sellAll && note && heldSlots >= FADE_AFTER && ret < 0.02) {
      const stats = flowStats(watch ?? watchOf(mint), batch.slot);
      if (stats && stats.recentFlow <= FADE_FLOW) sellAll = true;
    }

    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_BPS,
      });
      continue;
    }
    if (note && !note.halfSold && ret >= HALF_TAKE) {
      const half = holding.token_amount / 2n;
      if (half > 0n) {
        note.halfSold = true;
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_BPS });
      }
    }
  }
  return orders;
}

function cappedSize(
  state: BotState,
  mint: Pubkey,
  want: bigint,
  plannedThisBatch: bigint,
): bigint {
  const caps = [
    want,
    state.maxBuyLamports(mint),
    COIN_CAP - exposure(state, mint),
    TOTAL_CAP - exposure(state) - plannedThisBatch,
    state.freeCashLamports() - plannedThisBatch - state.txFeeLamports() * 4n,
  ];
  let size = caps[0];
  for (const cap of caps) if (cap < size) size = cap;
  return size;
}

function entryOrders(state: BotState, batch: Batch, momentumAllowed: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const positionCap = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let planned = 0n;
  let openedThisBatch = 0;

  if (momentumAllowed && momentumSent < MOMENTUM_BUDGET) {
    const ranked: { mint: Pubkey; inflow: bigint }[] = [];
    for (const [mint, watch] of watches) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < NEED_RESERVE) continue;
      if (batch.slot < (reentryAt.get(mint) ?? 0)) continue;
      const stats = flowStats(watch, batch.slot);
      if (stats && confirmed(stats)) ranked.push({ mint, inflow: stats.inflow });
    }
    ranked.sort((a, b) =>
      a.inflow === b.inflow ? (a.mint < b.mint ? -1 : 1) : a.inflow > b.inflow ? -1 : 1,
    );

    for (const { mint } of ranked) {
      if (orders.length >= orderCap || momentumSent >= MOMENTUM_BUDGET) break;
      if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
      const held = state.positions.has(mint);
      const note = notes.get(mint);
      if (note?.probe) continue;
      if (!held && (committed >= positionCap || openedThisBatch >= NEW_PER_BATCH)) continue;
      if (held) {
        if (!note || note.lastBuyPrice === 0) continue;
        if (spotPrice(state, mint) < note.lastBuyPrice * ADD_STEP) continue;
        if (batch.slot - (lastBuyAt.get(mint) ?? 0) < ADD_COOLDOWN) continue;
      }
      const size = cappedSize(state, mint, TRANCHE, planned);
      if (size < SMALLEST_BUY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_BPS });
      planned += size;
      momentumSent += 1;
      if (!held) {
        committed += 1;
        openedThisBatch += 1;
      }
    }
  }

  // Probes keep the distinct-coin guardrail banked at minimum cost.
  const probeInflight = [...state.pending.values()].filter(
    (p) => p.order.side === 'buy' && !banked.has(p.order.mint),
  ).length;
  if (banked.size + probeInflight < PROBE_GOAL) {
    const deep: Pubkey[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || banked.has(mint) || state.positions.has(mint)) continue;
      if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
      if (curve.real_quote_reserves < PROBE_RESERVE) continue;
      deep.push(mint);
    }
    deep.sort();
    let probesSent = 0;
    for (const mint of deep) {
      if (probesSent >= PROBES_PER_BATCH || orders.length >= orderCap) break;
      if (committed >= positionCap) break;
      const queuedNew = orders.filter((o) => o.side === 'buy' && !banked.has(o.mint)).length;
      if (banked.size + probeInflight + queuedNew >= PROBE_GOAL) break;
      const size = cappedSize(state, mint, PROBE_SIZE, planned);
      if (size < SMALLEST_BUY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_BPS });
      planned += size;
      committed += 1;
      probesSent += 1;
      const price = spotPrice(state, mint);
      notes.set(mint, {
        openedSlot: batch.slot,
        entryPrice: price,
        peakPrice: price,
        lastBuyPrice: price,
        halfSold: true,
        probe: true,
      });
    }
  }

  return orders;
}

await runBot({
  onHello(state) {
    startingCash = BigInt(state.hello.capital.lamports);
    equityPeak = startingCash;
  },
  onBatch(state, batch) {
    absorbBatch(state, batch);
    const equity = markedEquity(state);
    if (equity > equityPeak) equityPeak = equity;
    const ratio = startingCash > 0n ? Number(equity) / Number(startingCash) : 1;
    const peakDrop = equityPeak > 0n ? 1 - Number(equity) / Number(equityPeak) : 0;
    if (ratio <= FLATTEN_RATIO || peakDrop >= PEAK_DROP) flattening = true;

    const sells = exitOrders(state, batch);
    const room = state.hello.caps.max_orders_per_batch - sells.length;
    if (room <= 0) return sells;
    const buys = flattening ? [] : entryOrders(state, batch, ratio > HALT_RATIO);
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
