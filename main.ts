// Fresh-launch sniper for the pump.fun paper sprint.
//
// Idea: the only repeatable edge on a bonding curve with 2-slot latency is
// being early on a launch that already has real money behind it but has not
// yet been crowded. So this bot watches CreateEvents, and for a few slots
// after a coin appears it scores the launch: the creator put in a sane (not
// huge) dev buy, the creator has not sold, only a couple of outside buyers
// have arrived, and the real SOL reserve is already meaningful. Coins that
// pass get a small fixed stake, capped by the harness size limit.
//
// Exits are mechanical and fast: take profit, stop loss, the creator
// selling, or a hard maximum hold measured in slots. Nothing is held hoping
// for a migration; the guardrail (>=20 coins round-tripped) is met by
// trading many small launches, with the entry bar relaxing if the bot is
// behind pace late in the window.
//
// Deterministic: decisions depend only on batch contents and slot numbers.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry bar, two tiers. Core launches (deep reserve) get the full stake;
// filler launches get a small stake and exist mainly to keep the 20-coin
// round-trip guardrail reachable inside a short final window. A dev-window
// sweep showed reserve depth is the strongest filter: launches under ~5 SOL
// of real reserve lose money after fees, launches over ~8 SOL pay.
const MAX_AGE_SLOTS = 3; // only snipe launches this fresh
const CORE_RESERVE_SOL = 8; // real SOL already in the curve, core tier
const FILLER_RESERVE_SOL = 3; // filler tier bar
const MAX_OUTSIDE_BUYERS = 2; // crowd limit at entry
const MAX_DEV_BUY_SOL = 1; // creator buy above this smells like a setup
const STAKE_SOL = 0.12;
const FILLER_STAKE_SOL = 0.025;
const FILLER_COIN_CAP = 24; // stop filler buys once this many coins bought

// Exit rules.
const TAKE_PROFIT = 0.15;
const STOP_LOSS = -0.18;
const MAX_HOLD_SLOTS = 25;

// Guardrail pacing: the final window is 6 hours (~54k slots). If the coin
// count is behind pace as slots pass, the filler bar drops in steps so the
// 20-coin minimum stays reachable even in a quiet window.
const PACE_STEPS: ReadonlyArray<readonly [number, number]> = [
  [36000, 1.2], // after ~4h, take almost any filtered launch as filler
  [18000, 2], // after ~2h
  [9000, 2.5], // after ~1h
];

interface Launch {
  bornSlot: number;
  creator: string;
  devBuySol: number;
  creatorSold: boolean;
  outsideBuyers: Set<string>;
  reserveSol: number;
  tried: boolean;
}

interface Holding {
  entrySlot: number;
  creator: string;
}

const launches = new Map<string, Launch>();
const holdings = new Map<string, Holding>();
const boughtCoins = new Set<string>();
let batchesSeen = 0;
let firstSlot = -1;

function solOf(lamports: string): number {
  return Number(BigInt(lamports)) / SOL;
}

await runBot({
  onBatch(state, batch) {
    batchesSeen += 1;
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;

    // Fold this batch's events into the launch tracker.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          bornSlot: e.slot,
          creator: e.creator,
          devBuySol: 0,
          creatorSold: false,
          outsideBuyers: new Set(),
          reserveSol: 0,
          tried: false,
        });
      } else if (e.event === 'TradeEvent') {
        const l = launches.get(e.mint);
        if (l) {
          l.reserveSol = solOf(e.real_quote_reserves);
          if (e.user === l.creator) {
            if (e.is_buy) l.devBuySol += solOf(e.quote_amount);
            else l.creatorSold = true;
          } else if (e.is_buy) {
            l.outsideBuyers.add(e.user);
          }
        }
      }
    }

    // Drop stale launches we never bought; they only cost memory.
    if (batchesSeen % 500 === 0) {
      for (const [mint, l] of launches) {
        if (slot - l.bornSlot > 200 && !holdings.has(mint)) launches.delete(mint);
      }
    }

    // Exits first: free the position slots before considering entries.
    for (const [mint, pos] of state.positions) {
      const held = holdings.get(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const markSol =
        curve.virtual_token_reserves > 0n
          ? (Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) /
            Number(curve.virtual_token_reserves) /
            SOL
          : 0;
      const costSol = Number(pos.cost_lamports) / SOL;
      const pnl = costSol > 0 ? markSol / costSol - 1 : 0;
      const launch = launches.get(mint);
      const creatorDumped = launch?.creatorSold ?? false;
      const tooOld = held !== undefined && slot - held.entrySlot > MAX_HOLD_SLOTS;
      if (pnl >= TAKE_PROFIT || pnl <= STOP_LOSS || creatorDumped || tooOld) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 5000,
        });
        holdings.delete(mint);
      }
    }

    // Entries: fresh launches that pass the rug filter. Core tier first
    // (deep reserve, full stake); filler tier only while the coin count is
    // still short of the guardrail with headroom.
    const elapsedSlots = slot - firstSlot;
    let fillerBar = FILLER_RESERVE_SOL;
    if (boughtCoins.size < 20) {
      for (const [afterSlots, bar] of PACE_STEPS) {
        if (elapsedSlots > afterSlots) {
          fillerBar = bar;
          break;
        }
      }
    }
    let committed = state.committedPositionCount();
    for (const [mint, l] of launches) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (l.tried || holdings.has(mint) || state.positions.has(mint)) continue;
      if (slot - l.bornSlot > MAX_AGE_SLOTS) continue;
      if (l.creatorSold) continue;
      if (l.devBuySol > MAX_DEV_BUY_SOL) continue;
      if (l.outsideBuyers.size > MAX_OUTSIDE_BUYERS) continue;
      const core = l.reserveSol >= CORE_RESERVE_SOL;
      if (!core && (boughtCoins.size >= FILLER_COIN_CAP || l.reserveSol < fillerBar)) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const stake = Math.min(core ? STAKE_SOL : FILLER_STAKE_SOL, capSol * 0.95);
      if (stake < 0.011) continue; // below the round-trip guardrail size
      if (Number(state.freeCashLamports()) / SOL < stake + 0.01) continue;
      l.tried = true;
      holdings.set(mint, { entrySlot: slot, creator: l.creator });
      boughtCoins.add(mint);
      committed += 1;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(stake * SOL)),
        max_slippage_bps: 3000,
      });
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
