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
import { saveState, loadState } from "./persistence.js";
import { notifyCard, notifyResult, notifyFinalized, notifyCancelled, alertAdmin } from "./notify.js";
import {
  updateLeaderboard, getLeaderboard, getDailyStats, setBigPayoutHandler, getAccountHistory,
  getWeeklyStats, getSmartMoney, ticketsInRace, openTicketsOf
} from "./leaderboard.js";
import {
  initBot, watchTick, onPayout, dailyRecap, handleUpdate, registerWebhook, hourlyDigest, leaderboardPost,
  weeklyPost, dmRaceEvent, createLinkCode, getBotUsername
} from "./telegram-bot.js";
import { announce, keyboard, raceLink } from "./notify.js";
import { refreshTokenRaces, tokenRaceFor, allTokenRaces, metaFor, isXrd } from "./tokens.js";
import { TELEGRAM, WEEKLY_PRIZE_TEXT } from "./config.js";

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

function allMeetings() {
  return [...todaysCard, ...raceHistory];
}

function findRace(raceId, { includeHistory = false } = {}) {
  const pool = includeHistory ? allMeetings() : todaysCard;
  for (const meeting of pool) {
    const found = meeting.races.find(r => String(r.raceId) === String(raceId));
    if (found) return { meeting, race: found };
  }
  return null;
}

function persist() {
  return saveState(todaysCard, raceHistory);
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

// ---------------------------------------------------------------
// On-chain race creation
// ---------------------------------------------------------------

async function getValidatedHorseNumbers(race) {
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
  return withLock(`create:${race.raceId}`, async () => {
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

    const closeTimeUnix = ukLocalTimeToUnixSeconds(race.date, race.time) - 60;
    if (closeTimeUnix < nowSec() + 300) {
      race.createBlockedReason = "too close to the off";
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

    const token = tokenRaceFor(race.raceId);
    const { intentHash } = await submitCreateRaceAsync(horseNumbers, closeTimeUnix, token?.resource);
    race.paymentResource = token?.resource || null;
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

// Today's card, with token-race info attached to each race.
app.get("/api/races/today", (req, res) => {
  res.json(todaysCard.map(m => ({
    ...m,
    races: m.races.map(r => {
      const t = tokenRaceFor(r.raceId);
      return t ? { ...r, token: { symbol: t.symbol, resource: t.resource, iconUrl: t.iconUrl } } : r;
    })
  })));
});
app.get("/api/races/history", (req, res) => res.json(raceHistory));

// Adds token display info + smart money to a pool response.
async function enrich(resp, raceId) {
  const resource = resp.paymentResource || tokenRaceFor(raceId)?.resource || null;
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
  onChainRaceId: null, status: "NotTracked", totalPool: "0", finalizedPool: "0",
  refundPool: "0", refundAll: false, horseStakes: {}, nonRunners: [], result: null,
  closeTime: race ? ukLocalTimeToUnixSeconds(race.date, race.time) - 60 : null,
  serverTimeNow: nowSec(), reason: race?.createBlockedReason || null
});

// Read-only: never creates anything on-chain.
app.get("/api/races/:raceId/pool", async (req, res) => {
  try {
    const found = findRace(req.params.raceId, { includeHistory: true });
    if (!found) return res.status(404).json({ error: "Race not found" });
    const race = found.race;
    if (!race.onChainRaceId) return res.json(await enrich(NOT_TRACKED(race), race.raceId));
    const onchain = await readRace(race.onChainRaceId);
    if (!onchain) return res.json(await enrich(NOT_TRACKED(race), race.raceId));
    res.json(await enrich(poolResponse(race, onchain), race.raceId));
  } catch (err) {
    console.error("[api] pool error:", err.message);
    res.status(500).json({ error: "Could not load pool right now" });
  }
});

// Called by the UI right before a user's first bet on a race: opens
// the race on-chain (costs the server a small fee, once per race).
app.post("/api/races/:raceId/open", expensiveLimiter, async (req, res) => {
  try {
    const found = findRace(req.params.raceId);
    if (!found) return res.status(404).json({ error: "Race not found in today's card" });
    const race = found.race;
    await ensureOnChainRace(race);
    if (!race.onChainRaceId) {
      const reason = race.pendingCreateIntent
        ? "This race is being opened right now — try again in a few seconds."
        : `This race can't be opened for betting${race.createBlockedReason ? ` (${race.createBlockedReason})` : ""}.`;
      return res.status(409).json({ error: reason });
    }
    const onchain = await readRace(race.onChainRaceId);
    res.json(await enrich(onchain ? poolResponse(race, onchain) : { onChainRaceId: race.onChainRaceId, status: "Open" }, race.raceId));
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
    for (const m of allMeetings()) for (const r of m.races) if (r.onChainRaceId) ids.push(r.onChainRaceId);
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
  const { raceId } = req.params;
  const cached = raceCardCache.get(raceId);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return res.json(cached.data);
  try {
    const card = await fetchRaceCard(found.race.sourceUrl);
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
    for (const race of meeting.races) {
      if (race.onChainRaceId && !race.finalized && !race.cancelled && !race.noBets) {
        out.push({ meeting, race });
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

async function cancelRace(meeting, race, reason) {
  try {
    await submitCancelRace(race.onChainRaceId);
    race.cancelled = true;
    race.cancelReason = reason;
    console.warn(`[cancel] race ${race.onChainRaceId} (${meeting.course} ${race.time}) cancelled: ${reason} — bettors can claim refunds`);
    notifyCancelled(meeting.course, race, reason.split(":")[0]);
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
      const offTime = ukLocalTimeToUnixSeconds(race.date, race.time);
      if (nowSec() < offTime + 60) continue; // not off yet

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
      if (nowSec() > offTime + AUTO_CANCEL_AFTER_HOURS * 3600) {
        await cancelRace(meeting, race, `no confirmed result ${AUTO_CANCEL_AFTER_HOURS}h after the off`);
        continue;
      }

      try {
        if (!race.resultFirstSeenAt) {
          const rpOnly = rpResultFromRaw(await fetchRaceResultRaw(race.raceId, race.date));
          if (rpOnly) race.resultFirstSeenAt = Date.now();
        }
        const result = await fetchConfirmedResult(race.raceId, race.date, meeting.course, race.time, race.resultFirstSeenAt);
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
        notifyResult(meeting.course, race, { ...result, nonRunners }, onchain?.totalPool);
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
        notifyFinalized(meeting.course, race);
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
  readRaces,
  closeTimeOf: (r) => ukLocalTimeToUnixSeconds(r.date, r.time) - 60,
  getLeaderboard,
  getDailyStats,
  getWeeklyStats,
  getSmartMoney,
  ticketsInRace,
  openTicketsOf,
  metaFor,
  tokenRaceFor,
  raceLabel: (onChainId) => {
    for (const m of allMeetings()) for (const r of m.races) {
      if (r.onChainRaceId != null && String(r.onChainRaceId) === String(onChainId)) return `${r.time} ${m.course}`;
    }
    return `Race #${onChainId}`;
  }
});

// Token races: reload the operator's config every minute and announce
// newly added ones.
let knownTokenRaces = null;
async function syncTokenRaces() {
  try {
    const cfg = await refreshTokenRaces();
    const ids = Object.keys(cfg);
    if (knownTokenRaces) {
      for (const id of ids.filter(i => !knownTokenRaces.has(i))) {
        const f = findRace(id);
        if (!f) continue;
        announce(
          `🪙 <b>TOKEN RACE ANNOUNCED</b>\n🏇 <b>${f.race.time} ${f.meeting.course}</b>\nThis race takes bets in <b>${cfg[id].symbol}</b> only.`,
          keyboard([[[`🪙 Bet with ${cfg[id].symbol}`, raceLink(id)]]])
        );
      }
    }
    knownTokenRaces = new Set(ids);
  } catch (err) {
    console.warn("[tokens] sync failed:", err.message);
  }
}
cron.schedule("* * * * *", () => syncTokenRaces());
cron.schedule("50 21 * * 0", () => weeklyPost().catch(() => {}), { timezone: "Europe/London" });
cron.schedule("*/30 * * * * *", () => watchTick());
cron.schedule("45 21 * * *", () => dailyRecap(), { timezone: "Europe/London" });
cron.schedule("2 * * * *", () => hourlyDigest().catch(() => {}), { timezone: "Europe/London" });
cron.schedule("30 13 * * *", () => leaderboardPost().catch(() => {}), { timezone: "Europe/London" });

// ---------------------------------------------------------------
// Boot
// ---------------------------------------------------------------

(async () => {
  updateLeaderboard();
  registerWebhook();
  syncTokenRaces();
  try {
    await getRacesKvStore();
  } catch (err) {
    console.error("[startup] could not discover races KeyValueStore (is the component address right?):", err.message);
  }
  const resumed = await loadState();
  raceHistory = resumed.raceHistory || [];
  if (resumed.todaysCard) {
    todaysCard = resumed.todaysCard;
    console.log(`[startup] resumed ${todaysCard.length} meetings + ${raceHistory.length} archived`);
    return;
  }
  console.log("[startup] fetching today's card");
  await refreshTodaysCard();
})();

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`race-scraper listening on :${port}`));
