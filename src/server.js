import express from "express";
import cors from "cors";
import cron from "node-cron";
import 'dotenv/config';
import { fetchTodaysCard, fetchConfirmedResult, fetchRaceCard } from "./scraper.js";
import { submitCreateRace, submitRaceResult, submitFinalize, waitForCommit } from "./oracle.js";
import { saveState, loadState } from "./persistence.js";

const app = express();
app.use(cors());
app.use(express.json());

// In-memory cache the frontend reads from — avoids hitting the
// scraper on every page load, and avoids exposing scraper internals
// to the client.
let todaysCard = [];

app.get("/api/races/today", (req, res) => {
  res.json(todaysCard);
});

// Fetches full runner list for one race on demand — not pre-loaded
// for every race at 6am (too many requests), only when the frontend
// actually opens that race's card.
const raceCardCache = new Map();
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

// TEMPORARY — inspect component entity details to find the internal
// KeyValueStore address backing the `races` field, so we can query
// pool state directly. Remove after use.
app.get("/api/debug/inspect-race-state/:raceId", async (req, res) => {
  try {
    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");
    const { NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "debug",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const kvStoreAddress = "internal_keyvaluestore_tdx_2_1kphad3hp6n5v07n6esjywwsaqwntdsxwa8pq45lerww9f8vf9uzex6";

    // u64 key, SBOR-encoded the same way we decoded output earlier: 5c 0a <8 bytes LE>
    const raceId = BigInt(req.params.raceId);
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(raceId);
    const keyHex = "5c0a" + buf.toString("hex");

    const result = await gateway.state.innerClient.keyValueStoreData({
      stateKeyValueStoreDataRequest: {
        key_value_store_address: kvStoreAddress,
        keys: [{ key_hex: keyHex }]
      }
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

app.get("/api/debug/inspect-component", async (req, res) => {
  try {
    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");
    const { NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "debug",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const details = await gateway.state.getEntityDetailsVaultAggregated(process.env.RACE_MARKET_COMPONENT);
    res.json(details);
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// TEMPORARY — inspect raw HTML of a specific race page to build
// fetchRaceCard(). Remove after use.


// TEMPORARY debug route — manually trigger one create_race submission
// without waiting for the 6am cron. Remove before production.








// TEMPORARY debug route — dumps raw HTML so we can see the real
// selectors to target. Remove before going to production.

// Pull the racecard once a day, early morning.
cron.schedule("0 6 * * *", async () => {
  console.log("[cron] fetching today's card");
  todaysCard = await fetchTodaysCard();

  for (const meeting of todaysCard) {
    for (const race of meeting.races) {
      try {
        // close_time = race off-time minus a small buffer, so betting
        // locks slightly before the horses actually go.
        const [hh, mm] = race.time.split(":").map(Number);
        const raceDate = new Date(`${race.date}T00:00:00Z`);
        raceDate.setUTCHours(hh, mm, 0, 0);
        const closeTimeUnix = Math.floor(raceDate.getTime() / 1000) - 60;

        // Horse numbers 1..N based on runner count. If Racing Post's
        // declared runner list has gaps/withdrawals, this will need
        // the real declared numbers instead — flagging as a known
        // simplification for now.
        const horseNumbers = Array.from({ length: race.runners }, (_, i) => i + 1);

        const raceId = await submitCreateRace(horseNumbers, closeTimeUnix);
        race.onChainRaceId = raceId;
        console.log(`[cron] created race ${raceId} for ${meeting.course} ${race.time}`);
      } catch (err) {
        console.error(`[cron] failed to create race for ${meeting.course} ${race.time}:`, err.message);
      }
    }
  }
  saveState(todaysCard);
});

// Poll for results every 30s. In production this should only poll
// races whose scheduled off-time has just passed, not everything.
cron.schedule("*/30 * * * * *", async () => {
  for (const meeting of todaysCard) {
    for (const race of meeting.races) {
      if (!race.onChainRaceId || race.resultSubmitted) continue;

      try {
        const result = await fetchConfirmedResult(race.raceId, race.date);
        if (!result) continue; // not finished yet, or parser didn't match — try again next poll

        console.log(`[cron] result found for ${meeting.course} ${race.time}:`, result);
        await submitRaceResult(race.onChainRaceId, result.first, result.second, result.third);
        race.resultSubmitted = true;
        race.resultSubmittedAt = Date.now();
        console.log(`[cron] submitted result for on-chain race ${race.onChainRaceId}`);
        saveState(todaysCard);
      } catch (err) {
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
      if (!race.resultSubmitted || race.finalized) continue;
      if (Date.now() - race.resultSubmittedAt < DISPUTE_WINDOW_MS) continue;

      try {
        await submitFinalize(race.onChainRaceId);
        race.finalized = true;
        console.log(`[cron] finalized on-chain race ${race.onChainRaceId}`);
        saveState(todaysCard);
      } catch (err) {
        console.error(`[cron] failed finalizing race ${race.onChainRaceId}:`, err.message);
      }
    }
  }
});

// Fetch once immediately on boot, don't wait for the 6am cron —
// otherwise the API stays empty until the next scheduled run.
(async () => {
  const resumed = loadState();
  if (resumed) {
    todaysCard = resumed;
    console.log(`[startup] resumed ${todaysCard.length} meetings from saved state`);
    return;
  }

  console.log("[startup] fetching today's card");
  try {
    todaysCard = await fetchTodaysCard();
    console.log(`[startup] loaded ${todaysCard.length} meetings`);
    saveState(todaysCard);
  } catch (err) {
    console.error("[startup] fetchTodaysCard failed:", err.message);
  }
})();

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`race-scraper listening on :${port}`));
