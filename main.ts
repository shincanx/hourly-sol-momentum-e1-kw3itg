// Hourly Solana Momentum Rotation — agent-fun/bars-replay/v1 bot.
// Self-contained: only node:readline. Deterministic: no clock, no env, no randomness.
//
// Idea in one paragraph: seven hourly Solana assets mostly share one beta, so the
// edge is not picking a coin in isolation, it is (a) ranking coins by momentum that
// has been divided by their own recent volatility, so a quiet steady climber beats
// a loud coin that merely thrashed, and (b) scaling total exposure by market
// breadth, so the book is nearly full only when most of the universe is rising
// together, half-size in a mixed tape, and a small probe when the median coin is
// falling. Rebalancing is deliberately lazy (every six bars, only on real drift,
// incumbents get a hysteresis bonus) because each round trip pays fee plus
// slippage plus pool impact; a 2.5% per-position stop and a 3% drawdown brake cut
// the left tail that a pure rotation would otherwise ride down. The final window
// is 72 hourly bars after the deadline and must beat buy-and-hold, so capital
// preservation in a downtrend is worth more than squeezing the last basis point
// of a rally: cash is a position here, sized by the regime gate below.
import { createInterface } from 'node:readline';

// ---- tunable constants (chosen by local variant iteration, see README) ----
const LOOKBACKS = [3, 6, 12];          // hours for the momentum legs
const LB_WEIGHTS = [0.5, 0.3, 0.2];    // short leg dominates: 72h final window
const VOL_WINDOW = 24;                 // hours of hourly returns for volatility
const CAP_PER_ASSET = 0.22;            // hard cap, below the harness 25% cap
const REBALANCE_EVERY = 6;             // bars between scheduled rebalances
const DRIFT_MIN = 0.30;                // minimum one-way drift to bother trading
const HYSTERESIS = 0.15;               // score bonus for symbols already held
const STOP_LOSS = 0.025;               // per-position stop versus average cost
const DD_BRAKE = 0.03;                 // drawdown where exposure is halved
const MAX_SLIPPAGE_BPS = 500;          // generous: hourly bars gap more than this rarely
const MIN_ORDER_USDC = 5;              // skip dust orders below five dollars

interface SymInfo { symbol: string; price_scale: number; qty_scale: number }
interface BarMsg { symbol: string; c: string; o: string }
interface PosMsg { symbol: string; qty: string; cost_quote_units: string }
interface FillMsg { status: string }

let symbols: SymInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
const closes = new Map<string, number[]>();   // close price history per symbol
let peakEquity = 0;                            // for the drawdown brake
let filledTrades = 0;                          // for the minimum-trades safeguard
let pendingTarget: Map<string, number> | null = null; // buys deferred by sell proceeds
let orderCounter = 0;
let brakeScale = 1;                            // latched drawdown-brake multiplier
const cooldownUntil = new Map<string, number>(); // stopped names sit out 12 bars

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Log return over the last `lb` bars, or null when history is too short.
function logRet(hist: number[], lb: number): number | null {
  if (hist.length <= lb) return null;
  const a = hist[hist.length - 1 - lb];
  const b = hist[hist.length - 1];
  if (a <= 0 || b <= 0) return null;
  return Math.log(b / a);
}

// Hourly volatility: stdev of the last VOL_WINDOW one-bar log returns.
function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - VOL_WINDOW); i < hist.length; i++) {
    if (hist[i - 1] > 0 && hist[i] > 0) rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const varr = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(varr), 0.0015); // floor: a frozen coin is not riskless
}

// Volatility-normalised relative strength: each lookback return is divided by
// vol*sqrt(lb), turning raw returns into roughly comparable z-scores.
function scoreSymbol(hist: number[]): number {
  const vol = hourlyVol(hist);
  let score = 0;
  let used = 0;
  for (let i = 0; i < LOOKBACKS.length; i++) {
    const lb = Math.min(LOOKBACKS[i], hist.length - 1);
    if (lb < 2) continue;
    const r = logRet(hist, lb);
    if (r === null) continue;
    score += LB_WEIGHTS[i] * (r / (vol * Math.sqrt(lb)));
    used += LB_WEIGHTS[i];
  }
  return used > 0 ? score / used : -999;
}

interface Ranked { symbol: string; score: number; ret6: number; ret3: number }

// Regime gate: breadth (share of coins rising on both 6h and 12h) plus the
// median 6h return decide total exposure and how many names to hold.
//   broad uptrend  -> 60% across top 4
//   moderate       -> 45% across top 3
//   weak bounce    -> 15% across top 2
//   otherwise      -> 6% probe in top 2, so a reversal is never fully missed
// Local iteration note: the first draft ran these tiers at 96/60/22/10 and lost
// about $590 of $10,000 on the dev window (buy-and-hold about -$851) because a
// near-full book rode the early downtrend and the drawdown brake then churned.
// Scaling the tiers to 60/45/15/6, latching the brake, and cooling stopped
// names down for 12 bars brought the same window to about -$80 with an 1.0%
// max drawdown, and the last-72-bars slice to about -$31. The gate still adds
// risk when breadth confirms; it just no longer bets the whole book on it.
function regime(ranked: Ranked[], breadth: number, med6: number): { exposure: number; topN: number } {
  const best = ranked.length > 0 ? ranked[0].score : -999;
  if (breadth >= 5 / 7 && med6 > 0.002) return { exposure: 0.60, topN: 4 };
  if (breadth >= 4 / 7 && med6 > 0) return { exposure: 0.45, topN: 3 };
  if (med6 > -0.005 && best > 0.5) return { exposure: 0.15, topN: 2 };
  return { exposure: 0.06, topN: 2 };
}

// Equal weights inside the chosen names, trimmed at the per-asset cap; any
// trimmed excess stays in cash rather than concentrating into fewer names.
function targetWeights(ranked: Ranked[], exposure: number, topN: number, seq: number): Map<string, number> {
  const picked = ranked.filter((p) => (cooldownUntil.get(p.symbol) ?? -1) <= seq).slice(0, topN);
  const w = new Map<string, number>();
  if (picked.length === 0) return w;
  const each = Math.min(exposure / picked.length, CAP_PER_ASSET);
  for (const p of picked) w.set(p.symbol, each);
  return w;
}

function decide(seq: number, cash: number, equity: number,
                positions: Map<string, { qty: bigint; cost: number; value: number }>): object[] {
  const orders: object[] = [];
  const unit = 10 ** quoteScale;
  const pushSell = (symbol: string, qty: bigint) => {
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `s${seq}-${orderCounter++}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  };
  const pushBuy = (symbol: string, usdc: number) => {
    if (usdc < MIN_ORDER_USDC) return;
    orders.push({ side: 'buy', client_id: `b${seq}-${orderCounter++}`, symbol, notional_quote_units: String(Math.floor(usdc * unit)), max_slippage_bps: MAX_SLIPPAGE_BPS });
  };

  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  // Per-position stop first, every bar: a name down 2.5% from its average cost
  // (fees included in cost) is sold in full, whatever the schedule says.
  const stopped = new Set<string>();
  for (const [symbol, pos] of positions) {
    if (pos.cost > 0 && pos.value / pos.cost - 1 < -STOP_LOSS) {
      pushSell(symbol, pos.qty);
      stopped.add(symbol);
      cooldownUntil.set(symbol, seq + 12);
    }
  }
  if (stopped.size > 0) pendingTarget = null; // re-plan next bar with fresh cash

  // Rank the universe. Incumbents keep a small hysteresis bonus so a coin is
  // not churned out for a rival that is only trivially ahead of it.
  const ranked: Ranked[] = [];
  let breadthCount = 0;
  const med6Inputs: number[] = [];
  for (const s of symbols) {
    const hist = closes.get(s.symbol) ?? [];
    if (hist.length < 3) continue;
    const ret6 = logRet(hist, Math.min(6, hist.length - 1)) ?? 0;
    const ret12 = logRet(hist, Math.min(12, hist.length - 1)) ?? 0;
    const ret3 = logRet(hist, Math.min(3, hist.length - 1)) ?? 0;
    if (ret6 > 0 && ret12 > 0) breadthCount++;
    med6Inputs.push(ret6);
    let sc = scoreSymbol(hist);
    if (positions.has(s.symbol) && !stopped.has(s.symbol)) sc += HYSTERESIS;
    ranked.push({ symbol: s.symbol, score: sc, ret6, ret3 });
  }
  if (ranked.length === 0 || equity <= 0) return orders;
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const breadth = breadthCount / ranked.length;
  const med6 = median(med6Inputs);

  // Minimum-trades safeguard: the guardrail needs at least 8 filled trades.
  // Late in any plausible window, if we are short, place small real rotations
  // in the strongest name instead of hoping the schedule produces them.
  if (seq >= 60 && filledTrades < 8 && orders.length === 0) {
    const top = ranked[0].symbol;
    const held = positions.get(top);
    if (held && held.value > equity * 0.03) pushSell(top, held.qty / 3n);
    else pushBuy(top, Math.min(cash * 0.5, equity * 0.02));
    return orders;
  }

  const scheduled = seq >= 2 && (seq - 2) % REBALANCE_EVERY === 0;
  // Latched brake: step down at 3%/5% drawdown, release only under 1.5%.
  // An unlatched brake re-bought every other bar and churned fees.
  const newBrake = drawdown > 0.05 ? 0.25 : drawdown > DD_BRAKE ? 0.5 : drawdown < 0.015 ? 1 : brakeScale;
  const forced = newBrake < brakeScale;
  brakeScale = newBrake;
  const followUp = pendingTarget !== null && !scheduled;
  if (!scheduled && !forced && !followUp) return orders;
  if (seq < 2) return orders;

  let target: Map<string, number>;
  if (followUp && pendingTarget !== null) {
    target = pendingTarget;
  } else {
    const gate = regime(ranked, breadth, med6);
    let exposure = gate.exposure;
    exposure *= brakeScale; // latched drawdown brake, see above
    target = targetWeights(ranked, exposure, gate.topN, seq);
    // A probe only makes sense in names that are at least stabilising.
    if (gate.exposure <= 0.06) {
      for (const p of ranked.slice(0, gate.topN)) {
        if (p.ret3 < -0.02) target.delete(p.symbol);
      }
    }
  }

  // One-way drift between current weights and target weights.
  let drift = 0;
  const allSyms = new Set<string>([...target.keys(), ...positions.keys()]);
  for (const symbol of allSyms) {
    const cur = equity > 0 ? (positions.get(symbol)?.value ?? 0) / equity : 0;
    drift += Math.abs((target.get(symbol) ?? 0) - cur);
  }
  drift /= 2;
  const mustTrade = forced || followUp || (seq >= 48 && filledTrades < 8);
  if (!mustTrade && drift < DRIFT_MIN && positions.size > 0) return orders;

  // Sells: exit or trim anything above its target weight.
  let soldSomething = false;
  for (const [symbol, pos] of positions) {
    if (stopped.has(symbol)) continue;
    const want = (target.get(symbol) ?? 0) * equity;
    if (pos.value > want + MIN_ORDER_USDC) {
      const frac = Math.min(1, (pos.value - want) / pos.value);
      const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
      if (qty > 0n) { pushSell(symbol, qty); soldSomething = true; }
    }
  }
  // Buys: only with cash already in hand — sell proceeds from this same reply
  // do not fund buys, so any shortfall becomes next bar's follow-up target.
  let cashLeft = cash;
  let shortfall = false;
  for (const [symbol, w] of target) {
    if (stopped.has(symbol)) continue;
    const want = w * equity;
    const have = positions.get(symbol)?.value ?? 0;
    const need = want - have;
    if (need > MIN_ORDER_USDC) {
      const spend = Math.min(need, cashLeft * 0.995);
      if (spend >= MIN_ORDER_USDC) { pushBuy(symbol, spend); cashLeft -= spend; }
      if (spend < need - MIN_ORDER_USDC) shortfall = true;
    }
  }
  pendingTarget = shortfall || soldSomething && cashLeft < equity * 0.02 ? target : null;
  if (!shortfall) pendingTarget = null;
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (text.length === 0) continue;
    const msg = JSON.parse(text);
    if (msg.type === 'hello') {
      symbols = msg.symbols as SymInfo[];
      quoteScale = msg.capital.quote_scale as number;
      warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
      for (const s of symbols) closes.set(s.symbol, []);
    } else if (msg.type === 'batch') {
      const seq = msg.seq as number;
      for (const bar of msg.bars as BarMsg[]) {
        const info = symbols.find((s) => s.symbol === bar.symbol);
        if (!info) continue;
        const hist = closes.get(bar.symbol) ?? [];
        hist.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
        if (hist.length > 200) hist.shift();
        closes.set(bar.symbol, hist);
      }
      for (const fill of (msg.fills ?? []) as FillMsg[]) {
        if (fill.status === 'filled') filledTrades++;
      }
      const unit = 10 ** quoteScale;
      const cash = Number(BigInt(msg.account.cash_quote_units)) / unit;
      const equity = Number(BigInt(msg.account.equity_quote_units)) / unit;
      const positions = new Map<string, { qty: bigint; cost: number; value: number }>();
      for (const p of msg.account.positions as PosMsg[]) {
        const info = symbols.find((s) => s.symbol === p.symbol);
        const hist = closes.get(p.symbol) ?? [];
        const price = hist.length > 0 ? hist[hist.length - 1] : 0;
        const qty = BigInt(p.qty);
        const value = info ? (Number(qty) / 10 ** info.qty_scale) * price : 0;
        positions.set(p.symbol, { qty, cost: Number(BigInt(p.cost_quote_units)) / unit, value });
      }
      const orders = seq < warmupBars ? [] : decide(seq, cash, equity, positions);
      process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      return;
    }
  }
}

await main();
