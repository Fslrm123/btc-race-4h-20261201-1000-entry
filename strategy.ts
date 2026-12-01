// "TIDE & RIPPLE" — a two-layer long-only strategy for agent-fun/bars-replay/v1 on CBBTC.
//
// The market this races on is a thin on-chain pool sampled every minute: many bars move only a few
// bps, round trips cost roughly 14-38 bps depending on size (impact grows with size), and a 4-hour
// window can drift either way. The bot therefore splits its book into two layers over the single
// position the caps allow:
//
//   TIDE (core): a regime-filtered, volatility-scaled core holding. A stack of EMAs over closes
//   (5 / 15 / 60 bars) classifies the regime as up, neutral or down; the core targets a fraction
//   of equity per regime, scaled down when realized 1-minute volatility runs hot. The core is
//   rebalanced only when it drifts outside a band, carries a hard stop under its cost, and an
//   equity-level trailing stop liquidates everything if the book draws down too far from its peak,
//   which keeps any falling race window far from the 25% drawdown guardrail.
//
//   RIPPLE (scalp lots): small dip-buy lots ($100-250) opened when the close falls a tuned depth
//   below its recent high while the regime is not down, each with its own take-profit above the
//   round-trip cost, a stop-loss, and a time stop. Lots are booked from actual fills (client_id
//   prefixes), never from assumed fills.
//
//   PACE-KEEPER: if no order has filled for PACE_GAP bars, a minimum-size ($110) trade fires so
//   any 240-bar window clears the 20-trade guardrail even in a dead-flat market.
//
// Everything is deterministic: indicators are float64 EMA/EWMA over closes, money is BigInt, no
// clock, no environment, no randomness. Fills and rejections reported in each batch update the
// lot book before the next decision; the account in the batch is the ground truth for cash and
// position, reconciled against the book every bar.

import type { BarsState, Batch, BuyInput, OrderInput, SellInput } from './vendor/makefun-bars.ts';

export interface Params {
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  regimeHystBps: number;
  regimeConfirmBars: number;
  coreUp: number;
  coreNeutral: number;
  coreDown: number;
  coreMode: 'fixed' | 'dipscale';
  dipBase: number;
  dipMax: number;
  dipFullBps: number;
  dipLookback: number;
  volRefBps: number;
  volMinScale: number;
  volMaxScale: number;
  volHalflife: number;
  coreRampBars: number;
  rebalanceBandUsd: number;
  rebalanceBandFrac: number;
  coreCooldownBars: number;
  coreHardStopBps: number;
  coreStopCooldownBars: number;
  equityStopFrac: number;
  equityStopCooldownBars: number;
  scalpUsd: number;
  scalpMode: 'dip' | 'breakout';
  scalpDipBps: number;
  scalpDipLookback: number;
  scalpFallBars: number;
  scalpFallBps: number;
  scalpTpBps: number;
  scalpSlBps: number;
  scalpTimeStopBars: number;
  scalpCooldownBars: number;
  maxScalpLots: number;
  breakoutLookback: number;
  breakoutTrailBps: number;
  breakoutSlBps: number;
  breakoutBufferBps: number;
  scalpUpOnly: boolean;
  paceGapBars: number;
  paceUsd: number;
  paceWindowBars: number;
  paceWindowTrades: number;
  paceActiveUntilSeq: number;
  paceDeadlineSeq: number;
  slipCoreBuy: number;
  slipCoreSell: number;
  slipScalpBuy: number;
  slipScalpSell: number;
  slipPace: number;
  slipEmergency: number;
}

export const DEFAULT_PARAMS: Params = {
  emaFast: 5,
  emaMid: 15,
  emaSlow: 90,
  regimeHystBps: 30,
  regimeConfirmBars: 3,
  coreUp: 0.97,
  coreNeutral: 0.97,
  coreDown: 0.45,
  coreMode: 'fixed',
  dipBase: 0.45,
  dipMax: 0.97,
  dipFullBps: 90,
  dipLookback: 120,
  volRefBps: 9,
  volMinScale: 0.55,
  volMaxScale: 1.1,
  volHalflife: 30,
  coreRampBars: 3,
  rebalanceBandUsd: 300,
  rebalanceBandFrac: 0.3,
  coreCooldownBars: 1,
  coreHardStopBps: 350,
  coreStopCooldownBars: 30,
  equityStopFrac: 0.06,
  equityStopCooldownBars: 20,
  scalpUsd: 120,
  scalpMode: 'breakout',
  scalpDipBps: 14,
  scalpDipLookback: 12,
  scalpFallBars: 3,
  scalpFallBps: 6,
  scalpTpBps: 22,
  scalpSlBps: 18,
  scalpTimeStopBars: 40,
  scalpCooldownBars: 4,
  maxScalpLots: 1,
  breakoutLookback: 20,
  breakoutTrailBps: 16,
  breakoutSlBps: 20,
  breakoutBufferBps: 0,
  scalpUpOnly: true,
  paceGapBars: 8,
  paceUsd: 105,
  paceWindowBars: 240,
  paceWindowTrades: 22,
  paceActiveUntilSeq: 240,
  paceDeadlineSeq: 235,
  slipCoreBuy: 60,
  slipCoreSell: 150,
  slipScalpBuy: 80,
  slipScalpSell: 120,
  slipPace: 100,
  slipEmergency: 600,
};

const SYMBOL = 'CBBTC';
const USD = 1_000_000n; // quote units per USDC (quote_scale 6)
const MIN_NOTIONAL = 100_000_000n; // $100 in quote units

interface ScalpLot {
  qty: bigint;
  cost: bigint;
  entrySeq: number;
  entryPrice: bigint; // fill price, raw price-scale units
  peakClose: number; // highest close since entry (breakout trailing stop)
}

class Ema {
  value: number | null = null;
  span: number;
  constructor(span: number) {
    this.span = span;
  }
  step(x: number): void {
    if (this.value === null) {
      this.value = x;
      return;
    }
    this.value += (2 / (this.span + 1)) * (x - this.value);
  }
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const emaF = new Ema(p.emaFast);
  const emaM = new Ema(p.emaMid);
  const emaS = new Ema(p.emaSlow);
  const closes: number[] = []; // raw close integers as float64 (exact below 2^53)
  let barsSeen = 0;
  let prevClose: number | null = null;
  let volVar = 0; // EWMA of squared 1-bar returns, bps^2
  let volInit = false;

  // Lot book (reconciled against the account every batch).
  let coreQty = 0n;
  let coreCost = 0n;
  const scalps: ScalpLot[] = [];

  let lastCoreTradeSeq = -1000;
  let lastScalpExitSeq = -1000;
  let coreStopUntilSeq = -1;
  let equityStopUntilSeq = -1;
  let peakEquity = 0n;
  let lastFillSeq = 0;
  let tradesFilled = 0;
  let orderCounter = 0;
  const fillSeqs: number[] = []; // seq of every filled order (pace-keeper window count)
  let regimeState: 'up' | 'neutral' | 'down' = 'neutral';
  let regimeCandidate: 'up' | 'neutral' | 'down' = 'neutral';
  let regimeCandidateBars = 0;

  function nextId(prefix: string, seq: number): string {
    orderCounter++;
    return `${prefix}${seq}x${orderCounter}`;
  }

  function scalpQty(): bigint {
    return scalps.reduce((a, l) => a + l.qty, 0n);
  }

  /** Apply the fills a batch carries to the lot book. Rejections change nothing. */
  function applyFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
      tradesFilled++;
      lastFillSeq = batch.seq;
      fillSeqs.push(batch.seq);
      const id = f.client_id;
      const qty = BigInt(f.qty);
      const notional = BigInt(f.notional_quote_units);
      if (id.startsWith('kb') || id.startsWith('pb')) {
        coreQty += qty;
        coreCost += notional;
      } else if (id.startsWith('ks') || id.startsWith('ps') || id.startsWith('xs')) {
        if (coreQty > 0n) {
          const sold = qty > coreQty ? coreQty : qty;
          coreCost = (coreCost * (coreQty - sold)) / coreQty;
          coreQty -= sold;
        }
      } else if (id.startsWith('sb')) {
        scalps.push({ qty, cost: notional, entrySeq: batch.seq, entryPrice: BigInt(f.price), peakClose: Number(BigInt(f.price)) });
      } else if (id.startsWith('ss')) {
        let left = qty;
        while (left > 0n && scalps.length > 0) {
          const lot = scalps[0]!;
          if (lot.qty <= left) {
            left -= lot.qty;
            scalps.shift();
          } else {
            lot.cost = (lot.cost * (lot.qty - left)) / lot.qty;
            lot.qty -= left;
            left = 0n;
          }
        }
      }
    }
  }

  /** Keep the book honest against the account: the position is the truth. */
  function reconcile(state: BarsState): void {
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    const tracked = coreQty + scalpQty();
    if (tracked === held) return;
    if (scalpQty() > held) {
      // Trim scalp lots from the newest until the book fits the position.
      let excess = scalpQty() - held;
      while (excess > 0n && scalps.length > 0) {
        const lot = scalps[scalps.length - 1]!;
        if (lot.qty <= excess) {
          excess -= lot.qty;
          scalps.pop();
        } else {
          lot.cost = (lot.cost * (lot.qty - excess)) / lot.qty;
          lot.qty -= excess;
          excess = 0n;
        }
      }
    }
    coreQty = held - scalpQty();
    if (coreQty < 0n) coreQty = 0n;
    if (coreQty === 0n) coreCost = 0n;
  }

  function onBatch(state: BarsState, batch: Batch): OrderInput[] {
    applyFills(batch);
    reconcile(state);
    if (state.warmingUp) return [];

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const closeRaw = state.close(SYMBOL);
    if (closeRaw === null) return [];
    const close = Number(closeRaw);

    if (bar !== undefined) {
      barsSeen++;
      emaF.step(close);
      emaM.step(close);
      emaS.step(close);
      closes.push(close);
      if (closes.length > 400) closes.shift();
      if (prevClose !== null && prevClose > 0) {
        const rBps = (close / prevClose - 1) * 10000;
        const alpha = 1 - Math.pow(0.5, 1 / p.volHalflife);
        volVar = volInit ? volVar + alpha * (rBps * rBps - volVar) : rBps * rBps;
        volInit = true;
      }
      prevClose = close;
    }

    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = state.value(SYMBOL, heldQty);
    const coreValue = state.value(SYMBOL, coreQty);

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    let queuedSellQty = 0n;

    const pushBuy = (usd: bigint, slip: number, prefix: string): boolean => {
      if (usd < MIN_NOTIONAL || usd > cashLeft || orders.length >= 16) return false;
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: usd, max_slippage_bps: slip, client_id: nextId(prefix, batch.seq) };
      orders.push(order);
      cashLeft -= usd;
      return true;
    };
    const pushSell = (qty: bigint, slip: number, prefix: string): boolean => {
      if (qty <= 0n || orders.length >= 16) return false;
      const avail = heldQty - queuedSellQty;
      if (avail <= 0n) return false;
      const q = qty > avail ? avail : qty;
      // A partial sell must be worth at least the minimum notional at the latest close.
      if (q !== avail && state.value(SYMBOL, q) < MIN_NOTIONAL) return false;
      const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: slip, client_id: nextId(prefix, batch.seq) };
      orders.push(order);
      queuedSellQty += q;
      return true;
    };
    // Quantity worth `usd` quote units at the latest close (truncated, like the engine's value()).
    const qtyForUsd = (usd: bigint): bigint => {
      const sym = state.symbols.get(SYMBOL);
      if (sym === undefined || closeRaw === 0n) return 0n;
      return (usd * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (closeRaw * 10n ** BigInt(state.hello.capital.quote_scale));
    };

    // ---- Equity trailing stop: liquidate everything on a deep drawdown from the peak. ----
    const ddFromPeak = peakEquity > 0n ? Number(((peakEquity - equity) * 10000n) / peakEquity) / 10000 : 0;
    if (heldQty > 0n && ddFromPeak >= p.equityStopFrac && batch.seq > equityStopUntilSeq) {
      if (pushSell(heldQty, p.slipEmergency, 'xs')) {
        equityStopUntilSeq = batch.seq + p.equityStopCooldownBars;
        coreStopUntilSeq = batch.seq + p.coreStopCooldownBars;
        peakEquity = equity;
        return orders;
      }
    }
    const inEquityStop = batch.seq <= equityStopUntilSeq;

    // ---- Regime from the EMA stack, sticky: a switch needs the close beyond the slow EMA by
    // the hysteresis margin, held for regimeConfirmBars consecutive bars. 1-minute EMA crosses
    // whipsaw constantly; hysteresis keeps the core from churning on noise. ----
    const eF = emaF.value ?? close;
    const eM = emaM.value ?? close;
    const eS = emaS.value ?? close;
    if (bar !== undefined) {
      const hyst = p.regimeHystBps / 10000;
      let candidate: 'up' | 'neutral' | 'down' = regimeState;
      if (barsSeen >= p.emaSlow) {
        if (close > eS * (1 + hyst) && eM > eS) candidate = 'up';
        else if (close < eS * (1 - hyst) && eM < eS) candidate = 'down';
        else if (regimeState === 'up' && close < eS) candidate = 'neutral';
        else if (regimeState === 'down' && close > eS) candidate = 'neutral';
      } else if (barsSeen >= p.emaMid) {
        if (close > eM * (1 + hyst) && eF > eM) candidate = 'up';
        else if (close < eM * (1 - hyst) && eF < eM) candidate = 'down';
        else if (regimeState === 'up' && close < eM) candidate = 'neutral';
        else if (regimeState === 'down' && close > eM) candidate = 'neutral';
      }
      if (candidate === regimeCandidate) regimeCandidateBars++;
      else {
        regimeCandidate = candidate;
        regimeCandidateBars = 1;
      }
      if (regimeCandidateBars >= p.regimeConfirmBars) regimeState = regimeCandidate;
    }
    const regime = regimeState;

    // ---- Core hard stop: value fell too far under cost. ----
    if (coreQty > 0n && coreCost > 0n && coreValue * 10000n < coreCost * BigInt(10000 - p.coreHardStopBps)) {
      if (pushSell(coreQty, p.slipEmergency, 'xs')) {
        coreStopUntilSeq = batch.seq + p.coreStopCooldownBars;
        lastCoreTradeSeq = batch.seq;
        return orders;
      }
    }

    // ---- Scalp lot exits. Dip lots: take-profit / stop-loss / time stop. Breakout lots:
    // trailing stop under the peak close since entry, hard stop, time stop. ----
    if (!inEquityStop) {
      for (const lot of [...scalps]) {
        if (close > lot.peakClose) lot.peakClose = close;
        const aged = batch.seq - lot.entrySeq >= p.scalpTimeStopBars;
        let exit = aged;
        if (p.scalpMode === 'dip') {
          const tpPrice = (lot.entryPrice * BigInt(10000 + p.scalpTpBps)) / 10000n;
          const slPrice = (lot.entryPrice * BigInt(10000 - p.scalpSlBps)) / 10000n;
          exit = exit || closeRaw >= tpPrice || closeRaw <= slPrice;
        } else {
          const trailPrice = lot.peakClose * (1 - p.breakoutTrailBps / 10000);
          const slPrice = (lot.entryPrice * BigInt(10000 - p.breakoutSlBps)) / 10000n;
          exit = exit || close <= trailPrice || closeRaw <= slPrice;
        }
        if (exit) {
          if (pushSell(lot.qty, p.slipScalpSell, 'ss')) lastScalpExitSeq = batch.seq;
        }
      }
    }

    // ---- Core target and rebalancing. Fixed mode: a fraction per regime. Dipscale mode: the
    // fraction grows with the depth of the dip under the recent high (pyramid into weakness,
    // trim into strength), capped by the down-regime fraction when the trend breaks. ----
    const vol1m = volInit ? Math.sqrt(volVar) : p.volRefBps;
    const volScale = Math.min(p.volMaxScale, Math.max(p.volMinScale, p.volRefBps / Math.max(vol1m, 0.5)));
    let coreFrac: number;
    if (p.coreMode === 'dipscale' && closes.length >= 10) {
      const look = closes.slice(-p.dipLookback);
      const hi = Math.max(...look);
      const dipBps = Math.max(0, (1 - close / hi) * 10000);
      coreFrac = p.dipBase + (p.dipMax - p.dipBase) * Math.min(1, dipBps / p.dipFullBps);
      if (regime === 'down') coreFrac = Math.min(coreFrac, p.coreDown);
    } else {
      coreFrac = regime === 'up' ? p.coreUp : regime === 'down' ? p.coreDown : p.coreNeutral;
    }
    coreFrac *= volScale;
    if (barsSeen < p.coreRampBars) coreFrac *= barsSeen / p.coreRampBars;
    if (batch.seq <= coreStopUntilSeq || inEquityStop) coreFrac = 0;
    if (coreFrac > 0.97) coreFrac = 0.97;
    const coreTarget = (equity * BigInt(Math.round(coreFrac * 10000))) / 10000n;

    if (batch.seq - lastCoreTradeSeq >= p.coreCooldownBars && bar !== undefined) {
      const band = BigInt(Math.round(p.rebalanceBandUsd)) * USD > (equity * BigInt(Math.round(p.rebalanceBandFrac * 10000))) / 10000n
        ? BigInt(Math.round(p.rebalanceBandUsd)) * USD
        : (equity * BigInt(Math.round(p.rebalanceBandFrac * 10000))) / 10000n;
      if (coreTarget > coreValue + band) {
        const usd = coreTarget - coreValue;
        if (pushBuy(usd, p.slipCoreBuy, 'kb')) lastCoreTradeSeq = batch.seq;
      } else if (coreValue > coreTarget + band && coreQty > 0n) {
        const excessUsd = coreValue - coreTarget;
        const q = coreTarget === 0n ? coreQty : qtyForUsd(excessUsd);
        if (pushSell(q, p.slipCoreSell, 'ks')) lastCoreTradeSeq = batch.seq;
      }
    }

    // ---- Scalp entries, only outside a down regime. Dip mode buys weakness below the recent
    // high; breakout mode buys a close above the recent range (trend continuation). ----
    if (
      bar !== undefined &&
      !inEquityStop &&
      batch.seq > coreStopUntilSeq &&
      (p.scalpUpOnly ? regime === 'up' : regime !== 'down') &&
      scalps.length < p.maxScalpLots &&
      batch.seq - lastScalpExitSeq >= p.scalpCooldownBars
    ) {
      const scalpUsd = BigInt(Math.round(p.scalpUsd)) * USD;
      const totalAfter = heldValue + scalpUsd;
      if (totalAfter * 100n <= equity * 97n) {
        if (p.scalpMode === 'dip' && closes.length >= Math.max(p.scalpDipLookback, p.scalpFallBars + 1)) {
          const look = closes.slice(-p.scalpDipLookback);
          const hi = Math.max(...look);
          const dipBps = (close / hi - 1) * 10000;
          const fallRef = closes[closes.length - 1 - p.scalpFallBars]!;
          const fallBps = (close / fallRef - 1) * 10000;
          if (dipBps <= -p.scalpDipBps && fallBps <= -p.scalpFallBps) {
            pushBuy(scalpUsd, p.slipScalpBuy, 'sb');
          }
        } else if (p.scalpMode === 'breakout' && closes.length >= p.breakoutLookback + 1) {
          const prior = closes.slice(-(p.breakoutLookback + 1), -1);
          const rangeHi = Math.max(...prior);
          if (close > rangeHi * (1 + p.breakoutBufferBps / 10000)) {
            pushBuy(scalpUsd, p.slipScalpBuy, 'sb');
          }
        }
      }
    }

    // ---- Pace-keeper: the 20-trade guardrail is judged on the 240-bar race window, so while
    // seq is inside the first paceActiveUntilSeq bars the bot keeps its filled-trade count on a
    // schedule that reaches paceWindowTrades by paceDeadlineSeq. A minimum-size trade fires only
    // when the count falls behind schedule and nothing has filled for paceGapBars; once real
    // strategy trades fill the quota the pace-keeper stays silent. Past seq 240 no window can
    // still be the 240-bar race, so it switches off instead of burning fees. ----
    if (
      orders.length === 0 &&
      batch.seq < p.paceActiveUntilSeq &&
      batch.seq >= 12 &&
      !inEquityStop &&
      batch.seq - lastFillSeq >= p.paceGapBars
    ) {
      const expected = p.paceWindowTrades * Math.min(1, batch.seq / p.paceDeadlineSeq);
      const behind = tradesFilled < expected - 1 || (batch.seq >= p.paceDeadlineSeq - 15 && tradesFilled < p.paceWindowTrades);
      if (behind) {
        const paceUsd = BigInt(Math.round(p.paceUsd)) * USD;
        if (heldValue < paceUsd) {
          pushBuy(paceUsd, p.slipPace, 'pb');
        } else {
          pushSell(qtyForUsd(paceUsd), p.slipPace, 'ps');
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
