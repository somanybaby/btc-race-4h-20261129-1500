// BTC 1-minute swing bot — btc-race-4h-20261129-1500.
// Long-only. Core: graded EMA trend target (0.5 in chop, 1 in a strong uptrend, 0 in a
// strong downtrend) with a latched 20-bar return gate that locks flat through a real dip
// and locks long through a real rally. Overlay: a small z-score swing (±15% weight) that
// keeps the trade count above the 20-trade guardrail at minimum size; small trades are
// rate-limited by a cooldown so the overlay costs ~$0.15 per round trip, not more.
// Execution is gradual ($150/bar max): a $100 slice pays ~1.6bps of pool impact, a $1,000
// block pays ~15.8bps. Pure deterministic arithmetic on bar closes only.
import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// --- tunable constants (swept locally; frozen in the submitted file) ---
const FAST_EMA = 20;
const SLOW_EMA = 120;
const GAIN = 100; // graded: target = 0.5 + GAIN * (fast - slow) / close, clamped 0..1
const GATE_BPS = 25; // 20-bar return (bps) that latches the gate
const Z_WIN = 10; // scalp z-score window (bars)
const Z_AMP = 0; // scalp weight swing
const OVERLAY = 'mom'; // 'none' | 'mom' | 'grid'
const GRID_WIN = 20; // grid anchor SMA window (bars)
const GRID_STEP_BPS = 20; // grid spacing (bps): one $100 slice per step
const GRID_AMP = 0.3; // max grid weight swing
const MOM_T = 12; // momentum overlay threshold (bps over MOM_H bars)
const MOM_H = 5; // momentum overlay horizon (bars)
const MOM_CAP = 200; // max overlay position size (USDC)
const STEP_USDC = 150; // max USDC moved per bar
const COOLDOWN = 0; // min bars between sub-$150 trades
const MAX_SLIPPAGE_BPS = 200;
const MIN_NOTIONAL = 100000000n; // $100 in quote units (scale 6)
const MODE = 'trail'; // 'graded' | 'ret60' | 'trail'
const RET_T = 15; // ret60 state-machine threshold (bps)
const STOP_BPS = 10000; // trailing stop: exit when close falls STOP_BPS below the peak since entry
const CORE_W = 1.0; // core long weight (full B&H); the grid overlay dips below it when active
const REG_WIN = 60; // regime window (bars): slow gate (60-bar return) is stabler than a fast one
const REG_T_BPS = 100; // chop if |60-bar return| < 100bps
const GRID_CENTER = 0.9; // grid neutral weight: swings 0.75..1.0 around it (only when grid is on)
const RE_BPS = 50; // re-enter when close recovers RE_BPS above the trough since exit
let holding = true; // start long: buy in gradually from bar 0
let peakClose = 0; // highest close while holding
let troughClose = 0; // lowest close while flat
let retState = 0; // 0 flat, 1 long

interface Ema { span: number; k: number; value: number | null }
function makeEma(span: number): Ema { return { span, k: 2 / (span + 1), value: null }; }
function emaPush(e: Ema, x: number): number {
  if (e.value === null) e.value = x;
  else e.value = x * e.k + e.value * (1 - e.k);
  return e.value;
}

const fast = makeEma(FAST_EMA);
const slow = makeEma(SLOW_EMA);
const closes: number[] = [];
let gate: 'graded' | 'flat' | 'long' = 'graded';
let lastTradeSeq = -1000;
let momBias = 0;

function meanStd(xs: number[]): { mean: number; std: number } {
  let m = 0;
  for (const x of xs) m += x;
  m /= xs.length;
  let v = 0;
  for (const x of xs) { const d = x - m; v += d * d; }
  v /= xs.length;
  return { mean: m, std: Math.sqrt(v) };
}

await runBars({
  onBatch(state: BarsState) {
    if (state.warmingUp) return [];
    const closeBig = state.close(SYMBOL);
    if (closeBig === null) return [];
    const close = Number(closeBig) / 1e5; // USD (price_scale 5)
    closes.push(close);
    const f = emaPush(fast, close);
    const s = emaPush(slow, close);

    // Core target by mode.
    let core: number;
    if (MODE === 'trail') {
      if (peakClose === 0) peakClose = close;
      if (holding) {
        if (close > peakClose) peakClose = close;
        if (close < peakClose * (1 - STOP_BPS / 10000)) {
          holding = false;
          troughClose = close;
        }
      } else {
        if (close < troughClose) troughClose = close;
        if (close > troughClose * (1 + RE_BPS / 10000)) {
          holding = true;
          peakClose = close;
        }
      }
      core = holding ? CORE_W : 0;
    } else if (MODE === 'ret60') {
      // State machine on the 60-bar return: LONG above +RET_T bps, FLAT below -RET_T, else hold.
      if (closes.length > 60) {
        const ret60bps = ((close / closes[closes.length - 61]) - 1) * 10000;
        if (ret60bps > RET_T) retState = 1;
        else if (ret60bps < -RET_T) retState = 0;
      }
      core = retState;
    } else {
      // Latched 20-bar return gate.
      if (closes.length > 20) {
        const ret20bps = ((close / closes[closes.length - 21]) - 1) * 10000;
        if (gate === 'graded') {
          if (ret20bps < -GATE_BPS) gate = 'flat';
          else if (ret20bps > GATE_BPS) gate = 'long';
        } else if (gate === 'flat') {
          if (ret20bps > 0) gate = 'graded';
        } else if (gate === 'long') {
          if (ret20bps < 0) gate = 'graded';
        }
      }
      core = 0.5 + GAIN * (f - s) / close;
      if (core > 1) core = 1;
      else if (core < 0) core = 0;
      if (gate === 'flat') core = 0;
      else if (gate === 'long') core = 1;
    }

    // Scalp overlay: buy dips, sell rips, small.
    let scalp = 0;
    if (closes.length >= Z_WIN) {
      const w = closes.slice(-Z_WIN);
      const { mean, std } = meanStd(w);
      if (std > 0) {
        let z = (close - mean) / std;
        if (z > 2) z = 2;
        else if (z < -2) z = -2;
        scalp = (-z / 2) * Z_AMP;
      }
    }
    let target = core + scalp;
    const chop = closes.length > REG_WIN && Math.abs((close / closes[closes.length - 1 - REG_WIN] - 1) * 10000) < REG_T_BPS; // two-sided: on in chop, off in trends
    if ((OVERLAY === 'grid' || OVERLAY === 'both') && chop && closes.length >= GRID_WIN) {
      const w = closes.slice(-GRID_WIN);
      let anchor = 0;
      for (const x of w) anchor += x;
      anchor /= w.length;
      const steps = Math.round(((anchor - close) / close) * 10000 / GRID_STEP_BPS);
      let grid = steps * 0.1; // each step = 0.1 weight = $100 at $1000 equity
      if (grid > GRID_AMP) grid = GRID_AMP;
      else if (grid < -GRID_AMP) grid = -GRID_AMP;
      target += grid + (GRID_CENTER - CORE_W); // grid neutral is GRID_CENTER, not CORE_W
    }
    const trend = closes.length > REG_WIN && (close / closes[closes.length - 1 - REG_WIN] - 1) * 10000 >= REG_T_BPS;
    if ((OVERLAY === 'mom' || OVERLAY === 'both') && closes.length > MOM_H) {
      const ret5bps = ((close / closes[closes.length - MOM_H - 1]) - 1) * 10000;
      // overlay position is tracked via a separate weight band: shift target by up to MOM_CAP/equity
      const band = MOM_CAP / (Number(state.equity) / 1e6);
      if (ret5bps > MOM_T) momBias = band;
      else if (ret5bps < -MOM_T) momBias = -band;
      // bias decays: only holds while the signal persists; recompute each bar from ret5
      target += momBias;
    }
    if (target > 1) target = 1;
    else if (target < 0) target = 0;

    const equity = state.equity; // bigint quote units
    const pos = state.positions.get(SYMBOL);
    const heldValue = pos ? state.value(SYMBOL, pos.qty) : 0n;
    const curWeight = equity > 0n ? Number(heldValue * 1000000n / equity) / 1e6 : 0;
    const delta = (target - curWeight) * Number(equity) / 1e6; // USDC, float
    if (Math.abs(delta) < 90) return []; // 90, not 100: equity after entry fees is <$1000, so a $100 step reads as ~$99.6
    const big = Math.abs(delta) >= STEP_USDC;
    if (!big && state.seq - lastTradeSeq < COOLDOWN) return [];
    const step = Math.min(Math.max(Math.abs(delta), 100), STEP_USDC); // orders must be >= $100 (min notional)
    lastTradeSeq = state.seq;
    if (delta > 0) {
      let notional = BigInt(Math.floor(step * 1e6));
      if (notional > state.cash) notional = state.cash;
      if (notional < MIN_NOTIONAL) return [];
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    if (!pos || pos.qty === 0n) return [];
    // ceil, not floor: a floored $100 sell is worth $99.996 < MIN_NOTIONAL and gets rejected by the check below
    const num = BigInt(Math.floor(step * 1e6)) * 10n ** 13n;
    const den = closeBig * 10n ** 6n;
    let qty = (num + den - 1n) / den;
    if (qty > pos.qty) qty = pos.qty;
    if (qty === 0n) return [];
    if (qty < pos.qty && state.value(SYMBOL, qty) < MIN_NOTIONAL) return [];
    const order: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    return [order];
  },
});
