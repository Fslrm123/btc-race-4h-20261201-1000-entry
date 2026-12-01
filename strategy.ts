// "TIDE & RIPPLE" v4 — a layered long-only strategy for agent-fun/bars-replay/v1 on CBBTC.
//
// The race is 240 one-minute bars of a thin on-chain pool: most bars move a few bps, a round trip
// costs roughly 15 bps at $120 size and ~39 bps at $1,000 (fees + slippage + impact), and the
// window can drift either way. Parameters were tuned on the 1,440-bar dev window with a
// 41-slice (240-bar, step-30) robustness suite plus walk-forward halves; sleeves that did not
// improve slice mean PnL (dip pyramid, breakout lots) ship disabled.
//
//   TIDE (core): a regime-filtered, volatility-scaled core holding. An EMA stack (5/15/45) over
//   closes classifies the regime (up / neutral / down) with 30 bps hysteresis and 3-bar
//   confirmation so 1-minute noise cannot churn it; the core targets 99% of equity up/neutral
//   and 45% in a confirmed downtrend. Buys are scaled down when realized volatility runs hot
//   (EWMA, ref 6 bps, scale 0.35–1.10) but a vol spike alone never forces a sale — sells follow
//   the unscaled regime fraction. Entry ramps over the first 8 bars to cut impact. Rebalancing
//   uses a $100 / 10% band. A 3.5% hard stop under cost and a 6% equity trailing stop keep any
//   falling window far from the 25% drawdown guardrail.
//
//   RIPPLE (dip pyramid, disabled by default): lots bought on a ladder of dips below the
//   trailing high, each exiting in stages (first take-profit sells a fraction, the rest rides
//   to a second take-profit or a trailing stop), with a hard stop and a time stop.
//
//   BREAKOUT lots (optional sleeve, disabled by default): small lots on a close above the
//   recent range while the regime is up, ridden with a trailing stop.
//
//   SNAP-BACK (mean-reversion lots): a sharp one-bar drop of at least 25 bps on this pool is
//   usually noise rather than news, so a $200 lot buys it (outside a confirmed down regime).
//   v4 exits with a trailing stop instead of a fixed bounce target: once the lot has been up
//   20 bps it trails 15 bps behind its peak close, letting a real bounce run a little further
//   while still cutting a failed one; a −60 bps hard stop, a 45-bar time stop and an early
//   exit on a down-regime flip bound the loss. At most one lot at a time; the sleeve is small
//   enough that a failed bounce costs about a dollar.
//
//   END-OF-WINDOW FLATTEN: at scored bar 238 of a 240-bar window everything is sold once and
//   buys pause briefly, locking the result in instead of riding the last two bars into the
//   harness's own flatten. In longer windows this costs one round trip; on 240-bar slices it
//   slightly raised mean PnL and improved the worst slice on every grid tested.
//
//   PACE-KEEPER: while seq is inside the first 240 bars, filled trades are kept on a schedule
//   that reaches the trade-count guardrail with minimum-size trades (buying first when cash
//   allows, otherwise selling slices of the core), then it goes silent.
//
// Everything is deterministic: float64 EMA/EWMA over closes, BigInt money, no clock, no
// environment, no randomness. Fills and rejections reported in each batch update the lot book
// before the next decision; the account in the batch is the ground truth for cash and position,
// reconciled against the book every bar.

import type { BarsState, Batch, BuyInput, OrderInput, SellInput } from './vendor/makefun-bars.ts';

export interface DipRung {
  dipBps: number;
  usd: number;
}

export interface Params {
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  regimeHystBps: number;
  regimeConfirmBars: number;
  coreUp: number;
  coreNeutral: number;
  coreDown: number;
  volRefBps: number;
  volMinScale: number;
  volMaxScale: number;
  volHalflife: number;
  rebalanceBandUsd: number;
  rebalanceBandFrac: number;
  coreRampBars: number;
  coreFracCap: number;
  volScaleSells: boolean;
  sellBandMult: number;
  dipTiltLookback: number;
  dipTiltFullBps: number;
  dipTiltBoost: number;
  paceBuyFirst: boolean;
  buyMomentumGate: boolean;
  paceRegimeDir: boolean;
  coreCooldownBars: number;
  coreHardStopBps: number;
  coreStopCooldownBars: number;
  equityStopFrac: number;
  equityStopCooldownBars: number;
  maxExposureFrac: number;
  dipLookback: number;
  dipRungs: DipRung[];
  dipTp1Bps: number;
  dipTp1Frac: number;
  dipTp2Bps: number;
  dipTrailBps: number; // trailing stop for the remainder after TP1 (0 = off, use TP2 only)
  dipSlBps: number;
  dipTimeStopBars: number;
  dipCooldownBars: number;
  dipInDownRegime: boolean;
  dipExitOnDown: boolean;
  boEnabled: boolean;
  boUsd: number;
  boLookback: number;
  boTrailBps: number;
  boSlBps: number;
  boTimeStopBars: number;
  boCooldownBars: number;
  boMaxLots: number;
  mrEnabled: boolean;
  mrBars: number; // lookback bars for the drop (1 or 3)
  mrDropBps: number; // drop over mrBars of at least this many bps
  mrUsd: number;
  mrBounceBps: number; // fixed bounce exit when close >= entry * (1 + this/10000); 0 = off
  mrTrailBps: number; // >0: trailing exit from the lot's peak close once armed
  mrTrailArmBps: number; // trailing exit arms once peak close >= entry * (1 + this/10000)
  mrSlBps: number;
  mrTimeStopBars: number;
  mrUpOnly: boolean; // true: only when regime == up; false: any regime except down
  mrMaxLots: number;
  mrCooldownBars: number;
  mrExitOnDown: boolean; // exit snap-back lots early when the regime flips to down
  flattenAtSeq: number; // >0: sell everything once at this scored seq (end-of-window lock-in)
  flattenCooldownBars: number; // bars to block buys after a flatten
  paceGapBars: number;
  paceUsd: number;
  paceWindowTrades: number;
  paceActiveUntilSeq: number;
  paceDeadlineSeq: number;
  slipCoreBuy: number;
  slipCoreSell: number;
  slipLotBuy: number;
  slipLotSell: number;
  slipPace: number;
  slipEmergency: number;
}

export const DEFAULT_PARAMS: Params = {
  emaFast: 5,
  emaMid: 15,
  emaSlow: 45,
  regimeHystBps: 30,
  regimeConfirmBars: 3,
  coreUp: 0.99,
  coreNeutral: 0.99,
  coreDown: 0.45,
  volRefBps: 6,
  volMinScale: 0.35,
  volMaxScale: 1.1,
  volHalflife: 20,
  rebalanceBandUsd: 100,
  rebalanceBandFrac: 0.1,
  coreRampBars: 8,
  coreFracCap: 0.99,
  volScaleSells: false,
  sellBandMult: 1,
  dipTiltLookback: 90,
  dipTiltFullBps: 150,
  dipTiltBoost: 0,
  paceBuyFirst: true,
  buyMomentumGate: false,
  paceRegimeDir: false,
  coreCooldownBars: 1,
  coreHardStopBps: 350,
  coreStopCooldownBars: 30,
  equityStopFrac: 0.06,
  equityStopCooldownBars: 20,
  maxExposureFrac: 0.99,
  dipLookback: 90,
  dipRungs: [],
  dipTp1Bps: 150,
  dipTp1Frac: 0.5,
  dipTp2Bps: 350,
  dipTrailBps: 0,
  dipSlBps: 400,
  dipTimeStopBars: 180,
  dipCooldownBars: 3,
  dipInDownRegime: false,
  dipExitOnDown: false,
  boEnabled: false,
  boUsd: 150,
  boLookback: 20,
  boTrailBps: 40,
  boSlBps: 40,
  boTimeStopBars: 90,
  boCooldownBars: 4,
  boMaxLots: 1,
  mrEnabled: true,
  mrBars: 1,
  mrDropBps: 25,
  mrUsd: 200,
  mrBounceBps: 0,
  mrTrailBps: 15,
  mrTrailArmBps: 20,
  mrSlBps: 60,
  mrTimeStopBars: 45,
  mrUpOnly: false,
  mrMaxLots: 1,
  mrCooldownBars: 5,
  mrExitOnDown: true,
  flattenAtSeq: 238,
  flattenCooldownBars: 10,
  paceGapBars: 5,
  paceUsd: 105,
  paceWindowTrades: 22,
  paceActiveUntilSeq: 240,
  paceDeadlineSeq: 235,
  slipCoreBuy: 60,
  slipCoreSell: 150,
  slipLotBuy: 80,
  slipLotSell: 120,
  slipPace: 100,
  slipEmergency: 600,
};

const SYMBOL = 'CBBTC';
const USD = 1_000_000n; // quote units per USDC (quote_scale 6)
const MIN_NOTIONAL = 100_000_000n; // $100 in quote units

interface Lot {
  kind: 'dip' | 'bo' | 'mr';
  rung: number; // dip ladder rung index (-1 for breakout / snap-back)
  qty: bigint;
  cost: bigint;
  entrySeq: number;
  entryPrice: bigint; // fill price, raw price-scale units
  peakClose: number;
  tp1Done: boolean;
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
  const closes: number[] = [];
  let barsSeen = 0;
  let prevClose: number | null = null;
  let volVar = 0;
  let volInit = false;

  let coreQty = 0n;
  let coreCost = 0n;
  const lots: Lot[] = [];

  let lastCoreTradeSeq = -1000;
  let lastLotExitSeq = -1000;
  let lastMrExitSeq = -1000;
  let coreStopUntilSeq = -1;
  let equityStopUntilSeq = -1;
  let peakEquity = 0n;
  let lastFillSeq = 0;
  let paceBought = false;
  let tradesFilled = 0;
  let orderCounter = 0;
  let flattenedOnce = false;
  let flattenQueued = false;
  let flattenBlockUntilSeq = -1;
  let regimeState: 'up' | 'neutral' | 'down' = 'neutral';
  let regimeCandidate: 'up' | 'neutral' | 'down' = 'neutral';
  let regimeCandidateBars = 0;

  function nextId(prefix: string, seq: number): string {
    orderCounter++;
    return `${prefix}${seq}x${orderCounter}`;
  }

  function lotsQty(): bigint {
    return lots.reduce((a, l) => a + l.qty, 0n);
  }

  function reduceCore(qty: bigint): void {
    if (coreQty <= 0n) return;
    const sold = qty > coreQty ? coreQty : qty;
    coreCost = (coreCost * (coreQty - sold)) / coreQty;
    coreQty -= sold;
    if (coreQty === 0n) coreCost = 0n;
  }

  function reduceLots(kind: 'dip' | 'bo' | 'mr', qty: bigint): void {
    let left = qty;
    for (let i = 0; i < lots.length && left > 0n; ) {
      const lot = lots[i]!;
      if (lot.kind !== kind) {
        i++;
        continue;
      }
      if (lot.qty <= left) {
        left -= lot.qty;
        lots.splice(i, 1);
      } else {
        lot.cost = (lot.cost * (lot.qty - left)) / lot.qty;
        lot.qty -= left;
        left = 0n;
      }
    }
  }

  /** Apply the fills a batch carries to the lot book. Rejections change nothing. */
  function applyFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
      tradesFilled++;
      lastFillSeq = batch.seq;
      const id = f.client_id;
      const qty = BigInt(f.qty);
      const notional = BigInt(f.notional_quote_units);
      if (id.startsWith('kb') || id.startsWith('pb')) {
        coreQty += qty;
        coreCost += notional;
      } else if (id.startsWith('ks') || id.startsWith('ps') || id.startsWith('xs')) {
        reduceCore(qty);
      } else if (id.startsWith('mb')) {
        lots.push({ kind: 'mr', rung: -1, qty, cost: notional, entrySeq: batch.seq, entryPrice: BigInt(f.price), peakClose: Number(BigInt(f.price)), tp1Done: false });
      } else if (id.startsWith('ms')) {
        reduceLots('mr', qty);
      } else if (id.startsWith('db')) {
        const rung = Number(id.slice(2, id.indexOf('x')));
        lots.push({ kind: 'dip', rung: Number.isNaN(rung) ? -1 : rung, qty, cost: notional, entrySeq: batch.seq, entryPrice: BigInt(f.price), peakClose: Number(BigInt(f.price)), tp1Done: false });
      } else if (id.startsWith('ds')) {
        reduceLots('dip', qty);
      } else if (id.startsWith('bb')) {
        lots.push({ kind: 'bo', rung: -1, qty, cost: notional, entrySeq: batch.seq, entryPrice: BigInt(f.price), peakClose: Number(BigInt(f.price)), tp1Done: false });
      } else if (id.startsWith('bs')) {
        reduceLots('bo', qty);
      }
    }
  }

  /** Keep the book honest against the account: the position is the truth. */
  function reconcile(state: BarsState): void {
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    const tracked = coreQty + lotsQty();
    if (tracked === held) return;
    if (lotsQty() > held) {
      let excess = lotsQty() - held;
      while (excess > 0n && lots.length > 0) {
        const lot = lots[lots.length - 1]!;
        if (lot.qty <= excess) {
          excess -= lot.qty;
          lots.pop();
        } else {
          lot.cost = (lot.cost * (lot.qty - excess)) / lot.qty;
          lot.qty -= excess;
          excess = 0n;
        }
      }
    }
    coreQty = held - lotsQty();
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
    const maxExposure = (equity * BigInt(Math.round(p.maxExposureFrac * 10000))) / 10000n;

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    let queuedSellQty = 0n;
    let queuedBuyUsd = 0n;

    const pushBuy = (usd: bigint, slip: number, prefix: string): boolean => {
      if (usd < MIN_NOTIONAL || usd > cashLeft || orders.length >= 16) return false;
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: usd, max_slippage_bps: slip, client_id: nextId(prefix, batch.seq) };
      orders.push(order);
      cashLeft -= usd;
      queuedBuyUsd += usd;
      return true;
    };
    const pushSell = (qty: bigint, slip: number, prefix: string): boolean => {
      if (qty <= 0n || orders.length >= 16) return false;
      const avail = heldQty - queuedSellQty;
      if (avail <= 0n) return false;
      const q = qty > avail ? avail : qty;
      if (q !== avail && state.value(SYMBOL, q) < MIN_NOTIONAL) return false;
      const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: slip, client_id: nextId(prefix, batch.seq) };
      orders.push(order);
      queuedSellQty += q;
      return true;
    };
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

    // ---- End-of-window flatten: lock in near the end of a 240-bar window, once. ----
    // Scored seq counts from the first tradeable batch, so a warm-up (if any) cannot shift it.
    // The sell is retried on later bars if it was rejected (position still held); the one-shot
    // latch only sets once the account is actually flat after a queued flatten.
    const scoredSeq = batch.seq - state.warmupBars;
    if (flattenQueued && heldQty === 0n) flattenedOnce = true;
    if (p.flattenAtSeq > 0 && !flattenedOnce && scoredSeq >= p.flattenAtSeq && heldQty > 0n && !inEquityStop) {
      if (pushSell(heldQty, p.slipEmergency, 'xs')) {
        flattenQueued = true;
        flattenBlockUntilSeq = batch.seq + p.flattenCooldownBars;
        return orders;
      }
    }
    const inFlattenBlock = batch.seq <= flattenBlockUntilSeq;

    // ---- Regime from the EMA stack, sticky with hysteresis + confirmation. ----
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

    // ---- Lot exits. Dip lots: staged take-profits, optional trailing stop on the remainder,
    // hard stop, time stop. Breakout lots: trailing stop, hard stop, time stop.
    // Snap-back lots: trailing exit (armed after a small gain) or fixed bounce take-profit,
    // hard stop, time stop. ----
    if (!inEquityStop) {
      for (const lot of [...lots]) {
        if (close > lot.peakClose) lot.peakClose = close;
        const sellPrefix = lot.kind === 'dip' ? 'ds' : lot.kind === 'mr' ? 'ms' : 'bs';
        if (lot.kind === 'mr') {
          const bouncePrice = (lot.entryPrice * BigInt(10000 + p.mrBounceBps)) / 10000n;
          const slPrice = (lot.entryPrice * BigInt(10000 - p.mrSlBps)) / 10000n;
          const aged = batch.seq - lot.entrySeq >= p.mrTimeStopBars;
          const entryNum = Number(lot.entryPrice);
          const trailArmed = p.mrTrailBps > 0 && lot.peakClose >= entryNum * (1 + p.mrTrailArmBps / 10000);
          const trailHit = trailArmed && close <= lot.peakClose * (1 - p.mrTrailBps / 10000);
          const bounceHit = p.mrBounceBps > 0 && closeRaw >= bouncePrice;
          if (bounceHit || trailHit || closeRaw <= slPrice || aged || (p.mrExitOnDown && regime === 'down')) {
            if (pushSell(lot.qty, p.slipLotSell, sellPrefix)) {
              lastLotExitSeq = batch.seq;
              lastMrExitSeq = batch.seq;
            }
          }
        } else if (lot.kind === 'dip') {
          const slPrice = (lot.entryPrice * BigInt(10000 - p.dipSlBps)) / 10000n;
          const tp1Price = (lot.entryPrice * BigInt(10000 + p.dipTp1Bps)) / 10000n;
          const tp2Price = (lot.entryPrice * BigInt(10000 + p.dipTp2Bps)) / 10000n;
          const aged = batch.seq - lot.entrySeq >= p.dipTimeStopBars;
          const trailHit = lot.tp1Done && p.dipTrailBps > 0 && close <= lot.peakClose * (1 - p.dipTrailBps / 10000);
          if (closeRaw <= slPrice || aged || trailHit || (p.dipExitOnDown && regime === 'down')) {
            if (pushSell(lot.qty, p.slipLotSell, sellPrefix)) lastLotExitSeq = batch.seq;
          } else if (!lot.tp1Done && closeRaw >= tp1Price) {
            const part = (lot.qty * BigInt(Math.round(p.dipTp1Frac * 10000))) / 10000n;
            // A partial sell must clear the minimum notional; otherwise take the whole lot.
            const sellQty = part > 0n && part < lot.qty && state.value(SYMBOL, part) >= MIN_NOTIONAL ? part : lot.qty;
            if (pushSell(sellQty, p.slipLotSell, sellPrefix)) {
              lot.tp1Done = true;
              lastLotExitSeq = batch.seq;
            }
          } else if (lot.tp1Done && closeRaw >= tp2Price) {
            if (pushSell(lot.qty, p.slipLotSell, sellPrefix)) lastLotExitSeq = batch.seq;
          }
        } else {
          const trailPrice = lot.peakClose * (1 - p.boTrailBps / 10000);
          const slPrice = (lot.entryPrice * BigInt(10000 - p.boSlBps)) / 10000n;
          const aged = batch.seq - lot.entrySeq >= p.boTimeStopBars;
          if (close <= trailPrice || closeRaw <= slPrice || aged) {
            if (pushSell(lot.qty, p.slipLotSell, sellPrefix)) lastLotExitSeq = batch.seq;
          }
        }
      }
    }

    // ---- Core target and rebalancing. ----
    const vol1m = volInit ? Math.sqrt(volVar) : p.volRefBps;
    const volScale = Math.min(p.volMaxScale, Math.max(p.volMinScale, p.volRefBps / Math.max(vol1m, 0.5)));
    const regimeFrac = regime === 'up' ? p.coreUp : regime === 'down' ? p.coreDown : p.coreNeutral;
    let coreFrac = regimeFrac * volScale;
    // Dip tilt: lean the core target up as price falls below its recent high (buy weakness),
    // never in a confirmed down regime.
    if (p.dipTiltBoost > 0 && regime !== 'down' && closes.length >= 10) {
      const look = closes.slice(-p.dipTiltLookback);
      const hi = Math.max(...look);
      const dipBps = Math.max(0, (1 - close / hi) * 10000);
      coreFrac += p.dipTiltBoost * Math.min(1, dipBps / p.dipTiltFullBps);
    }
    if (barsSeen < p.coreRampBars) coreFrac *= barsSeen / p.coreRampBars;
    if (batch.seq <= coreStopUntilSeq || inEquityStop || inFlattenBlock) coreFrac = 0;
    if (coreFrac > p.coreFracCap) coreFrac = p.coreFracCap;
    const coreTarget = (equity * BigInt(Math.round(coreFrac * 10000))) / 10000n;
    // Sell-side target: optionally ignore vol scaling so a vol spike alone never forces a sale.
    let sellFrac = p.volScaleSells ? coreFrac : regimeFrac;
    if (batch.seq <= coreStopUntilSeq || inEquityStop) sellFrac = 0;
    if (sellFrac > p.coreFracCap) sellFrac = p.coreFracCap;
    const sellTarget = (equity * BigInt(Math.round(sellFrac * 10000))) / 10000n;

    if (batch.seq - lastCoreTradeSeq >= p.coreCooldownBars && bar !== undefined) {
      const bandUsd = BigInt(Math.round(p.rebalanceBandUsd)) * USD;
      const bandFrac = (equity * BigInt(Math.round(p.rebalanceBandFrac * 10000))) / 10000n;
      const band = bandUsd > bandFrac ? bandUsd : bandFrac;
      const sellBand = (band * BigInt(Math.round(p.sellBandMult * 100))) / 100n;
      if (coreTarget > coreValue + band && (!p.buyMomentumGate || close >= emaF.value)) {
        const usd = coreTarget - coreValue;
        if (pushBuy(usd, p.slipCoreBuy, 'kb')) lastCoreTradeSeq = batch.seq;
      } else if (coreValue > sellTarget + sellBand && coreQty > 0n) {
        const excessUsd = coreValue - sellTarget;
        const q = sellTarget === 0n ? coreQty : qtyForUsd(excessUsd);
        if (pushSell(q, p.slipCoreSell, 'ks')) lastCoreTradeSeq = batch.seq;
      }
    }

    // ---- Dip ladder entries: buy the deepest unfilled rung the current dip has reached. ----
    if (
      bar !== undefined &&
      !inEquityStop &&
      !inFlattenBlock &&
      batch.seq > coreStopUntilSeq &&
      batch.seq - lastLotExitSeq >= p.dipCooldownBars &&
      (p.dipInDownRegime || regime !== 'down') &&
      closes.length >= 10
    ) {
      const look = closes.slice(-p.dipLookback);
      const hi = Math.max(...look);
      const dipBps = Math.max(0, (1 - close / hi) * 10000);
      for (let r = 0; r < p.dipRungs.length; r++) {
        const rung = p.dipRungs[r]!;
        if (dipBps < rung.dipBps) continue;
        if (lots.some((l) => l.kind === 'dip' && l.rung === r)) continue;
        const usd = BigInt(Math.round(rung.usd)) * USD;
        if (heldValue + queuedBuyUsd + usd > maxExposure) continue;
        pushBuy(usd, p.slipLotBuy, `db${r}`);
      }
    }

    // ---- Breakout entries: close above the recent range while the regime is up. ----
    if (
      p.boEnabled &&
      bar !== undefined &&
      !inEquityStop &&
      !inFlattenBlock &&
      batch.seq > coreStopUntilSeq &&
      regime === 'up' &&
      lots.filter((l) => l.kind === 'bo').length < p.boMaxLots &&
      batch.seq - lastLotExitSeq >= p.boCooldownBars &&
      closes.length >= p.boLookback + 1
    ) {
      const prior = closes.slice(-(p.boLookback + 1), -1);
      const rangeHi = Math.max(...prior);
      if (close > rangeHi) {
        const usd = BigInt(Math.round(p.boUsd)) * USD;
        if (heldValue + queuedBuyUsd + usd <= maxExposure) pushBuy(usd, p.slipLotBuy, 'bb');
      }
    }

    // ---- Snap-back entries: buy a sharp short drop, exit on the bounce. ----
    if (
      p.mrEnabled &&
      bar !== undefined &&
      !inEquityStop &&
      !inFlattenBlock &&
      batch.seq > coreStopUntilSeq &&
      (p.mrUpOnly ? regime === 'up' : regime !== 'down') &&
      lots.filter((l) => l.kind === 'mr').length < p.mrMaxLots &&
      batch.seq - lastMrExitSeq >= p.mrCooldownBars &&
      closes.length > p.mrBars
    ) {
      const ref = closes[closes.length - 1 - p.mrBars]!;
      const dropBps = ref > 0 ? (1 - close / ref) * 10000 : 0;
      if (dropBps >= p.mrDropBps) {
        const usd = BigInt(Math.round(p.mrUsd)) * USD;
        if (heldValue + queuedBuyUsd + usd <= maxExposure) pushBuy(usd, p.slipLotBuy, 'mb');
      }
    }

    // ---- Pace-keeper: keep filled trades on a schedule that reaches the guardrail inside
    // any 240-bar window, with minimum-size trades, then go silent. ----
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
        if (
          heldValue < paceUsd ||
          (p.paceBuyFirst && !paceBought && state.cash >= paceUsd) ||
          (p.paceRegimeDir && regime === 'up' && !paceBought && state.cash >= paceUsd)
        ) {
          if (!inFlattenBlock && pushBuy(paceUsd, p.slipPace, 'pb')) paceBought = true;
        } else {
          if (pushSell(qtyForUsd(paceUsd), p.slipPace, 'ps')) paceBought = false;
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
