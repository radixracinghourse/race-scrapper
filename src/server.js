import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import cron from "node-cron";
import 'dotenv/config';
import { fetchTodaysCard, fetchConfirmedResult, fetchRaceCard } from "./scraper.js";
import { submitCreateRace, submitRaceResult, submitFinalize, waitForCommit } from "./oracle.js";
import { saveState, loadState } from "./persistence.js";

const app = express();
// Railway sits in front of us as a reverse proxy and adds
// X-Forwarded-For. Trust exactly 1 hop (Railway's edge) so
// express-rate-limit can safely read the real client IP instead of
// throwing ERR_ERL_UNEXPECTED_X_FORWARDED_FOR. `true` would trust
// every hop, which lets a client spoof its own IP via the header.
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());

// General limiter for the whole API — generous enough for normal
// browsing, but stops naive scripted abuse.
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240, // 240 req/min per IP — raised from 60 since the frontend
            // now legitimately fires many parallel reads per page
            // load (winners ticker, per-race pool lookups in My
            // Bets), which isn't abuse, just more real usage.
  standardHeaders: true,
  legacyHeaders: false
});
app.use("/api/", generalLimiter);


// Stricter limiter specifically for endpoints that can trigger real
// on-chain transactions (lazy race creation pays testnet XRD fees
// from our oracle wallet) or spin up a Puppeteer page (costly).
const expensiveLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20, // 20 req/min per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests to this endpoint, please slow down." }
});


// In-memory cache the frontend reads from — avoids hitting the
// scraper on every page load, and avoids exposing scraper internals
// to the client.
let todaysCard = [];
let raceHistory = []; // accumulates past days' races so Results tab survives the 6am refresh

app.get("/api/races/today", (req, res) => {
  res.json(todaysCard);
});

app.get("/api/races/history", (req, res) => {
  res.json(raceHistory);
});

// Total volume across every race we've tracked on-chain (today +
// archived). Queries each race's pool from the Gateway — fine for
// occasional dashboard use, not called on every page load.
app.get("/api/stats/total-volume", async (req, res) => {
  try {
    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");
    const { NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "race-scraper",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const allMeetings = [...todaysCard, ...raceHistory];
    const onChainIds = [];
    for (const m of allMeetings) {
      for (const r of m.races) {
        if (r.onChainRaceId) onChainIds.push(r.onChainRaceId);
      }
    }

    let total = 0;
    let raceCount = 0;
    for (const id of onChainIds) {
      try {
        const result = await gateway.state.innerClient.keyValueStoreData({
          stateKeyValueStoreDataRequest: {
            key_value_store_address: KV_STORE_ADDRESS,
            keys: [{ key_hex: sborU64KeyHex(id) }]
          }
        });
        const entry = result.entries?.[0];
        if (!entry) continue;
        const fields = entry.value.programmatic_json.fields;
        const pool = fields.find(f => f.field_name === "total_pool");
        if (pool) {
          total += parseFloat(pool.value);
          raceCount++;
        }
      } catch {}
    }

    res.json({ totalVolume: total, raceCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Returns Racing Post's own result for a race directly (no on-chain
// tracking required) — used by the Results tab so ALL finished
// races show up, not just ones someone happened to open in-app.
app.get("/api/races/:raceId/racing-post-result", async (req, res) => {
  try {
    const { fetchRaceResultRaw } = await import("./scraper.js");
    const raw = await fetchRaceResultRaw(req.params.raceId, req.query.date);
    if (!raw || raw.isResult !== true || !Array.isArray(raw.runners)) {
      return res.json({ result: null });
    }
    const byPos = {};
    for (const r of raw.runners) {
      if (r.position === "1st") byPos[1] = parseInt(r.saddleCloth, 10);
      if (r.position === "2nd") byPos[2] = parseInt(r.saddleCloth, 10);
      if (r.position === "3rd") byPos[3] = parseInt(r.saddleCloth, 10);
    }
    if (!byPos[1] || !byPos[2] || !byPos[3]) return res.json({ result: null });
    res.json({ result: { first: byPos[1], second: byPos[2], third: byPos[3] } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Batched version of the above — takes many {raceId, date} pairs in
// ONE request instead of the frontend firing up to 40 separate HTTP
// calls (which was unreliable on weak mobile connections). Reuses
// the same per-date cached results page under the hood.
app.post("/api/races/racing-post-results-batch", async (req, res) => {
  try {
    const { fetchRaceResultRaw } = await import("./scraper.js");
    const items = req.body?.races || [];
    const results = await Promise.all(items.map(async ({ raceId, date }) => {
      try {
        const raw = await fetchRaceResultRaw(raceId, date);
        if (!raw || raw.isResult !== true || !Array.isArray(raw.runners)) {
          return { raceId, result: null };
        }
        const byPos = {};
        for (const r of raw.runners) {
          if (r.position === "1st") byPos[1] = parseInt(r.saddleCloth, 10);
          if (r.position === "2nd") byPos[2] = parseInt(r.saddleCloth, 10);
          if (r.position === "3rd") byPos[3] = parseInt(r.saddleCloth, 10);
        }
        if (!byPos[1] || !byPos[2] || !byPos[3]) return { raceId, result: null };
        return { raceId, result: { first: byPos[1], second: byPos[2], third: byPos[3] } };
      } catch {
        return { raceId, result: null };
      }
    }));
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fetches full runner list for one race on demand — not pre-loaded
// for every race at 6am (too many requests), only when the frontend
// actually opens that race's card.
const raceCardCache = new Map();
// Reads live on-chain pool state for a race — total pool, stake
// per horse, status, and (once finalized) the result. This IS the
// source of truth for yield, not the scraped forecastOdds (which is
// just informational context from Racing Post).
// This MUST always match the live RaceMarket component's "races"
// KeyValueStore internal address — it changes if the component is
// ever redeployed/reinstantiated. A stale hardcoded value here was
// the root cause of pool queries silently reading a completely
// different (old/abandoned) KeyValueStore: closeTime, status, and
// stakes all looked corrupted because we were reading leftover data
// from a previous deployment, not the races we were actually
// creating. Verify with:
//   POST /state/entity/details {"addresses":["<COMPONENT>"]}
// and check the "races" field's KeyValueStore address.
const KV_STORE_ADDRESS = "internal_keyvaluestore_tdx_2_1kp64ynuyv79mslsv8jjyf7exwknp7t32jfut6wvlc7vq9k9fdmtjsl";

function sborU64KeyHex(id) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(id));
  return "5c0a" + buf.toString("hex");
}

// Lazily creates the on-chain race the first time anyone asks for
// its pool, instead of only relying on the 6am cron. Makes this
// resilient to the server restarting mid-day (state persistence via
// Railway Volume isn\'t set up yet) — worst case, a redeploy just
// creates a fresh on-chain race, which is fine for testnet.

// Race times from Racing Post are UK local (Europe/London), not
// UTC — treating them as literal UTC (what the code did before)
// left betting open ~1 hour past the actual off-time during BST
// (British Summer Time). This computes the correct UTC instant by
// finding Europe/London's real UTC offset for that specific date
// (handles BST/GMT automatically, no hardcoding).
function londonOffsetMinutes(dateStr) {
  const refUTC = new Date(`${dateStr}T12:00:00Z`);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/London", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  const p = fmt.formatToParts(refUTC).reduce((acc, x) => { acc[x.type] = x.value; return acc; }, {});
  const londonAsIfUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return (londonAsIfUTC - refUTC.getTime()) / 60000;
}

function ukLocalTimeToUnixSeconds(dateStr, timeStr) {
  const offsetMin = londonOffsetMinutes(dateStr);
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  const utcMillis = Date.UTC(y, m - 1, d, hh, mm, 0) - offsetMin * 60000;
  return Math.floor(utcMillis / 1000);
}

async function ensureOnChainRace(scrapedRaceId) {
  let match = null;
  for (const meeting of todaysCard) {
    const found = meeting.races.find(r => r.raceId === scrapedRaceId);
    if (found) { match = found; break; }
  }
  if (!match) return null;
  if (match.onChainRaceId) return match;

  const closeTimeUnix = ukLocalTimeToUnixSeconds(match.date, match.time) - 60;
  const nowUnix = Math.floor(Date.now() / 1000);
  if (closeTimeUnix < nowUnix + 300) {
    console.error(`[lazy] REFUSING to create race for ${match.raceId} (${match.date} ${match.time}): computed closeTimeUnix=${closeTimeUnix} is not safely in the future (now=${nowUnix}). Skipping on-chain creation.`);
    return match;
  }
  // Runner count isn't the same as the actual declared saddle-cloth
  // numbers when there are withdrawals (e.g. 9 runners but numbers
  // 1-12 with gaps at 4/8/11) — using 1..N here caused submit_result
  // to panic with "Unknown horse" once a withdrawn number won.
  let horseNumbers;
  try {
    const { horses } = await fetchRaceCard(match.sourceUrl);
    horseNumbers = horses.length > 0
      ? horses.map(h => h.number)
      : Array.from({ length: match.runners }, (_, i) => i + 1);
  } catch (err) {
    console.error(`[lazy] fetchRaceCard failed for ${match.raceId}, falling back to sequential horse numbers: ${err.message}`);
    horseNumbers = Array.from({ length: match.runners }, (_, i) => i + 1);
  }

  const raceId = await submitCreateRace(horseNumbers, closeTimeUnix);
  match.onChainRaceId = raceId;
  await saveState(todaysCard, raceHistory);
  console.log(`[lazy] created on-chain race ${raceId} for ${match.raceId} on demand`);
  return match;
}

app.get("/api/races/:raceId/pool", async (req, res) => {
  try {
    let match;
    if (req.query.noCreate === "true") {
      // Results view uses this — must NOT lazily create a fresh
      // on-chain race just to check status, or a long-finished race
      // would misleadingly show as freshly "Open".
      for (const meeting of [...todaysCard, ...raceHistory]) {
        const found = meeting.races.find(r => r.raceId === req.params.raceId);
        if (found) { match = found; break; }
      }
      if (!match || !match.onChainRaceId) {
        return res.json({ status: "NotTracked", totalPool: "0", finalizedPool: "0", horseStakes: {}, result: null });
      }
    } else {
      match = await ensureOnChainRace(req.params.raceId);
    }
    if (!match) return res.status(404).json({ error: "Race not found in today\'s card" });

    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");
    const { NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "race-scraper",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const result = await gateway.state.innerClient.keyValueStoreData({
      stateKeyValueStoreDataRequest: {
        key_value_store_address: KV_STORE_ADDRESS,
        keys: [{ key_hex: sborU64KeyHex(match.onChainRaceId) }]
      }
    });

    const entry = result.entries?.[0];
    if (!entry) return res.status(404).json({ error: "Race not found on-chain yet, try again shortly" });

    const fields = entry.value.programmatic_json.fields;
    const get = (name) => fields.find(f => f.field_name === name);

    const horseStakes = {};
    for (const e of get("horse_stakes").entries) {
      horseStakes[e.key.value] = e.value.value;
    }

    const statusField = get("status");
    const resultField = get("result");
    const result_ = resultField.variant_name === "Some"
      ? resultField.fields[0].fields.map(f => f.value)
      : null;

    res.json({
      onChainRaceId: match.onChainRaceId,
      totalPool: get("total_pool").value,
      finalizedPool: get("finalized_pool").value,
      horseStakes,
      status: statusField.variant_name,
      closeTime: get("close_time").value,
      serverTimeNow: Math.floor(Date.now() / 1000),
      result: result_ ? { first: result_[0], second: result_[1], third: result_[2] } : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/onchain/race/:onChainRaceId/pool", async (req, res) => {
  try {
    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");
    const { NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "race-scraper",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const result = await gateway.state.innerClient.keyValueStoreData({
      stateKeyValueStoreDataRequest: {
        key_value_store_address: KV_STORE_ADDRESS,
        keys: [{ key_hex: sborU64KeyHex(req.params.onChainRaceId) }]
      }
    });

    const entry = result.entries?.[0];
    if (!entry) return res.status(404).json({ error: "Race not found on-chain" });

    const fields = entry.value.programmatic_json.fields;
    const get = (name) => fields.find(f => f.field_name === name);

    const horseStakes = {};
    for (const e of get("horse_stakes").entries) {
      horseStakes[e.key.value] = e.value.value;
    }

    const statusField = get("status");
    const resultField = get("result");
    const result_ = resultField.variant_name === "Some"
      ? resultField.fields[0].fields.map(f => f.value)
      : null;

    res.json({
      totalPool: get("total_pool").value,
      finalizedPool: get("finalized_pool").value,
      horseStakes,
      status: statusField.variant_name,
      result: result_ ? { first: result_[0], second: result_[1], third: result_[2] } : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/races/:raceId/card", async (req, res) => {
  const { raceId } = req.params;
  let match = null;
  for (const meeting of todaysCard) {
    const found = meeting.races.find(r => r.raceId === raceId);
    if (found) { match = found; break; }
  }
  if (!match) return res.status(404).json({ error: "Race not found in today\'s card" });

  if (raceCardCache.has(raceId)) {
    return res.json(raceCardCache.get(raceId));
  }

  try {
    const card = await fetchRaceCard(match.sourceUrl);
    raceCardCache.set(raceId, card);
    res.json(card);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/health", (req, res) => res.json({ ok: true }));




// TEMPORARY — verify create_race works on the freshly reset Stokenet ledger

// TEMPORARY — for researching a second results source. Remove after use.

// TEMPORARY — inspect component entity details to find the internal
// KeyValueStore address backing the `races` field, so we can query
// pool state directly. Remove after use.


// TEMPORARY — inspect raw HTML of a specific race page to build
// fetchRaceCard(). Remove after use.


// TEMPORARY debug route — manually trigger one create_race submission
// without waiting for the 6am cron. Remove before production.








// TEMPORARY debug route — dumps raw HTML so we can see the real
// selectors to target. Remove before going to production.

// Pull the racecard once a day, early morning.
// Safety net: restart the whole process once a day at a quiet hour
// (4am UK — after racing ends, well before the 6am card fetch), so
// any slow resource/process leak we haven't tracked down yet never
// gets more than ~24h to accumulate (this is what caused Puppeteer
// to start hitting EAGAIN/"Resource temporarily unavailable" after
// several days of uptime). All state (todaysCard, raceHistory,
// resultSubmitted, etc.) is persisted to Redis, and every bet/NFT
// lives on-chain, so a restart here is invisible to users — Railway
// brings the container back up automatically within seconds.
cron.schedule("0 4 * * *", () => {
  console.log("[maintenance] scheduled daily restart to clear any accumulated resource leaks");
  // IMPORTANT: exit code must be non-zero. Railway (like most
  // platforms) only auto-restarts a container on a FAILURE exit —
  // exit(0) means "finished successfully, nothing more to do" and
  // the container was left dead until a manual redeploy. Learned
  // this the hard way: the service was down for ~7 hours after the
  // very first scheduled run.
  process.exit(1);
}, { timezone: "Europe/London" });

cron.schedule("0 6 * * *", async () => {
  console.log("[cron] fetching today's card");

  // Fetch the replacement card FIRST, before touching anything. If
  // this throws or comes back empty, bail out completely: keep
  // yesterday's card untouched in memory and DON'T persist anything,
  // so a bad fetch can never overwrite good saved state with a
  // date-tagged-as-today-but-actually-stale payload (that silently
  // passed the startup staleness check and caused today's outage).
  let newCard;
  try {
    newCard = await fetchTodaysCard();
  } catch (err) {
    console.error(`[cron] FAILED to fetch today's card — keeping yesterday's card untouched in memory, will retry same time tomorrow:`, err.message);
    return;
  }
  if (!newCard || newCard.length === 0) {
    console.error("[cron] fetchTodaysCard returned no meetings — keeping yesterday's card untouched, not archiving/overwriting.");
    return;
  }

  // Archive yesterday's meetings only now that we know we have a
  // real replacement, capped to the last 7 days so this doesn't
  // grow unbounded in memory.
  if (todaysCard.length > 0) {
    raceHistory.push(...todaysCard);
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    raceHistory = raceHistory.filter(m =>
      m.races.some(r => new Date(`${r.date}T00:00:00Z`).getTime() >= cutoff)
    );
  }

  todaysCard = newCard;

  for (const meeting of todaysCard) {
    for (const race of meeting.races) {
      // Racing Post's overview page can take minutes to fully iterate
      // (150+ races, ~5-7s each due to Puppeteer). If a user opens a
      // race's /pool page during that window, the lazy path
      // (ensureOnChainRace) can create it on-chain first. Without this
      // check, this loop would unconditionally create it AGAIN here,
      // producing two on-chain races for the same real-world race and
      // opening a window for the two concurrent creations to race
      // against each other. Skip anything the lazy path already beat
      // us to.
      if (race.onChainRaceId) continue;

      try {
        // close_time = race off-time minus a small buffer, so betting
        // locks slightly before the horses actually go.
        const closeTimeUnix = ukLocalTimeToUnixSeconds(race.date, race.time) - 60;
        const nowUnix = Math.floor(Date.now() / 1000);
        if (closeTimeUnix < nowUnix + 300) {
          console.error(`[cron] REFUSING to create race for ${meeting.course} ${race.time} (${race.date}): computed closeTimeUnix=${closeTimeUnix} is not safely in the future (now=${nowUnix}). Skipping.`);
          continue;
        }

        // Runner count isn't the same as the actual declared
        // saddle-cloth numbers when there are withdrawals — using
        // 1..N caused submit_result to panic with "Unknown horse"
        // once a withdrawn number ended up placed.
        let horseNumbers;
        try {
          const { horses } = await fetchRaceCard(race.sourceUrl);
          horseNumbers = horses.length > 0
            ? horses.map(h => h.number)
            : Array.from({ length: race.runners }, (_, i) => i + 1);
        } catch (err) {
          console.error(`[cron] fetchRaceCard failed for ${race.raceId}, falling back to sequential horse numbers: ${err.message}`);
          horseNumbers = Array.from({ length: race.runners }, (_, i) => i + 1);
        }

        const raceId = await submitCreateRace(horseNumbers, closeTimeUnix);
        race.onChainRaceId = raceId;
        console.log(`[cron] created race ${raceId} for ${meeting.course} ${race.time}`);
      } catch (err) {
        console.error(`[cron] failed to create race for ${meeting.course} ${race.time}:`, err.message);
      }
    }
  }
  await saveState(todaysCard, raceHistory);
}, { timezone: "Europe/London" });

// Poll for results every 30s. In production this should only poll
// races whose scheduled off-time has just passed, not everything.
cron.schedule("*/30 * * * * *", async () => {
  for (const meeting of todaysCard) {
    for (const race of meeting.races) {
      if (!race.onChainRaceId || race.resultSubmitted || race.resultSubmitFailed) continue;

      try {
        if (!race.resultFirstSeenAt) {
          const rpCheck = await fetchConfirmedResult(race.raceId, race.date, null, null);
          if (rpCheck) race.resultFirstSeenAt = Date.now();
        }
        const result = await fetchConfirmedResult(race.raceId, race.date, meeting.course, race.time, race.resultFirstSeenAt);
        if (!result) continue; // not finished yet, sources disagree, or still waiting for cross-check

        console.log(`[cron] result found for ${meeting.course} ${race.time}:`, result);
        await submitRaceResult(race.onChainRaceId, result.first, result.second, result.third);
        race.resultSubmitted = true;
        race.resultSubmittedAt = Date.now();
        console.log(`[cron] submitted result for on-chain race ${race.onChainRaceId}`);
        await saveState(todaysCard, raceHistory);
      } catch (err) {
        // The contract commits-but-rejects (e.g. "Unknown horse") when
        // the race was registered with wrong horse numbers — retrying
        // that every 30s forever just burns oracle gas for nothing.
        // Stop polling this race and flag it for manual review
        // (cancel_race / rescue_orphaned_pool) instead of network
        // errors (Puppeteer/Connection closed etc.), which SHOULD
        // keep retrying.
        if (err.message && err.message.includes("committed with status CommittedFailure")) {
          console.error(`[cron] result submission for ${meeting.course} ${race.time} REJECTED on-chain (${err.message}) — marking resultSubmitFailed, will stop retrying. Needs manual review.`);
          race.resultSubmitFailed = true;
          await saveState(todaysCard, raceHistory);
          continue;
        }
        console.error(`[cron] failed processing result for ${meeting.course} ${race.time}:`, err.message);
      }
    }
  }
});

// Separate pass: finalize races whose dispute window has elapsed.
// Runs less often than result-polling since it's not time-sensitive
// the same way (a few minutes' delay before claims open is fine).
cron.schedule("*/2 * * * *", async () => {
  const DISPUTE_WINDOW_MS = 10 * 60 * 1000;
  for (const meeting of todaysCard) {
    for (const race of meeting.races) {
      if (!race.resultSubmitted || race.finalized || race.resultSubmitFailed) continue;
      if (Date.now() - race.resultSubmittedAt < DISPUTE_WINDOW_MS) continue;

      try {
        await submitFinalize(race.onChainRaceId);
        race.finalized = true;
        console.log(`[cron] finalized on-chain race ${race.onChainRaceId}`);
        await saveState(todaysCard, raceHistory);
      } catch (err) {
        console.error(`[cron] failed finalizing race ${race.onChainRaceId}:`, err.message);
      }
    }
  }
});

// Fetch once immediately on boot, don't wait for the 6am cron —
// otherwise the API stays empty until the next scheduled run.
(async () => {
  const resumed = await loadState();
  raceHistory = resumed.raceHistory || [];
  if (resumed.todaysCard) {
    todaysCard = resumed.todaysCard;
    console.log(`[startup] resumed ${todaysCard.length} meetings + ${raceHistory.length} archived from saved state`);
    return;
  }

  console.log("[startup] fetching today's card");
  try {
    todaysCard = await fetchTodaysCard();
    console.log(`[startup] loaded ${todaysCard.length} meetings`);
    await saveState(todaysCard, raceHistory);
  } catch (err) {
    console.error("[startup] fetchTodaysCard failed:", err.message);
  }
})();

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`race-scraper listening on :${port}`));
