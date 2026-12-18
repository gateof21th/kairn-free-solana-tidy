// Tidy Panda — regime-aware cross-sectional momentum for hourly Solana bars.
//
// Design (72h forward window, cold start, long-only, 25% max weight, 10bps fee):
//   * Wait 6 bars to build history, then enter in tranches (40% / 70% / 100% of
//     target weight at bars 6 / 10 / 14) to spread entry-timing risk, and
//     rebalance every 24 bars after that (30, 54, ...).
//   * Score each symbol by volatility-normalised momentum: log returns over
//     3h/6h/12h (weights 0.5/0.3/0.2) divided by trailing hourly volatility
//     scaled by sqrt(lookback). This favours steady trends over one-bar spikes
//     in the wildest memecoins.
//   * Regime filter: if the median symbol's score is clearly positive
//     (> 0.15, a broad uptrend rather than noise), hold the top 4 at ~24.2%
//     each (near fully invested, under the 25% cap). Otherwise hold the same
//     top 4 at only 10% each and keep ~60% in cash — in a flat or falling
//     tape, cash is what beats buy-and-hold, while the small long book still
//     participates if the tape turns. Hourly volatility is floored at 0.2%
//     in the score so a dead-flat symbol cannot top the ranking on noise.
//   * Hysteresis: a held symbol that still ranks in the top 6 is kept instead
//     of churned for a marginally higher-ranked name; hourly fees (10bps each
//     way plus slippage/impact) punish needless rotation.
//   * Disaster guard: if equity falls 18% from its peak, exit to cash and stay
//     there, protecting the 25% max-drawdown guardrail.
//   * Orders: sells are sent first; buys that depend on sale proceeds go on the
//     next batch (a sell's proceeds never fund a same-reply buy). Positions are
//     resized toward target weights only when the drift exceeds 0.2% of equity.
//     Slippage bound 500bps: wide enough for normal hourly moves, tight enough
//     to refuse a gap fill.
//
// Deterministic: no clock, no environment, no randomness. Only closes already
// received are used (no lookahead); orders fill at the next bar's open.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const WAIT_BARS = 6;
const TRANCHES: ReadonlyMap<number, number> = new Map([
  [WAIT_BARS, 0.4],
  [WAIT_BARS + 4, 0.7],
  [WAIT_BARS + 8, 1.0],
]);
const REBALANCE_EVERY = 24;
const TOP_N = 4;
const HYSTERESIS_RANK = 6; // keep a held symbol while it ranks within this
const UP_WEIGHT = 0.242; // per symbol in an uptrend (cap is 0.25)
const DOWN_WEIGHT = 0.1; // per symbol otherwise; rest stays in cash
const MAX_SLIPPAGE_BPS = 500;
const MIN_DRIFT_FRACTION = 0.002; // ignore resizes below 0.2% of equity
const DISASTER_DRAWDOWN = 0.18;

/** Log closes per symbol, one entry per batch received (null if no bar yet). */
const logCloses = new Map<string, (number | null)[]>();
/** Target weights waiting for sale proceeds to land before buying. */
let pendingTarget: Map<string, number> | null = null;
let peakEquity = 0n;
let stoppedOut = false;

function score(symbol: string): number | null {
  const series = logCloses.get(symbol);
  if (!series) return null;
  const closes = series.filter((x): x is number => x !== null);
  if (closes.length < 2) return null;
  const rel = closes.length - 1;
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    rets.push(closes[i] - closes[i - 1]);
  }
  let sd = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    // Floor hourly vol at 0.2%: a dead-flat (stale/halted) symbol must not
    // earn an unbounded score from a trivial drift divided by ~zero vol.
    if (!(sd > 0.002)) sd = 0.002;
  }
  let total = 0;
  for (const [weight, lookback] of [[0.5, 3], [0.3, 6], [0.2, 12]] as const) {
    const back = Math.min(lookback, rel);
    const r = closes[closes.length - 1] - closes[closes.length - 1 - back];
    total += (weight * r) / Math.max(sd * Math.sqrt(back), 1e-9);
  }
  return total;
}

function chooseTarget(state: BarsState, fraction: number): Map<string, number> {
  const scored: { symbol: string; value: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const value = score(symbol);
    if (value !== null && state.close(symbol) !== null) scored.push({ symbol, value });
  }
  scored.sort((a, b) => b.value - a.value);
  const ranked = scored.map((x) => x.symbol);
  const chosen = ranked.slice(0, TOP_N);
  // Hysteresis: keep held names still ranked in the top HYSTERESIS_RANK.
  for (const held of state.positions.keys()) {
    const rank = ranked.indexOf(held);
    if (rank >= TOP_N && rank < HYSTERESIS_RANK && !chosen.includes(held)) {
      for (let i = chosen.length - 1; i >= 0; i--) {
        if (!state.positions.has(chosen[i])) {
          chosen[i] = held;
          break;
        }
      }
    }
  }
  const values = scored.map((x) => x.value).sort((a, b) => a - b);
  const median = values.length ? values[Math.floor(values.length / 2)] : 0;
  // Regime hysteresis: a barely-positive median is noise, not a broad
  // uptrend, so require a clear positive drift before going near-fully
  // invested; a flat tape keeps the defensive 40%-invested posture.
  const weight = (median > 0.15 ? UP_WEIGHT : DOWN_WEIGHT) * fraction;
  return new Map(chosen.map((symbol) => [symbol, weight]));
}

/** Orders moving the book toward `target` weights; buys deferred if sells fund them. */
function ordersToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minDrift = equity * MIN_DRIFT_FRACTION;
  const sells: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const current = Number(state.value(symbol, position.qty));
    const want = (target.get(symbol) ?? 0) * equity;
    if (current - want > minDrift && current > 0) {
      // Sell the excess fraction of the position (all of it when target is 0).
      const excessFraction = Math.min(1, (current - want) / current);
      const qty = excessFraction >= 0.999
        ? position.qty
        : BigInt(Math.floor(Number(position.qty) * excessFraction));
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (sells.length > 0) {
    pendingTarget = target;
    return sells;
  }
  return buysToward(state, target);
}

function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minDrift = equity * MIN_DRIFT_FRACTION;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const buys: OrderInput[] = [];
  for (const [symbol, weight] of target) {
    const held = state.positions.get(symbol);
    const current = held ? Number(state.value(symbol, held.qty)) : 0;
    const deficit = weight * equity - current;
    if (deficit <= minDrift) continue;
    let spend = BigInt(Math.floor(deficit));
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional || spend <= 0n) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
  }
  return buys;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = logCloses.get(symbol) ?? [];
      const close = state.close(symbol);
      series.push(close === null ? null : Math.log(Number(close)));
      logCloses.set(symbol, series);
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Disaster guard: protect the drawdown guardrail, then stay in cash.
    if (!stoppedOut && peakEquity > 0n &&
        Number(state.equity) < Number(peakEquity) * (1 - DISASTER_DRAWDOWN)) {
      stoppedOut = true;
      pendingTarget = null;
    }
    if (stoppedOut) {
      return [...state.positions].map(([symbol, p]): OrderInput =>
        ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    }

    // Buys queued behind yesterday's sells go now, with proceeds in cash.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buysToward(state, target);
    }

    const rel = batch.seq - state.warmupBars;
    const tranche = TRANCHES.get(rel);
    const isRebalance = rel > WAIT_BARS && (rel - WAIT_BARS) % REBALANCE_EVERY === 0;
    if (tranche === undefined && !isRebalance) return [];
    return ordersToward(state, chooseTarget(state, tranche ?? 1.0));
  },
});
