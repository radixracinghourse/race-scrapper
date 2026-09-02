// persistence.js — saves/loads todaysCard + raceHistory state to
// Upstash Redis (via REST API over plain HTTPS) instead of the
// local filesystem. This survives Railway restarts/redeploys
// reliably, since it's an external service unaffected by the
// container being wiped — no Railway Volume needed.

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

const STATE_KEY = "race-scraper:todays-card";

async function upstashCommand(...args) {
  const path = args.map(a => encodeURIComponent(a)).join("/");
  const res = await fetch(`${UPSTASH_URL}/${path}`, {
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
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
    const todaysCard = payload.date === today ? payload.todaysCard : null;
    if (payload.date !== today) {
      console.log(`[persistence] saved todaysCard is from ${payload.date}, not today (${today}) — ignoring`);
    } else {
      console.log(`[persistence] resumed state saved at ${payload.savedAt}`);
    }
    return { todaysCard, raceHistory: payload.raceHistory || [] };
  } catch (err) {
    console.error("[persistence] failed to load state:", err.message);
    return { todaysCard: null, raceHistory: [] };
  }
}
