// persistence.js — saves/loads todaysCard state to disk so a
// server restart mid-day doesn't lose track of races that already
// have an onChainRaceId, resultSubmitted, or finalized status.
//
// STATE_DIR should point to a Railway Volume mount (ephemeral
// filesystem otherwise — this file won't survive a redeploy without
// one). Defaults to /data, matching Railway's common volume convention.

import fs from "node:fs";
import path from "node:path";

const STATE_DIR = process.env.STATE_DIR || "/data";
const STATE_FILE = path.join(STATE_DIR, "todays-card.json");

export function saveState(todaysCard) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const payload = {
      savedAt: new Date().toISOString(),
      date: new Date().toISOString().slice(0, 10),
      todaysCard
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2));
  } catch (err) {
    // Non-fatal: if there's no volume mounted, this just means we
    // fall back to re-fetching on next startup instead of resuming.
    console.error("[persistence] failed to save state:", err.message);
  }
}

// Returns the saved todaysCard only if it's from TODAY (UTC) —
// stale data from a previous day should never be resumed, since
// races and their on-chain IDs are date-specific.
export function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const payload = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    const today = new Date().toISOString().slice(0, 10);
    if (payload.date !== today) {
      console.log(`[persistence] saved state is from ${payload.date}, not today (${today}) — ignoring`);
      return null;
    }
    console.log(`[persistence] resumed state saved at ${payload.savedAt}`);
    return payload.todaysCard;
  } catch (err) {
    console.error("[persistence] failed to load state:", err.message);
    return null;
  }
}
