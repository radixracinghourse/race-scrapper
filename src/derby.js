// derby.js — "Crypto Derby": coins race for 60 minutes; the three with
// the best % price change take 1st, 2nd and 3rd. It runs on the same
// RaceMarket contract as the races, with one runner number per coin.
//
// Results can be checked by anyone from public 1-minute candles:
//   start  = average of the 5 one-minute prices right after the start
//   finish = average of the 5 one-minute prices right before the end
//   change = finish / start - 1, per exchange; then the median
// Averages make a last-second push of a thin coin (XRD) far less useful,
// and the start window opens only after betting has closed.
// Every coin needs at least two exchanges that agree, otherwise nothing
// is submitted (and the race is eventually cancelled and refunded).
import { DERBY } from "./config.js";

const big = (number, symbol, name, color, kraken = `${symbol}USD`) => ({
  number, symbol, name, color, tolerance: 0.005,
  feeds: { binance: `${symbol}USDT`, coinbase: `${symbol}-USD`, kraken }
});
export const COINS = [
  big(1, "BTC", "Bitcoin", "#f7931a", "XBTUSD"),
  big(2, "ETH", "Ethereum", "#627eea"),
  big(3, "SOL", "Solana", "#9945ff"),
  big(4, "XRP", "XRP", "#5b6b7a"),
  big(5, "DOGE", "Dogecoin", "#c2a633", "XDGUSD"),
  big(6, "ADA", "Cardano", "#2a6fdb"),
  big(7, "LINK", "Chainlink", "#335dd2"),
  big(8, "AVAX", "Avalanche", "#e84142"),
  { number: 9, symbol: "XRD", name: "Radix", color: "#0a9b6c", tolerance: 0.015,
    feeds: { mexc: "XRDUSDT", gate: "XRD_USDT", kucoin: "XRD-USDT" } }
];
const COIN = Object.fromEntries(COINS.map(c => [c.number, c]));
export const coinSymbol = (n) => COIN[Number(n)]?.symbol || `№${n}`;
const MIN_COINS = 8;

export const CLOSE_LEAD_SEC = 120;  // betting closes 2 min before the start
const RESULT_DELAY_SEC = 60;        // let the last candle settle
const WINDOW_MIN = 5;
const MAX_STALE_SEC = 1800;         // a quiet market keeps its last price this long

export const isDerby = (race) => race?.game === "derby";
export const derbyDueAt = (race) => race.endUnix + RESULT_DELAY_SEC;

// ---------------------------------------------------------------
// Exchanges. Each returns [{ t: candleStartSec, close }].
// ---------------------------------------------------------------
async function getJson(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "radix-arena-derby", Accept: "application/json" },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const klines = (base) => async (sym, from, to) =>
  (await getJson(`${base}/api/v3/klines?symbol=${sym}&interval=1m&startTime=${from * 1000}&endTime=${to * 1000 - 1}&limit=500`))
    .map(k => ({ t: Math.floor(k[0] / 1000), close: parseFloat(k[4]) }));

export const EXCHANGES = {
  binance: { label: "Binance", gapMs: 0, candles: klines("https://data-api.binance.vision") },
  mexc: { label: "MEXC", gapMs: 0, candles: klines("https://api.mexc.com") },
  coinbase: {
    label: "Coinbase", gapMs: 150,
    async candles(sym, from, to) {
      const iso = (s) => new Date(s * 1000).toISOString();
      return (await getJson(`https://api.exchange.coinbase.com/products/${sym}/candles?granularity=60&start=${iso(from)}&end=${iso(to)}`))
        .map(k => ({ t: k[0], close: Number(k[4]) }));
    }
  },
  kraken: {
    label: "Kraken", gapMs: 1100, // public limit is about one call a second
    async candles(sym, from) {
      const d = await getJson(`https://api.kraken.com/0/public/OHLC?pair=${sym}&interval=1&since=${from - 60}`);
      if (d.error?.length) throw new Error(d.error.join(", "));
      const key = Object.keys(d.result || {}).find(k => k !== "last");
      return (d.result?.[key] || []).map(k => ({ t: Number(k[0]), close: parseFloat(k[4]) }));
    }
  },
  gate: {
    label: "Gate", gapMs: 0,
    async candles(sym, from, to) {
      return (await getJson(`https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${sym}&interval=1m&from=${from}&to=${to}`))
        .map(k => ({ t: Number(k[0]), close: parseFloat(k[2]) }));
    }
  },
  kucoin: {
    label: "KuCoin", gapMs: 0,
    async candles(sym, from, to) {
      const d = await getJson(`https://api.kucoin.com/api/v1/market/candles?type=1min&symbol=${sym}&startAt=${from}&endAt=${to}`);
      return (d.data || []).map(k => ({ t: Number(k[0]), close: parseFloat(k[2]) }));
    }
  }
};

// Close of the last 1-minute candle that had fully ended by T.
export function priceAt(candles, T) {
  let best = null;
  for (const c of candles) {
    if (!(c.close > 0) || c.t + 60 > T || c.t < T - MAX_STALE_SEC) continue;
    if (!best || c.t > best.t) best = c;
  }
  return best ? best.close : null;
}
// Average of the 5 one-minute prices ending at `to`.
function averageUntil(candles, to) {
  let sum = 0;
  for (let i = 0; i < WINDOW_MIN; i++) {
    const p = priceAt(candles, to - i * 60);
    if (!p) return null;
    sum += p;
  }
  return sum / WINDOW_MIN;
}

// -> { quotes: { coinNumber: { exchange: change } }, errors: { "exchange SYMBOL": message } }
export async function collectQuotes(start, end) {
  const quotes = {}, errors = {};
  await Promise.all(Object.entries(EXCHANGES).map(async ([ex, api]) => {
    for (const coin of COINS) {
      if (!coin.feeds[ex]) continue;
      try {
        const candles = await api.candles(coin.feeds[ex], start - MAX_STALE_SEC, end);
        const a = averageUntil(candles, start + WINDOW_MIN * 60), b = averageUntil(candles, end);
        if (!a || !b) throw new Error("no price data");
        (quotes[coin.number] ||= {})[ex] = b / a - 1;
      } catch (err) {
        errors[`${ex} ${coin.symbol}`] = err.message;
      }
      if (api.gapMs) await sleep(api.gapMs);
    }
  }));
  return { quotes, errors };
}

// One coin's change, or null when the exchanges can't settle it.
export function coinChange(number, quotes, minSources = 2) {
  const v = Object.values(quotes[number] || {}).sort((a, b) => a - b);
  if (v.length < minSources) return null;
  // With only two exchanges there is no majority: refuse to pick a side.
  if (minSources >= 2 && v.length === 2 && v[1] - v[0] > COIN[number].tolerance) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}
export const readableCoins = (quotes, minSources = 2) =>
  COINS.map(c => c.number).filter(n => coinChange(n, quotes, minSources) !== null);

// Ranks the given coins (all of them must have a price).
// -> { changes, order } | { ..., void: reason } | null
export function rank(quotes, coins, minSources = 2) {
  if (coins.length < 4) return null;
  const changes = {};
  for (const n of coins) {
    const c = coinChange(n, quotes, minSources);
    if (c === null) return null;
    changes[n] = c;
  }
  const order = [...coins].sort((a, b) => changes[b] - changes[a] || a - b);
  const tie = [0, 1, 2].some(i => Math.abs(changes[order[i]] - changes[order[i + 1]]) < 1e-12);
  return { changes, order, ...(tie ? { void: "dead heat" } : {}) };
}
export const enoughCoins = (coins) => coins.length >= MIN_COINS;

export const derbyCard = (coins) => ({
  horses: COINS.filter(c => coins.includes(c.number)).map(c => ({ number: c.number, name: c.symbol, sub: c.name, color: c.color }))
});

// ---------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------
function ukParts(unix) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  }).formatToParts(new Date(unix * 1000)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

// Adds the next derbies and drops old finished ones. Returns true if changed.
export function updateSchedule(races, now) {
  let changed = false;
  const step = DERBY.everyHours * 3600;
  let start = Math.ceil((now + CLOSE_LEAD_SEC) / step) * step;
  for (let i = 0; i < DERBY.upcoming; i++, start += step) {
    if (races.some(r => r.startUnix === start)) continue;
    races.push({
      raceId: `derby-${start}`, game: "derby", ...ukParts(start), title: `${DERBY.minutes}-minute sprint`,
      startUnix: start, endUnix: start + DERBY.minutes * 60
    });
    changed = true;
  }
  races.sort((a, b) => a.startUnix - b.startUnix);
  const open = (p) => p.pendingCreateIntent || (p.onChainRaceId && !p.finalized && !p.cancelled && !p.noBets);
  for (let i = races.length - 1; i >= 0; i--) {
    const r = races[i];
    if (r.endUnix < now - 7 * 86400 && ![r, ...Object.values(r.tokenPools || {})].some(open)) { races.splice(i, 1); changed = true; }
  }
  return changed;
}
