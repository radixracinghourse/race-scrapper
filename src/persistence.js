// persistence.js — saves/loads todaysCard + raceHistory state to
// Upstash Redis (via REST API over plain HTTPS) instead of the
// local filesystem. This survives Railway restarts/redeploys
// reliably, since it's an external service unaffected by the
// container being wiped — no Railway Volume needed.

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

// Scoped per network + component: a new deployment never inherits
// on-chain race ids from an old contract (e.g. stokenet -> mainnet).
const STATE_KEY = `race-scraper:${process.env.RADIX_NETWORK || "stokenet"}:${process.env.RACE_MARKET_COMPONENT || "none"}:state`;

// Commands are sent as a JSON body (not in the URL path) — the saved
// state can be hundreds of KB, far beyond safe URL lengths.
async function upstashCommand(...args) {
  const res = await fetch(UPSTASH_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(args)
  });
  if (!res.ok) throw new Error(`Upstash error ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.result;
}

export async function saveState(todaysCard, raceHistory) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) {
    console.warn("[persistence] Upstash not configured — state will not survive a restart");
    return;
  }
  try {
    const payload = {
      savedAt: new Date().toISOString(),
      date: new Date().toISOString().slice(0, 10),
      todaysCard,
      raceHistory: raceHistory || []
    };
    await upstashCommand("SET", STATE_KEY, JSON.stringify(payload));
  } catch (err) {
    console.error("[persistence] failed to save state:", err.message);
  }
}

// Returns { todaysCard, raceHistory } — todaysCard only if it's from
// TODAY (UTC), since races and their on-chain IDs are date-specific.
// raceHistory is returned regardless of date (it's meant to
// accumulate across days).
export async function loadState() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) {
    console.warn("[persistence] Upstash not configured — starting with empty state");
    return { todaysCard: null, raceHistory: [] };
  }
  try {
    const raw = await upstashCommand("GET", STATE_KEY);
    if (!raw) return { todaysCard: null, raceHistory: [] };
    const payload = JSON.parse(raw);
    const today = new Date().toISOString().slice(0, 10);
    const raceHistory = payload.raceHistory || [];
    const cardDate = payload.todaysCard?.[0]?.races?.[0]?.date || payload.date;
    if (cardDate === today) {
      console.log(`[persistence] resumed state saved at ${payload.savedAt}`);
      return { todaysCard: payload.todaysCard, raceHistory };
    }
    // An older card must NOT be dropped: its races may still need a
    // result / finalize / refund. Move it into history instead.
    if (Array.isArray(payload.todaysCard) && payload.todaysCard.length) {
      console.log(`[persistence] saved card is from ${cardDate}, moving it to history`);
      raceHistory.push(...payload.todaysCard);
    }
    return { todaysCard: null, raceHistory };
  } catch (err) {
    console.error("[persistence] failed to load state:", err.message);
    return { todaysCard: null, raceHistory: [] };
  }
}

// Generic JSON helpers (used by the leaderboard). No-ops without Upstash.
export async function saveJson(key, value) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    await upstashCommand("SET", key, JSON.stringify(value));
  } catch (err) {
    console.error(`[persistence] saveJson ${key} failed:`, err.message);
  }
}

// Like loadJson, but throws when the store can't be read — so "could
// not load" is never mistaken for "there is nothing saved".
export async function loadJsonStrict(key) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return null;
  const raw = await upstashCommand("GET", key);
  return raw ? JSON.parse(raw) : null;
}

export async function loadJson(key) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return null;
  try {
    const raw = await upstashCommand("GET", key);
    return raw ? JSON.parse(raw) : null;
  } catch (err) {
    console.error(`[persistence] loadJson ${key} failed:`, err.message);
    return null;
  }
}
