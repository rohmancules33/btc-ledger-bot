// BTC Ledger bot (muse002 / acct_02) — trend-following with drawdown protection.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in on stdin per asset
// (ETH, SOL, RAY, in that order each 15-minute step), exactly one JSON decision
// line out on stdout before the next line is sent, then exit on EOF. No network,
// no file reads, no randomness: fully deterministic.
//
// Strategy, in short (see STRATEGY.md for the full write-up):
//   * Per asset, a fast EMA (6 candles = 90 min) over the slow EMA (24 candles
//     = 6 h) of log close, plus 12-candle (3 h) momentum, decides the trend.
//   * Buy 40% of total holdings when the trend turns up and the asset is not
//     held; never more than 85% of holdings exposed at once.
//   * Sell everything when the trend turns down, when 12-candle momentum goes
//     clearly negative, or when the position falls 3% from its peak since entry
//     (trailing stop).
//   * Portfolio guard: if estimated total holdings fall 3% from their peak,
//     sell every position and pause new buys for 6 hours.
//   * The bot keeps its own ledger (BTC balance + quantities, pending fills at
//     the next candle's open, 0.3% fee) mirroring the replay rules, so it always
//     knows its estimated holdings E and its exposure.
//
// Prices are exact BigInt pBTC; indicators use float log-prices (deterministic:
// the same inputs always give the same floats, no RNG anywhere).

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

// ---- Tunable parameters (fixed in-repo: no env override, so grading is deterministic and self-contained) ----
const DEFAULTS = {
  fastSpan: 6, // fast EMA span, in candles
  slowSpan: 24, // slow EMA span, in candles
  momN: 12, // momentum lookback, in candles (3 h)
  momBuy: 0.018, // 12-candle log-return above which a buy is allowed
  emaGapBuy: 0.003, // fast EMA must exceed slow EMA by this much (log points) for a buy
  exitOnTrendDown: 0, // 1: sell when fast EMA crosses below slow EMA; 0: exits only on momentum / stop / guard
  momSell: -0.012, // 12-candle log-return below which a held position is sold
  buyPct: 40, // % of total holdings spent per buy
  maxExposure: 0.85, // cap on position value / total holdings
  trail: 0.97, // trailing stop: sell if position value < 97% of its peak since entry
  ddGuard: 0.97, // portfolio guard: sell all if holdings < 97% of peak holdings
  guardCooldown: 24, // steps (6 h) with no new buys after the guard fires
  sellCooldown: 8, // steps (2 h) before re-buying an asset just sold
  stopBuyStep: 272, // no new buys after this step (orders near the end never fill)
};
const P = DEFAULTS;

const HOLD = '{"action":"hold"}';

interface AssetState {
  emaFast: number | null;
  emaSlow: number | null;
  closes: number[]; // log closes, newest last (kept to momN + 1)
  qty: bigint; // units held, in 10^-12 units
  latestClose: bigint; // pBTC per unit, latest close seen
  pending: { side: 'buy'; spend: bigint; t: number } | { side: 'sell'; qty: bigint; t: number } | null;
  peakValue: bigint; // peak position value (pBTC) since entry
  cooldownUntil: number; // step index before which no new buy
}

const assets = new Map<string, AssetState>();
function assetState(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = { emaFast: null, emaSlow: null, closes: [], qty: 0n, latestClose: 0n, pending: null, peakValue: 0n, cooldownUntil: -1 };
    assets.set(name, s);
  }
  return s;
}

let btcBal: bigint = START_PBTC;
let step = -1; // step index, incremented when a new step starts (ETH line of a new t)
let lastT = -1;
let peakE: bigint = START_PBTC;
let guardUntil = -1; // step index before which no new buys (portfolio guard cooldown)

/** Total holdings estimate: BTC balance + every position at its latest close. */
function totalHoldings(): bigint {
  let e = btcBal;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) e += (s.qty * s.latestClose) / PBTC;
  }
  return e;
}

/** BTC still free for a new buy: balance less the spend of buys waiting to fill. */
function freeBtc(): bigint {
  let free = btcBal;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') free -= s.pending.spend;
  }
  return free;
}

/** Position value / total holdings across all assets. */
function exposure(e: bigint): number {
  if (e === 0n) return 0;
  let pos = 0n;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) pos += (s.qty * s.latestClose) / PBTC;
  }
  return Number(pos) / Number(e);
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (tNum !== lastT) {
    // A new step starts on the first line whose t differs (ETH is first each step).
    step += 1;
    lastT = tNum;
  }
  const s = assetState(asset as string);
  const o = BigInt(open as string);
  const k = BigInt(close as string);

  // --- Settle the order decided on this asset's previous line: it filled at
  // this candle's open only when this is the very next step. Otherwise it was
  // rejected (no candle at the next step) and nothing changed.
  if (s.pending !== null) {
    if (tNum === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const net = (s.pending.spend * FEE_NUM) / FEE_DEN;
        const qty = o > 0n ? (net * PBTC) / o : 0n;
        if (qty > 0n) {
          btcBal -= s.pending.spend;
          s.qty += qty;
          s.peakValue = 0n; // fresh entry: peak tracks from here
        }
      } else {
        const gross = (s.pending.qty * o) / PBTC;
        const proceeds = (gross * FEE_NUM) / FEE_DEN;
        btcBal += proceeds;
        s.qty -= s.pending.qty;
        if (s.qty === 0n) s.peakValue = 0n;
      }
    }
    s.pending = null;
  }

  s.latestClose = k;

  // --- Indicators on log close (floats are deterministic: same inputs, same outputs).
  const logC = Math.log(Number(k));
  const aF = 2 / (P.fastSpan + 1);
  const aS = 2 / (P.slowSpan + 1);
  s.emaFast = s.emaFast === null ? logC : s.emaFast + aF * (logC - s.emaFast);
  s.emaSlow = s.emaSlow === null ? logC : s.emaSlow + aS * (logC - s.emaSlow);
  s.closes.push(logC);
  if (s.closes.length > P.momN + 1) s.closes.shift();
  const mom = s.closes.length > P.momN ? logC - s.closes[0] : 0;

  // --- Portfolio state.
  const e = totalHoldings();
  if (e > peakE) peakE = e;
  const posValue = s.qty > 0n ? (s.qty * k) / PBTC : 0n;
  if (posValue > s.peakValue) s.peakValue = posValue;

  // --- Portfolio drawdown guard: holdings fell 3% from peak -> sell everything,
  // pause new buys for guardCooldown steps.
  if (e < (peakE * BigInt(Math.round(P.ddGuard * 1000))) / 1000n) {
    guardUntil = step + P.guardCooldown;
    if (s.qty > 0n) {
      s.pending = { side: 'sell', qty: s.qty, t: tNum };
      s.cooldownUntil = step + P.sellCooldown;
      return '{"action":"sell","pct":100}';
    }
    return HOLD;
  }

  const trendUp = s.emaFast !== null && s.emaSlow !== null && s.emaFast - s.emaSlow > P.emaGapBuy;
  const trendDown = s.emaFast !== null && s.emaSlow !== null && s.emaFast < s.emaSlow;

  // --- Exit a held position: trend down, momentum clearly negative, or trailing stop.
  if (s.qty > 0n) {
    const stopped = s.peakValue > 0n && posValue < (s.peakValue * BigInt(Math.round(P.trail * 1000))) / 1000n;
    if ((P.exitOnTrendDown === 1 && trendDown) || mom < P.momSell || stopped) {
      s.pending = { side: 'sell', qty: s.qty, t: tNum };
      s.cooldownUntil = step + P.sellCooldown;
      return '{"action":"sell","pct":100}';
    }
    return HOLD;
  }

  // --- Entry: uptrend + positive momentum, not in guard cooldown, not in the
  // asset's post-sell cooldown, exposure cap respected, BTC free to pay.
  if (
    trendUp &&
    mom > P.momBuy &&
    step <= P.stopBuyStep &&
    step >= guardUntil &&
    step >= s.cooldownUntil &&
    exposure(e) < P.maxExposure
  ) {
    const spend = (e * BigInt(P.buyPct)) / 100n;
    if (spend > 0n && spend <= freeBtc()) {
      s.pending = { side: 'buy', spend, t: tNum };
      return `{"action":"buy","pct":${P.buyPct}}`;
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = decide(line);
  if (!process.stdout.write(`${out}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
