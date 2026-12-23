import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import cron from "node-cron";
import {
  NETWORK_NAME, COMPONENT, ORACLE_ACCOUNT, EAGER_CREATE, AUTO_CANCEL_AFTER_HOURS,
  ALLOWED_ORIGINS, UPSTASH_CONFIGURED
} from "./config.js";
import { fetchTodaysCard, fetchConfirmedResult, fetchRaceCard, fetchRaceResultRaw } from "./scraper.js";
import {
  submitCreateRaceAsync, getCreateRaceIdFromReceipt, getTxStatus, waitForCommit,
  submitRaceResult, submitFinalize, submitCancelRace,
  readRaces, readRace, getRacesKvStore, getOracleXrdBalance
} from "./oracle.js";
import { saveState, loadState, saveJson, loadJsonStrict } from "./persistence.js";
import {
  isDog, closeLeadOf, ukToday, fetchDogCard, fetchDogRace, debugDogRace, fetchDogResult, fetchResultList
} from "./greyhounds.js";
import { notifyCard, notifyResult, notifyFinalized, notifyCancelled, alertAdmin } from "./notify.js";
import {
  updateLeaderboard, getLeaderboard, getDailyStats, setBigPayoutHandler, getAccountHistory,
  getWeeklyStats, getSmartMoney, ticketsInRace, openTicketsOf
} from "./leaderboard.js";
import {
  initBot, watchTick, onPayout, dailyRecap, handleUpdate, registerWebhook, hourlyDigest, leaderboardPost,
  weeklyPost, dmRaceEvent, createLinkCode, getBotUsername, seasonTick, seasonDailyPost
} from "./telegram-bot.js";
import { announce, keyboard, raceLink, siteLink } from "./notify.js";
import { refreshPools, poolConfig, extraPoolsFor, poolAllowed, metaFor, isXrd, isOfficial, sortPools } from "./tokens.js";
import {
  isDerby, derbyCard, derbyDueAt, updateSchedule, collectQuotes, readableCoins, enoughCoins, rank, coinSymbol,
  COINS, CLOSE_LEAD_SEC
} from "./derby.js";
import { runnerLabel } from "./games.js";
import { TELEGRAM, WEEKLY_PRIZE_TEXT, GREYHOUNDS, DERBY } from "./config.js";

process.on("unhandledRejection", (err) => console.error("[fatal] unhandledRejection:", err));

console.log(`[startup] network=${NETWORK_NAME} component=${COMPONENT} oracle=${ORACLE_ACCOUNT}`);
if (!UPSTASH_CONFIGURED) {
  console.warn("[startup] ⚠️  UPSTASH not configured — race state is lost on every restart. Set it before going live.");
}

const app = express();
// Railway's edge adds X-Forwarded-For. Trust exactly 1 hop.
app.set("trust proxy", 1);
app.use(cors(ALLOWED_ORIGINS.length ? { origin: ALLOWED_ORIGINS } : {}));
app.use(express.json({ limit: "32kb" }));

const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false
});
app.use("/api/", generalLimiter);

// For endpoints that may create an on-chain race (costs XRD) or open a
// Puppeteer page (costs CPU/RAM).
const expensiveLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests to this endpoint, please slow down." }
});

// ---------------------------------------------------------------
// State
// ---------------------------------------------------------------

let todaysCard = [];
let raceHistory = []; // last 7 days of meetings

// Greyhound meetings live next to the horse card, so betting, token
// pools and settlement all run through the same code.
const DOGS_KEY = `race-scraper:${NETWORK_NAME}:${COMPONENT}:greyhounds`;
let dogMeetings = [];
let dogsReady = false; // true once the saved greyhound state was read

// Crypto Derby: one extra "meeting" whose races are the scheduled derbies.
const DERBY_KEY = `race-scraper:${NETWORK_NAME}:${COMPONENT}:derby`;
let derbyRaces = [];
let derbyReady = false;
const derbyMeetings = () => (derbyRaces.length ? [{ course: "Crypto Derby", game: "derby", races: derbyRaces }] : []);

function allMeetings() {
  return [...todaysCard, ...dogMeetings, ...derbyMeetings(), ...raceHistory];
}

function findRace(raceId, { includeHistory = false } = {}) {
  const pool = includeHistory ? allMeetings() : [...todaysCard, ...dogMeetings, ...derbyMeetings()];
  for (const meeting of pool) {
    const found = meeting.races.find(r => String(r.raceId) === String(raceId));
    if (found) return { meeting, race: found };
  }
  return null;
}

// A race's XRD pool is the race object itself; every extra token pool
// is a child object with the same raceId/date/time/sourceUrl, stored in
// race.tokenPools[resource]. All settlement code works on either.
function poolOf(race, resource) {
  if (isXrd(resource)) return race;
  race.tokenPools ||= {};
  return (race.tokenPools[resource] ||= {
    raceId: race.raceId, date: race.date, time: race.time, title: race.title,
    sourceUrl: race.sourceUrl, paymentResource: resource, isTokenPool: true,
    ...(isDog(race) ? { game: race.game, course: race.course, country: race.country } : {}),
    ...(isDerby(race) ? { game: race.game, startUnix: race.startUnix, endUnix: race.endUnix } : {})
  });
}

// The race plus all its token pools.
function poolsOf(race) {
  return [race, ...Object.values(race.tokenPools || {})];
}

// Every pool a race offers right now (XRD + configured token pools +
// any token pool that already has bets), with live totals.
// -> [{ symbol, resource, total, stakes }]
async function poolSummary(mainRace) {
  const resources = [...new Set([null, ...extraPoolsFor(mainRace.raceId), ...Object.keys(mainRace.tokenPools || {})])];
  const pools = resources.map(r => (isXrd(r) ? mainRace : (mainRace.tokenPools || {})[r] || { paymentResource: r }));
  const ids = pools.filter(p => p.onChainRaceId != null).map(p => p.onChainRaceId);
  const chain = ids.length ? await readRaces(ids).catch(() => ({})) : {};
  const out = [];
  for (let i = 0; i < pools.length; i++) {
    const meta = await metaFor(resources[i]);
    const oc = pools[i].onChainRaceId != null ? chain[String(pools[i].onChainRaceId)] : null;
    out.push({ symbol: meta.symbol, resource: meta.resource, official: isOfficial(meta.resource), total: oc ? parseFloat(oc.totalPool) || 0 : 0, stakes: oc?.horseStakes || {} });
  }
  return out;
}

// Never write before the saved state was read back: an early save would
// overwrite the stored horse races with an empty list.
let stateReady = false;
function persist() {
  return Promise.all([
    stateReady ? saveState(todaysCard, raceHistory) : null,
    dogsReady ? saveJson(DOGS_KEY, dogMeetings) : null,
    derbyReady ? saveJson(DERBY_KEY, derbyRaces) : null
  ]);
}

// One in-flight operation per key — stops two visitors opening the
// same race at the same moment from creating it on-chain twice.
const locks = new Map();
function withLock(key, fn) {
  if (locks.has(key)) return locks.get(key);
  const p = (async () => {
    try { return await fn(); } finally { locks.delete(key); }
  })();
  locks.set(key, p);
  return p;
}

// ---------------------------------------------------------------
// Time helpers — Racing Post times are UK local (Europe/London)
// ---------------------------------------------------------------

function londonOffsetMinutes(dateStr) {
  const refUTC = new Date(`${dateStr}T12:00:00Z`);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/London", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  const p = fmt.formatToParts(refUTC).reduce((acc, x) => { acc[x.type] = x.value; return acc; }, {});
  const londonAsIfUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return (londonAsIfUTC - refUTC.getTime()) / 60000;
}

function ukLocalTimeToUnixSeconds(dateStr, timeStr) {
  const offsetMin = londonOffsetMinutes(dateStr);
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  return Math.floor((Date.UTC(y, m - 1, d, hh, mm, 0) - offsetMin * 60000) / 1000);
}

const nowSec = () => Math.floor(Date.now() / 1000);

const offTimeOf = (race) => (isDerby(race) ? race.startUnix : ukLocalTimeToUnixSeconds(race.date, race.time));
const closeTimeOf = (race) => offTimeOf(race) - (isDerby(race) ? CLOSE_LEAD_SEC : isDog(race) ? closeLeadOf(race) : 60);
// Earliest moment a result can exist.
const resultDueAt = (race) => (isDerby(race) ? derbyDueAt(race) : offTimeOf(race) + (isDog(race) ? 120 : 60));
// Opening a race on-chain needs a little time before betting closes.
const openMarginOf = (race) => (isDog(race) || isDerby(race) ? 120 : 300);

// ---------------------------------------------------------------
// On-chain race creation
// ---------------------------------------------------------------

async function getValidatedHorseNumbers(race) {
  if (isDerby(race)) {
    const main = findRace(race.raceId, { includeHistory: true }).race;
    // Never take bets on a coin we could not settle; the first pool fixes the line-up.
    if (!main.coins) {
      const feeds = await derbyFeedCheck();
      if (!enoughCoins(feeds.coins)) throw new Error("price feeds are unavailable");
      main.coins = [...feeds.coins];
    }
    return main.coins;
  }
  if (isDog(race)) {
    const main = findRace(race.raceId, { includeHistory: true }).race;
    // The traps are frozen by the first pool, so every pool matches.
    if (!main.dogs) {
      const { horses } = await fetchDogRace(main);
      main.dogs = Object.fromEntries(horses.map(h => [h.number, h.name]));
    }
    return Object.keys(main.dogs).map(Number);
  }
  const { horses } = await fetchRaceCard(race.sourceUrl);
  const numbers = (horses || []).map(h => h.number);
  if (numbers.length < 2) throw new Error("fewer than 2 declared runners");
  if (numbers.some(n => !Number.isInteger(n) || n < 1 || n > 255)) {
    throw new Error("saddle-cloth numbers not published yet");
  }
  if (new Set(numbers).size !== numbers.length) throw new Error("duplicate saddle-cloth numbers");
  return numbers;
}

async function ensureOnChainRace(race) {
  if (race.onChainRaceId) return race;
  return withLock(`create:${race.raceId}:${race.paymentResource || "xrd"}`, async () => {
    if (race.onChainRaceId) return race;

    // Resume a creation that was submitted before (e.g. before a restart).
    if (race.pendingCreateIntent) {
      const st = await getTxStatus(race.pendingCreateIntent).catch(() => null);
      if (st?.status === "CommittedSuccess") {
        race.onChainRaceId = await getCreateRaceIdFromReceipt(race.pendingCreateIntent);
        race.pendingCreateIntent = null;
        await persist();
        console.log(`[create] recovered on-chain race ${race.onChainRaceId} for ${race.raceId}`);
        return race;
      }
      const ageMin = (Date.now() - (race.pendingCreateAt || 0)) / 60000;
      if ((st?.status === "Pending" || st?.status === "Unknown" || !st) && ageMin < 60) {
        return race; // still in flight — never submit a second one
      }
      race.pendingCreateIntent = null;
    }

    const closeTimeUnix = closeTimeOf(race);
    if (closeTimeUnix < nowSec() + openMarginOf(race)) {
      race.createBlockedReason = "too close to the off";
      return race;
    }
    if (isDog(race) && dogPoolsOpenedToday() >= GREYHOUNDS.maxPoolsPerDay) {
      race.createBlockedReason = "daily greyhound limit reached";
      return race;
    }

    let horseNumbers;
    try {
      horseNumbers = await getValidatedHorseNumbers(race);
    } catch (err) {
      race.createBlockedReason = err.message;
      console.warn(`[create] not opening ${race.raceId} yet: ${err.message}`);
      return race;
    }

    const { intentHash } = await submitCreateRaceAsync(horseNumbers, closeTimeUnix, race.paymentResource || undefined);
    race.pendingCreateIntent = intentHash;
    race.pendingCreateAt = Date.now();
    race.onChainHorses = horseNumbers;
    race.createBlockedReason = null;
    await persist();

    const st = await waitForCommit(intentHash);
    if (st.status !== "CommittedSuccess") {
      race.pendingCreateIntent = null;
      await persist();
      throw new Error(`create_race ${intentHash} failed: ${st.status} ${st.error_message || ""}`);
    }
    race.onChainRaceId = await getCreateRaceIdFromReceipt(intentHash);
    race.pendingCreateIntent = null;
    await persist();
    console.log(`[create] on-chain race ${race.onChainRaceId} for ${race.raceId} (${race.date} ${race.time})`);
    return race;
  });
}

// ---------------------------------------------------------------
// API
// ---------------------------------------------------------------

// Today's card; each race lists the extra token pools it offers.
app.get("/api/races/today", (req, res) => {
  const meta = poolConfig().meta || {};
  res.json(todaysCard.map(m => ({
    ...m,
    races: m.races.map(r => {
      const extra = extraPoolsFor(r.raceId);
      const global = new Set(poolConfig().all || []);
      return extra.length
        ? { ...r, extraPools: extra.map(res => ({ resource: res, symbol: meta[res]?.symbol || "TOKEN", scope: global.has(res) ? "all" : "race" })) }
        : r;
    })
  })));
});
app.get("/api/races/history", (req, res) => res.json(raceHistory));

// Greyhounds: today's meetings and the latest official winners.
app.get("/api/greyhounds", (req, res) => {
  const cfg = poolConfig();
  const global = new Set(cfg.all || []);
  const today = ukToday();
  const view = (r) => ({
    raceId: r.raceId, game: r.game, date: r.date, time: r.time, title: r.title, closeLeadSec: closeLeadOf(r),
    onChainRaceId: r.onChainRaceId, tokenPools: r.tokenPools,
    extraPools: extraPoolsFor(r.raceId).map(res => ({ resource: res, symbol: cfg.meta?.[res]?.symbol || "TOKEN", scope: global.has(res) ? "all" : "race" }))
  });
  const all = dogMeetings.map(m => ({ course: m.course, game: m.game, country: countryOf(m), date: m.date, races: m.races.map(view) }));
  res.json({
    enabled: GREYHOUNDS.enabled && dogsReady,
    meetings: all.filter(m => m.date === today),
    earlier: all.filter(m => m.date !== today), // only races that had bets, for My Bets labels
    winners: dogWinners
  });
});

// What the racecard reader sees on one page (public data only).
app.get("/api/greyhounds/debug", expensiveLimiter, async (req, res) => {
  try {
    const races = dogMeetings.flatMap(m => m.races);
    const race = races.find(r => r.raceId === req.query.race) || races.find(r => closeTimeOf(r) > nowSec() && (!req.query.country || countryOf(r) === req.query.country));
    if (!race) return res.json({ error: Object.values(dogsError).join("; ") || "no upcoming greyhound race loaded" });
    res.json({ race: `${race.time} ${race.course}`, ...(await debugDogRace(race)) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Crypto Derby: upcoming, running and recent races.
app.get("/api/derby", (req, res) => {
  const cfg = poolConfig();
  const global = new Set(cfg.all || []);
  const now = nowSec();
  res.json({
    enabled: DERBY.enabled && derbyReady,
    course: "Crypto Derby", game: "derby", minutes: DERBY.minutes, everyHours: DERBY.everyHours,
    coins: COINS.map(({ number, symbol, name, color }) => ({ number, symbol, name, color })),
    races: derbyRaces.map(r => ({
      raceId: r.raceId, game: r.game, date: r.date, time: r.time, title: r.title,
      startUnix: r.startUnix, endUnix: r.endUnix, onChainRaceId: r.onChainRaceId, tokenPools: r.tokenPools,
      live: now < r.endUnix + 3600 ? r.live : undefined,
      outcome: r.outcome && { order: r.outcome.order, changes: r.outcome.changes, void: r.outcome.void },
      extraPools: extraPoolsFor(r.raceId).map(res => ({ resource: res, symbol: cfg.meta?.[res]?.symbol || "TOKEN", scope: global.has(res) ? "all" : "race" }))
    }))
  });
});

// Adds token display info + smart money to a pool response.
async function enrich(resp) {
  const resource = resp.paymentResource || null;
  const meta = await metaFor(resource);
  resp.paymentResource = meta.resource;
  resp.token = { symbol: meta.symbol, name: meta.name, divisibility: meta.divisibility, iconUrl: meta.iconUrl, isXrd: isXrd(meta.resource) };
  resp.smartMoney = resp.onChainRaceId != null ? getSmartMoney(resp.onChainRaceId) : {};
  return resp;
}

function poolResponse(race, onchain) {
  return {
    paymentResource: onchain.paymentResource,
    onChainRaceId: race?.onChainRaceId ?? null,
    totalPool: onchain.totalPool,
    finalizedPool: onchain.finalizedPool,
    refundPool: onchain.refundPool,
    refundAll: onchain.refundAll,
    horseStakes: onchain.horseStakes,
    nonRunners: onchain.nonRunners,
    status: onchain.status,
    closeTime: onchain.closeTime,
    serverTimeNow: nowSec(),
    result: onchain.result
  };
}

// A race nobody has bet on yet is not on-chain (saves fees). The UI
// still lets people bet: the first bet opens it via POST /open.
const NOT_TRACKED = (race) => ({
  paymentResource: race?.paymentResource || null,
  onChainRaceId: null, status: "NotTracked", totalPool: "0", finalizedPool: "0",
  refundPool: "0", refundAll: false, horseStakes: {}, nonRunners: [], result: null,
  closeTime: race ? closeTimeOf(race) : null,
  openMarginSec: race ? openMarginOf(race) : 300,
  serverTimeNow: nowSec(), reason: race?.createBlockedReason || null
});

// Picks the pool for ?token=<resource> (XRD when absent).
function pickPool(found, token) {
  if (!found) return { error: [404, "Race not found"] };
  if (!poolAllowed(found.race.raceId, token)) return { error: [400, "This token has no pool on this race"] };
  return { pool: poolOf(found.race, token) };
}

async function poolView(pool) {
  if (!pool.onChainRaceId) return enrich(NOT_TRACKED(pool));
  const onchain = await readRace(pool.onChainRaceId);
  return enrich(onchain ? poolResponse(pool, onchain) : NOT_TRACKED(pool));
}

// Read-only: never creates anything on-chain.
app.get("/api/races/:raceId/pool", async (req, res) => {
  try {
    const { pool, error } = pickPool(findRace(req.params.raceId, { includeHistory: true }), req.query.token);
    if (error) return res.status(error[0]).json({ error: error[1] });
    res.json(await poolView(pool));
  } catch (err) {
    console.error("[api] pool error:", err.message);
    res.status(500).json({ error: "Could not load pool right now" });
  }
});

// Called by the UI right before a user's first bet on a race: opens
// the race on-chain (costs the server a small fee, once per race).
// Tokens that have a pool on EVERY race (the site-wide pool selector).
app.get("/api/pools", async (req, res) => {
  const cfg = poolConfig();
  res.json({
    global: sortPools(cfg.all || []).map(r => ({ resource: r, symbol: cfg.meta?.[r]?.symbol || "TOKEN", divisibility: cfg.meta?.[r]?.divisibility ?? 18, official: isOfficial(r) }))
  });
});

// All pools of a race (XRD + extra tokens), for the pool picker cards.
app.get("/api/races/:raceId/pools", async (req, res) => {
  try {
    const found = findRace(req.params.raceId, { includeHistory: true });
    if (!found) return res.status(404).json({ error: "Race not found" });
    const resources = [null, ...extraPoolsFor(found.race.raceId)];
    const pools = await Promise.all(resources.map(r => poolView(poolOf(found.race, r))));
    res.json(pools.map(p => ({
      paymentResource: p.paymentResource, token: p.token, totalPool: p.totalPool,
      status: p.status, onChainRaceId: p.onChainRaceId, official: isOfficial(p.paymentResource)
    })));
  } catch (err) {
    console.error("[api] pools error:", err.message);
    res.status(500).json({ error: "Could not load pools right now" });
  }
});

app.post("/api/races/:raceId/open", expensiveLimiter, async (req, res) => {
  try {
    const found = findRace(req.params.raceId);
    if (!found) return res.status(404).json({ error: "Race not found in today's card" });
    const token = req.query.token || req.body?.token || null;
    if (!poolAllowed(found.race.raceId, token)) return res.status(400).json({ error: "This token has no pool on this race" });
    const race = poolOf(found.race, token);
    await ensureOnChainRace(race);
    if (!race.onChainRaceId) {
      const reason = race.pendingCreateIntent
        ? "This race is being opened right now — try again in a few seconds."
        : `This race can't be opened for betting${race.createBlockedReason ? ` (${race.createBlockedReason})` : ""}.`;
      return res.status(409).json({ error: reason });
    }
    const onchain = await readRace(race.onChainRaceId);
    res.json(await enrich(onchain ? poolResponse(race, onchain) : { onChainRaceId: race.onChainRaceId, status: "Open", paymentResource: race.paymentResource }));
  } catch (err) {
    console.error("[api] open error:", err.message);
    res.status(500).json({ error: "Could not open this race right now, please try again." });
  }
});

app.get("/api/leaderboard", (req, res) => {
  if (req.query.period === "week") return res.json({ ...getWeeklyStats(20), prizeText: WEEKLY_PRIZE_TEXT || null });
  res.json({ ...getLeaderboard(), prizeText: WEEKLY_PRIZE_TEXT || null });
});

// One-time code for the website's "Get DM alerts" button.
app.post("/api/telegram/link-code", expensiveLimiter, (req, res) => {
  const account = String(req.body?.account || "");
  if (!/^account_[a-z0-9_]{20,100}$/.test(account)) return res.status(400).json({ error: "Bad account" });
  if (!TELEGRAM.token) return res.status(503).json({ error: "Telegram alerts are not enabled" });
  res.json(createLinkCode(account));
});
app.get("/api/telegram/bot", (req, res) => res.json({ username: getBotUsername() }));

// On-chain bet history of one account (works on any device).
app.get("/api/history/:account", (req, res) => {
  if (!/^account_[a-z0-9_]{20,100}$/.test(req.params.account)) return res.status(400).json({ error: "Bad account" });
  res.json(getAccountHistory(req.params.account));
});

// Telegram command webhook. The secret in the path proves the call
// comes from Telegram (only Telegram knows the registered URL).
app.post("/telegram/:secret", (req, res) => {
  if (!TELEGRAM.webhookSecret || req.params.secret !== TELEGRAM.webhookSecret) return res.sendStatus(404);
  res.sendStatus(200);
  handleUpdate(req.body).catch(err => console.warn("[bot] update failed:", err.message));
});

app.get("/api/onchain/race/:onChainRaceId/pool", async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.onChainRaceId)) return res.status(400).json({ error: "Bad race id" });
    const onchain = await readRace(req.params.onChainRaceId);
    if (!onchain) return res.status(404).json({ error: "Race not found on-chain" });
    res.json(await enrich(poolResponse({ onChainRaceId: req.params.onChainRaceId }, onchain)));
  } catch (err) {
    console.error("[api] onchain pool error:", err.message);
    res.status(500).json({ error: "Could not load pool right now" });
  }
});

// Batched on-chain lookups for "My Bets" (one request instead of N).
app.post("/api/onchain/races", async (req, res) => {
  try {
    const ids = (req.body?.ids || []).map(String).filter(id => /^\d+$/.test(id)).slice(0, 100);
    const races = await readRaces(ids);
    const out = {};
    for (const [id, r] of Object.entries(races)) out[id] = await enrich(poolResponse({ onChainRaceId: id }, r));
    res.json(out);
  } catch (err) {
    console.error("[api] onchain batch error:", err.message);
    res.status(500).json({ error: "Could not load races right now" });
  }
});

let volumeCache = { data: null, at: 0 };
app.get("/api/stats/total-volume", async (req, res) => {
  try {
    if (volumeCache.data && Date.now() - volumeCache.at < 60000) return res.json(volumeCache.data);
    const ids = [];
    for (const m of allMeetings()) for (const r of m.races) for (const p of poolsOf(r)) if (p.onChainRaceId) ids.push(p.onChainRaceId);
    const races = await readRaces(ids);
    let total = 0, raceCount = 0;
    for (const r of Object.values(races)) {
      if (!isXrd(r.paymentResource)) continue; // volume stat is XRD only
      const v = parseFloat(r.totalPool);
      if (v > 0) { total += v; raceCount++; }
    }
    volumeCache = { data: { totalVolume: total, raceCount }, at: Date.now() };
    res.json(volumeCache.data);
  } catch (err) {
    console.error("[api] volume error:", err.message);
    res.status(500).json({ error: "Could not load volume" });
  }
});

function rpResultFromRaw(raw) {
  if (!raw || raw.isResult !== true || !Array.isArray(raw.runners)) return null;
  const byPos = {};
  for (const r of raw.runners) {
    if (r.position === "1st") byPos[1] = parseInt(r.saddleCloth, 10);
    if (r.position === "2nd") byPos[2] = parseInt(r.saddleCloth, 10);
    if (r.position === "3rd") byPos[3] = parseInt(r.saddleCloth, 10);
  }
  if (!byPos[1] || !byPos[2] || !byPos[3]) return null;
  return { first: byPos[1], second: byPos[2], third: byPos[3] };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

app.get("/api/races/:raceId/racing-post-result", expensiveLimiter, async (req, res) => {
  try {
    if (!DATE_RE.test(req.query.date || "")) return res.status(400).json({ error: "Bad date" });
    const raw = await fetchRaceResultRaw(req.params.raceId, req.query.date);
    res.json({ result: rpResultFromRaw(raw) });
  } catch (err) {
    res.status(500).json({ error: "Could not load result" });
  }
});

app.post("/api/races/racing-post-results-batch", expensiveLimiter, async (req, res) => {
  try {
    const items = (req.body?.races || [])
      .filter(r => r && r.raceId && DATE_RE.test(r.date || ""))
      .slice(0, 40);
    // Only dates we actually track — stops random dates triggering scrapes.
    const knownDates = new Set();
    for (const m of allMeetings()) for (const r of m.races) knownDates.add(r.date);
    const results = await Promise.all(items.map(async ({ raceId, date }) => {
      if (!knownDates.has(date)) return { raceId, result: null };
      try {
        return { raceId, result: rpResultFromRaw(await fetchRaceResultRaw(raceId, date)) };
      } catch {
        return { raceId, result: null };
      }
    }));
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: "Could not load results" });
  }
});

const raceCardCache = new Map();
app.get("/api/races/:raceId/card", expensiveLimiter, async (req, res) => {
  const found = findRace(req.params.raceId);
  if (!found) return res.status(404).json({ error: "Race not found in today's card" });
  if (isDerby(found.race)) {
    const coins = found.race.coins || (derbyFeeds && enoughCoins(derbyFeeds.coins) ? derbyFeeds.coins : COINS.map(c => c.number));
    return res.json(derbyCard(coins));
  }
  const { raceId } = req.params;
  const cached = raceCardCache.get(raceId);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return res.json(cached.data);
  try {
    const card = isDog(found.race) ? await fetchDogRace(found.race) : await fetchRaceCard(found.race.sourceUrl);
    raceCardCache.set(raceId, { data: card, at: Date.now() });
    res.json(card);
  } catch (err) {
    res.status(500).json({ error: "Could not load runners" });
  }
});

let statusCache = { data: null, at: 0 };
app.get("/api/status", async (req, res) => {
  if (statusCache.data && Date.now() - statusCache.at < 30000) return res.json(statusCache.data);
  let oracleXrd = null;
  try { oracleXrd = await getOracleXrdBalance(); } catch {}
  statusCache = {
    data: {
      network: NETWORK_NAME,
      component: COMPONENT,
      oracleAccount: ORACLE_ACCOUNT,
      oracleXrd,
      persistence: UPSTASH_CONFIGURED ? "upstash" : "memory-only",
      meetingsToday: todaysCard.length,
      derby: { enabled: DERBY.enabled, ready: derbyReady, coins: derbyFeeds?.coins.map(coinSymbol) || null, errors: derbyFeeds?.errors || null },
      greyhounds: {
        enabled: GREYHOUNDS.enabled, ready: dogsReady, date: dogMeetings.at(-1)?.date || null,
        racesToday: Object.fromEntries(["GB", "IE"].map(c => [c, dogMeetings.filter(m => m.date === ukToday() && countryOf(m) === c).reduce((n, m) => n + m.races.length, 0)])),
        poolsOpenedToday: dogPoolsOpenedToday(), lastError: dogsError
      },
      lastResultTick,
      lastFinalizeTick
    },
    at: Date.now()
  };
  res.json(statusCache.data);
});

app.get("/health", (req, res) => res.json({ ok: true }));

// ---------------------------------------------------------------
// Scheduled jobs
// ---------------------------------------------------------------

// Daily restart (4am UK) clears slow Puppeteer leaks. Non-zero exit so
// Railway always restarts the container (railway.json also sets
// restartPolicyType ALWAYS).
cron.schedule("0 4 * * *", () => {
  console.log("[maintenance] scheduled daily restart");
  process.exit(1);
}, { timezone: "Europe/London" });

async function refreshTodaysCard() {
  let newCard;
  try {
    newCard = await fetchTodaysCard();
  } catch (err) {
    console.error("[card] FAILED to fetch today's card — keeping previous card:", err.message);
    return;
  }
  if (!newCard || newCard.length === 0) {
    console.error("[card] no meetings returned — keeping previous card");
    return;
  }
  const oldDate = todaysCard[0]?.races?.[0]?.date;
  const newDate = newCard[0]?.races?.[0]?.date;
  if (todaysCard.length > 0 && oldDate !== newDate) {
    raceHistory.push(...todaysCard);
  } else if (todaysCard.length > 0) {
    // Same day re-fetch: keep the existing race objects (they carry
    // on-chain ids and settlement state) and only refresh scraped data.
    const old = new Map();
    for (const m of todaysCard) for (const r of m.races) old.set(String(r.raceId), r);
    for (const m of newCard) {
      m.races = m.races.map(r => {
        const prev = old.get(String(r.raceId));
        if (!prev) return r;
        old.delete(String(r.raceId));
        return Object.assign(prev, r);
      });
    }
    // Races that vanished from the new card but are on-chain must not
    // be forgotten — park them in history so they still settle.
    const orphans = [...old.values()].filter(r => r.onChainRaceId);
    if (orphans.length) raceHistory.push({ course: "Earlier card", races: orphans });
  }
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  raceHistory = raceHistory.filter(m => m.races.some(r => new Date(`${r.date}T00:00:00Z`).getTime() >= cutoff));
  const isNewDay = oldDate !== newDate;
  todaysCard = newCard;
  await persist();
  console.log(`[card] loaded ${todaysCard.length} meetings`);
  if (isNewDay) notifyCard(todaysCard);

  if (EAGER_CREATE) {
    for (const meeting of todaysCard) {
      for (const race of meeting.races) {
        try { await ensureOnChainRace(race); }
        catch (err) { console.error(`[card] create failed for ${meeting.course} ${race.time}:`, err.message); }
      }
    }
  }
}

cron.schedule("0 6 * * *", () => refreshTodaysCard(), { timezone: "Europe/London" });

// Races that still need work (result / finalize / cancel), across
// today AND history — a late evening race must still settle after the
// 6am card rollover moves it into history.
function unsettledRaces() {
  const out = [];
  for (const meeting of allMeetings()) {
    for (const r of meeting.races) {
      for (const race of poolsOf(r)) {
        if (race.onChainRaceId && !race.finalized && !race.cancelled && !race.noBets) {
          out.push({ meeting, race });
        }
      }
    }
  }
  return out;
}

function syncFromChain(race, onchain) {
  if (!onchain) return;
  if (onchain.status === "Finalized") race.finalized = true;
  if (onchain.status === "Cancelled") race.cancelled = true;
  if (onchain.status === "ResultSubmitted" && !race.resultSubmitted) {
    race.resultSubmitted = true;
    race.resultSubmittedAt = race.resultSubmittedAt || Date.now();
  }
}

// Group announcements once per real race (not once per token pool).
const announcedResult = new Set();
const announcedSettled = new Set();

async function cancelRace(meeting, race, reason) {
  try {
    await submitCancelRace(race.onChainRaceId);
    race.cancelled = true;
    race.cancelReason = reason;
    console.warn(`[cancel] race ${race.onChainRaceId} (${meeting.course} ${race.time}) cancelled: ${reason} — bettors can claim refunds`);
    const sym = race.isTokenPool ? (await metaFor(race.paymentResource)).symbol : null;
    notifyCancelled(meeting.course, race, reason.split(":")[0] + (sym ? ` · ${sym} pool` : ""));
    dmRaceEvent("cancelled", meeting.course, race);
  } catch (err) {
    console.error(`[cancel] FAILED for race ${race.onChainRaceId}:`, err.message);
    const onchain = await readRace(race.onChainRaceId).catch(() => null);
    syncFromChain(race, onchain);
  }
  await persist();
}

let lastResultTick = null;
let resultTickRunning = false;

cron.schedule("*/30 * * * * *", async () => {
  if (resultTickRunning) return; // never overlap — prevents double submissions
  resultTickRunning = true;
  try {
    const pending = unsettledRaces().filter(({ race }) => !race.resultSubmitted);
    if (pending.length === 0) return;
    const onchainMap = await readRaces(pending.map(p => p.race.onChainRaceId));

    for (const { meeting, race } of pending) {
      const dueAt = resultDueAt(race);
      if (nowSec() < dueAt) continue; // not off yet / still running

      const onchain = onchainMap[String(race.onChainRaceId)];
      syncFromChain(race, onchain);
      if (race.finalized || race.cancelled || race.resultSubmitted) { await persist(); continue; }

      // No bets → nothing to settle, don't spend fees on it.
      if (onchain && parseFloat(onchain.totalPool) === 0) {
        race.noBets = true;
        await persist();
        continue;
      }

      if (race.resultSubmitFailed) {
        await cancelRace(meeting, race, `result rejected on-chain: ${race.resultSubmitError || ""}`);
        continue;
      }
      if (nowSec() > dueAt + AUTO_CANCEL_AFTER_HOURS * 3600) {
        await cancelRace(meeting, race, `no confirmed result ${AUTO_CANCEL_AFTER_HOURS}h after the off`);
        continue;
      }

      try {
        let result;
        if (isDerby(race)) {
          const outcome = findRace(race.raceId, { includeHistory: true }).race.outcome;
          if (outcome?.void) { await cancelRace(meeting, race, outcome.void); continue; }
          if (outcome) result = { first: outcome.order[0], second: outcome.order[1], third: outcome.order[2], nonRunners: [], changes: outcome.changes };
        } else if (isDog(race)) {
          result = await stableDogResult(findRace(race.raceId, { includeHistory: true }).race);
          if (result?.cancel) { await cancelRace(meeting, race, result.cancel); continue; }
        } else {
        if (!race.resultFirstSeenAt) {
          const rpOnly = rpResultFromRaw(await fetchRaceResultRaw(race.raceId, race.date));
          if (rpOnly) race.resultFirstSeenAt = Date.now();
        }
        result = await fetchConfirmedResult(race.raceId, race.date, meeting.course, race.time, race.resultFirstSeenAt);
        }
        if (!result) continue;

        // Only non-runners that were actually registered on-chain.
        const registered = new Set(onchain?.horses || race.onChainHorses || []);
        const nonRunners = (result.nonRunners || []).filter(n => registered.has(n));

        console.log(`[result] ${meeting.course} ${race.time}:`, result);
        await submitRaceResult(race.onChainRaceId, result.first, result.second, result.third, nonRunners);
        race.resultSubmitted = true;
        race.resultSubmittedAt = Date.now();
        race.submittedResult = { ...result, nonRunners };
        await persist();
        if (!announcedResult.has(race.raceId)) {
          announcedResult.add(race.raceId);
          const main = findRace(race.raceId, { includeHistory: true })?.race || race;
          notifyResult(meeting.course, race, { ...result, nonRunners }, await poolSummary(main));
        }
        dmRaceEvent("result", meeting.course, race, { result: { ...result, nonRunners } });
      } catch (err) {
        if (err.message && err.message.includes("CommittedFailure")) {
          console.error(`[result] REJECTED on-chain for ${meeting.course} ${race.time}: ${err.message}`);
          race.resultSubmitFailed = true;
          race.resultSubmitError = err.message.slice(0, 300);
          await persist();
          continue;
        }
        console.error(`[result] failed for ${meeting.course} ${race.time}:`, err.message);
      }
    }
  } catch (err) {
    console.error("[result] tick failed:", err.message);
  } finally {
    lastResultTick = new Date().toISOString();
    resultTickRunning = false;
  }
});

let lastFinalizeTick = null;
let finalizeTickRunning = false;
const DISPUTE_WINDOW_MS = 10 * 60 * 1000;

cron.schedule("*/2 * * * *", async () => {
  if (finalizeTickRunning) return;
  finalizeTickRunning = true;
  try {
    const ready = unsettledRaces().filter(({ race }) =>
      race.resultSubmitted && Date.now() - (race.resultSubmittedAt || 0) >= DISPUTE_WINDOW_MS + 30000
    );
    for (const { meeting, race } of ready) {
      try {
        await submitFinalize(race.onChainRaceId);
        race.finalized = true;
        console.log(`[finalize] race ${race.onChainRaceId} (${meeting.course} ${race.time}) finalized`);
        if (!announcedSettled.has(race.raceId)) {
          announcedSettled.add(race.raceId);
          notifyFinalized(meeting.course, race);
        }
        dmRaceEvent("settled", meeting.course, race);
      } catch (err) {
        console.error(`[finalize] failed for race ${race.onChainRaceId}:`, err.message);
        const onchain = await readRace(race.onChainRaceId).catch(() => null);
        syncFromChain(race, onchain);
      }
      await persist();
    }
  } catch (err) {
    console.error("[finalize] tick failed:", err.message);
  } finally {
    lastFinalizeTick = new Date().toISOString();
    finalizeTickRunning = false;
  }
});

// ---------------------------------------------------------------
// Greyhounds: card, winners, stable results
// ---------------------------------------------------------------
const countryOf = (x) => x.country || "GB";
const dogsError = {}; // country -> message
let dogWinners = [];
const dogCardAt = {}; // country -> { at, ok, count }
let dogsTickRunning = false;

function dogPoolsOpenedToday() {
  const today = ukToday();
  return dogMeetings.filter(m => m.date === today).flatMap(m => m.races).flatMap(poolsOf)
    .filter(p => p.onChainRaceId || p.pendingCreateIntent).length;
}

// GBGB fills a result in over a minute or two. Only accept it once two
// reads at least a minute apart say exactly the same.
const dogReads = new Map(); // raceId -> { json, at }
async function stableDogResult(main) {
  const result = await fetchDogResult(main);
  if (!result) { dogReads.delete(main.raceId); return null; }
  const json = JSON.stringify(result);
  const prev = dogReads.get(main.raceId);
  if (!prev || prev.json !== json) { dogReads.set(main.raceId, { json, at: Date.now() }); return null; }
  return Date.now() - prev.at >= 60000 ? result : null;
}

async function mergeDogCard(country, fresh) {
  const mine = dogMeetings.filter(m => countryOf(m) === country);
  // Keep existing race objects: they carry on-chain ids and state.
  const old = new Map(mine.flatMap(m => m.races).map(r => [r.raceId, r]));
  const freshIds = new Set(fresh.flatMap(m => m.races).map(r => r.raceId));
  for (const m of fresh) m.races = m.races.map(r => {
    const prev = old.get(r.raceId);
    // Never move the off time of a race that is already on-chain.
    return !prev ? r : poolsOf(prev).some(p => p.onChainRaceId || p.pendingCreateIntent) ? prev : Object.assign(prev, r);
  });
  // Anything else is only kept if it was opened on-chain (max 7 days once settled).
  const done = (p) => p.finalized || p.cancelled || p.noBets;
  const keep = mine.map(m => ({
    ...m, races: m.races.filter(r => !freshIds.has(r.raceId) &&
      poolsOf(r).some(p => p.pendingCreateIntent || (p.onChainRaceId && (!done(p) || Date.now() - Date.parse(`${r.date}T00:00:00Z`) < 7 * 86400e3))))
  })).filter(m => m.races.length);
  dogMeetings = [...dogMeetings.filter(m => countryOf(m) !== country), ...keep, ...fresh];
  await persist();
  console.log(`[dogs] ${country} card: ${fresh.length} meetings, ${freshIds.size} races`);
}

async function dogsTick() {
  if (!GREYHOUNDS.enabled || !stateReady || dogsTickRunning) return;
  dogsTickRunning = true;
  try {
    if (!dogsReady) {
      dogMeetings = (await loadJsonStrict(DOGS_KEY)) || [];
      dogsReady = true;
    }
    const today = ukToday();
    // UK and Ireland load on their own: trouble with one never hides the other.
    for (const country of ["GB", "IE"]) {
      const last = dogCardAt[country];
      const every = !last ? 0 : !last.ok ? 10 * 60e3 : last.count && last.date === today ? 3 * 3600e3 : 45 * 60e3;
      if (last && Date.now() - last.at < every && last.date === today) continue;
      try {
        const fresh = await fetchDogCard(country, today);
        await mergeDogCard(country, fresh);
        dogCardAt[country] = { at: Date.now(), ok: true, count: fresh.length, date: today };
        delete dogsError[country];
      } catch (err) {
        dogCardAt[country] = { at: Date.now(), ok: false, date: today };
        dogsError[country] = err.message;
        console.error(`[dogs] ${country} card failed:`, err.message);
      }
    }
    dogWinners = (await fetchResultList(today)).slice(0, 10).map(i => ({
      time: String(i.raceTime).slice(0, 5), course: i.trackName, trap: Number(i.trapNumber), dog: i.dogName
    }));
    delete dogsError.tick;
  } catch (err) {
    dogsError.tick = err.message;
    console.error("[dogs] tick failed:", err.message);
  } finally {
    dogsTickRunning = false;
  }
}
cron.schedule("20 */3 * * * *", () => dogsTick());

// ---------------------------------------------------------------
// Crypto Derby: schedule, live standings, outcome
// ---------------------------------------------------------------
let derbyFeeds = null; // { coins: [readable numbers], errors, at }
let derbyTickRunning = false;

async function derbyFeedCheck() {
  if (derbyFeeds && Date.now() - derbyFeeds.at < 6 * 60 * 1000) return derbyFeeds;
  const end = Math.floor(nowSec() / 60) * 60 - 60;
  const { quotes, errors } = await collectQuotes(end - 900, end);
  derbyFeeds = { coins: readableCoins(quotes), errors, at: Date.now() };
  if (derbyFeeds.coins.length < COINS.length) console.warn("[derby] feeds missing:", JSON.stringify(errors));
  return derbyFeeds;
}

async function derbyTick() {
  if (!DERBY.enabled || !stateReady || derbyTickRunning) return;
  derbyTickRunning = true;
  try {
    if (!derbyReady) {
      derbyRaces = (await loadJsonStrict(DERBY_KEY)) || [];
      derbyReady = true;
    }
    const now = nowSec();
    let changed = updateSchedule(derbyRaces, now);

    for (const r of derbyRaces) {
      const coins = r.coins || null; // fixed once the race is on-chain
      // live standings once a minute while the race runs
      if (now >= r.startUnix + 660 && now < r.endUnix && (!r.live || now - r.live.at >= 60)) {
        const { quotes } = await collectQuotes(r.startUnix, Math.floor(now / 60) * 60 - 60);
        const live = rank(quotes, coins || readableCoins(quotes, 1), 1);
        if (live) r.live = { changes: live.changes, order: live.order, at: now };
      }
      // final outcome, retried every minute (exchanges keep hours of candles)
      if (now >= derbyDueAt(r) && !r.outcome && now < r.endUnix + 5 * 3600 && now - (r.triedAt || 0) >= 60) {
        r.triedAt = now;
        const { quotes, errors } = await collectQuotes(r.startUnix, r.endUnix);
        const outcome = rank(quotes, coins || readableCoins(quotes), 2);
        if (outcome) {
          r.outcome = { ...outcome, quotes };
          delete r.live;
          changed = true;
          console.log(`[derby] ${r.date} ${r.time}: ${outcome.order.map(coinSymbol).join(" > ")}`);
        } else {
          console.warn(`[derby] ${r.date} ${r.time}: no agreed result yet`, JSON.stringify(errors));
        }
      }
      // XRD is a thin market: tell the operator when a pool gets big
      // enough that pushing its price could pay off.
      if (r.onChainRaceId && !r.bigPoolAlert && now >= closeTimeOf(r) && now < r.endUnix) {
        const pool = await readRace(r.onChainRaceId).catch(() => null);
        if (pool) {
          r.bigPoolAlert = true;
          if (parseFloat(pool.totalPool) >= 250000) alertAdmin(`Big Crypto Derby pool: <b>${Math.round(pool.totalPool)} XRD</b> (${r.time} UK). Keep an eye on the XRD price until it ends.`);
        }
      }
    }
    if (changed) await persist();
    await derbyFeedCheck(); // keeps the check warm, so opening a race is fast
  } catch (err) {
    console.error("[derby] tick failed:", err.message);
  } finally {
    derbyTickRunning = false;
  }
}
cron.schedule("15,45 * * * * *", () => derbyTick());

// Hourly oracle balance check — the server pays every fee.
cron.schedule("15 * * * *", async () => {
  try {
    const bal = await getOracleXrdBalance();
    if (bal < 100) {
      console.warn(`[balance] ⚠️  oracle account low on XRD: ${bal.toFixed(2)} — top it up!`);
      alertAdmin(`Server account low on XRD: <b>${bal.toFixed(2)}</b> — top it up: <code>${ORACLE_ACCOUNT}</code>`);
    }
    else console.log(`[balance] oracle XRD: ${bal.toFixed(2)}`);
  } catch (err) {
    console.error("[balance] check failed:", err.message);
  }
});

// Leaderboard scan every minute (also drives 💰 big-win alerts).
setBigPayoutHandler(onPayout);
cron.schedule("* * * * *", () => updateLeaderboard());

// Telegram community bot.
initBot({
  getMeetings: () => todaysCard,
  getDogs: () => dogMeetings,
  getDerby: derbyMeetings,
  readRaces,
  closeTimeOf,
  getLeaderboard,
  getDailyStats,
  getWeeklyStats,
  getSmartMoney,
  ticketsInRace,
  openTicketsOf,
  metaFor,
  poolsOf,
  extraPoolSymbols: (raceId) => extraPoolsFor(raceId).map(r => poolConfig().meta?.[r]?.symbol || "TOKEN"),
  poolSummary,
  runnerLabelFor: (onChainId, n) => {
    for (const m of allMeetings()) for (const r of m.races) for (const p of poolsOf(r)) {
      if (p.onChainRaceId != null && String(p.onChainRaceId) === String(onChainId)) return runnerLabel(r, n);
    }
    return `№${n}`;
  },
  raceLabel: (onChainId) => {
    for (const m of allMeetings()) for (const r of m.races) for (const p of poolsOf(r)) {
      if (p.onChainRaceId != null && String(p.onChainRaceId) === String(onChainId)) return `${r.time} ${m.course}`;
    }
    return `Race #${onChainId}`;
  }
});

// Token pools: reload the operator's config every minute and announce
// newly added pools.
let knownPools = null;
let knownOfficial;
async function syncPools() {
  try {
    const cfg = await refreshPools();
    if (knownOfficial !== undefined && cfg.official && cfg.official !== knownOfficial) {
      const sym = cfg.meta?.[cfg.official]?.symbol || "TOKEN";
      announce(`⭐ <b>${sym} is the official Radix Arena token</b>\nThe <b>${sym}</b> pool now sits right next to XRD on every race. Back your horse with ${sym}!`,
        keyboard([[[`⭐ Bet with ${sym}`, siteLink()]]]));
    }
    knownOfficial = cfg.official || null;
    const keys = new Set([
      ...(cfg.all || []).map(r => `all|${r}`),
      ...Object.entries(cfg.byRace || {}).flatMap(([id, list]) => list.map(r => `${id}|${r}`))
    ]);
    if (knownPools) {
      for (const key of keys) {
        if (knownPools.has(key)) continue;
        const [scope, resource] = key.split("|");
        const sym = cfg.meta?.[resource]?.symbol || "TOKEN";
        if (scope === "all") {
          announce(`🪙 <b>NEW ${sym} POOLS</b>\nEvery race now has a <b>${sym}</b> pool next to the XRD pool. Pick the pool card and bet with ${sym}!`,
            keyboard([[[`🪙 Bet with ${sym}`, siteLink()]]]));
        } else {
          const f = findRace(scope);
          if (!f) continue;
          announce(`🪙 <b>NEW ${sym} POOL</b>\n🏇 <b>${f.race.time} ${f.meeting.course}</b> now has a <b>${sym}</b> pool next to the XRD pool.`,
            keyboard([[[`🪙 Bet with ${sym}`, raceLink(scope)]]]));
        }
      }
    }
    knownPools = keys;
  } catch (err) {
    console.warn("[pools] sync failed:", err.message);
  }
}
cron.schedule("* * * * *", () => syncPools());
cron.schedule("50 21 * * 0", () => weeklyPost().catch(() => {}), { timezone: "Europe/London" });
cron.schedule("*/30 * * * * *", () => watchTick());
cron.schedule("45 21 * * *", () => dailyRecap(), { timezone: "Europe/London" });
cron.schedule("2 * * * *", () => hourlyDigest().catch(() => {}), { timezone: "Europe/London" });
cron.schedule("30 13 * * *", () => leaderboardPost().catch(() => {}), { timezone: "Europe/London" });
cron.schedule("1-59/2 * * * *", () => seasonTick());
cron.schedule("0 20 * * *", () => seasonDailyPost(), { timezone: "Europe/London" });

// ---------------------------------------------------------------
// Boot
// ---------------------------------------------------------------

(async () => {
  updateLeaderboard();
  registerWebhook();
  syncPools();
  try {
    await getRacesKvStore();
  } catch (err) {
    console.error("[startup] could not discover races KeyValueStore (is the component address right?):", err.message);
  }
  const resumed = await loadState();
  raceHistory = resumed.raceHistory || [];
  if (resumed.todaysCard) todaysCard = resumed.todaysCard;
  stateReady = true;
  setTimeout(() => dogsTick(), 20000); // after the horse card, one browser job at a time
  if (resumed.todaysCard) {
    console.log(`[startup] resumed ${todaysCard.length} meetings + ${raceHistory.length} archived`);
    return;
  }
  console.log("[startup] fetching today's card");
  await refreshTodaysCard();
})();

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`race-scraper listening on :${port}`));
