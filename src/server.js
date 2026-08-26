import express from "express";
import cron from "node-cron";
import 'dotenv/config';
import { fetchTodaysCard, fetchConfirmedResult } from "./scraper.js";
import { submitCreateRace, submitRaceResult, submitFinalize, waitForCommit } from "./oracle.js";

const app = express();
app.use(express.json());

// In-memory cache the frontend reads from — avoids hitting the
// scraper on every page load, and avoids exposing scraper internals
// to the client.
let todaysCard = [];

app.get("/api/races/today", (req, res) => {
  res.json(todaysCard);
});

app.get("/health", (req, res) => res.json({ ok: true }));

// TEMPORARY debug route — manually trigger one create_race submission
// without waiting for the 6am cron. Remove before production.
app.get("/api/debug/inspect-key", async (req, res) => {
  try {
    const { PrivateKey } = await import("@radixdlt/radix-engine-toolkit");
    const privateKey = new PrivateKey.Ed25519(process.env.ORACLE_PRIVATE_KEY);
    const publicKey = privateKey.publicKey();
    res.json({
      publicKeyType: publicKey?.constructor?.name,
      publicKeyKeys: Object.keys(publicKey || {}),
      publicKeyJSON: JSON.parse(JSON.stringify(publicKey)),
      hasKindProp: "kind" in (publicKey || {})
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

app.get("/api/debug/step-by-step", async (req, res) => {
  const steps = [];
  try {
    const { PrivateKey, PublicKey, TransactionBuilder, NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");

    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "debug",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const epoch = await gateway.status.getCurrent().then(s => s.ledger_state.epoch);
    steps.push({ step: "epoch", value: epoch });

    const privateKey = new PrivateKey.Ed25519(process.env.ORACLE_PRIVATE_KEY);
    steps.push({ step: "privateKey", ok: true });

    const notaryPublicKey = new PublicKey.Ed25519(privateKey.publicKey().hex());
    steps.push({ step: "notaryPublicKey", value: JSON.parse(JSON.stringify(notaryPublicKey)) });

    const header = {
      networkId: NetworkId.Stokenet,
      startEpochInclusive: epoch,
      endEpochExclusive: epoch + 10,
      nonce: Math.floor(Math.random() * 0xffffffff),
      notaryPublicKey: notaryPublicKey,
      notaryIsSignatory: true,
      tipPercentage: 0
    };
    steps.push({ step: "header built", value: JSON.parse(JSON.stringify(header)) });

    const manifestString = `CALL_METHOD Address("${process.env.ORACLE_ACCOUNT}") "lock_fee" Decimal("10");`;
    const manifest = {
      instructions: { kind: "String", value: manifestString },
      blobs: []
    };

    let builder = await TransactionBuilder.new();
    steps.push({ step: "builder created", ok: true });

    builder = builder.header(header);
    steps.push({ step: "header() applied", ok: true });

    builder = builder.manifest(manifest);
    steps.push({ step: "manifest() applied", ok: true });

    const testSig = privateKey.signToSignature(new Uint8Array(32));
    steps.push({
      step: "signToSignature test",
      keys: Object.keys(testSig || {}),
      proto: Object.getOwnPropertyNames(Object.getPrototypeOf(testSig || {})),
      raw: JSON.parse(JSON.stringify(testSig))
    });

    const notarized = await builder.notarize((hash) => privateKey.signToSignature(hash));
    steps.push({
      step: "notarize() done",
      notarySignatureKeys: Object.keys(notarized.notarySignature || {}),
      notarySignatureProto: Object.getOwnPropertyNames(Object.getPrototypeOf(notarized.notarySignature || {})),
      signedIntentKeys: Object.keys(notarized.signedIntent || {})
    });

    const { RadixEngineToolkit } = await import("@radixdlt/radix-engine-toolkit");
    try {
      const compiled = await RadixEngineToolkit.NotarizedTransaction.compile(notarized);
      steps.push({ step: "compile() succeeded", byteLength: compiled.length });
    } catch (compileErr) {
      steps.push({ step: "compile() FAILED", error: compileErr.message });
    }

    res.json({ success: true, steps });
  } catch (err) {
    res.status(500).json({ error: err.message, failedAtStep: steps.length, steps });
  }
});

app.get("/api/debug/inspect-receipt/:txid", async (req, res) => {
  try {
    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");
    const { NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "debug",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const details = await gateway.transaction.getCommittedDetails(req.params.txid, {
      optIns: { receiptOutput: true }
    });

    res.json(details);
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

app.get("/api/debug/inspect-receipt/:txid", async (req, res) => {
  try {
    const { GatewayApiClient } = await import("@radixdlt/babylon-gateway-api-sdk");
    const { NetworkId } = await import("@radixdlt/radix-engine-toolkit");
    const gateway = GatewayApiClient.initialize({
      networkId: NetworkId.Stokenet,
      applicationName: "debug",
      basePath: process.env.RADIX_GATEWAY_URL
    });

    const details = await gateway.transaction.getCommittedDetails(req.params.txid, {
      optIns: { receiptOutput: true }
    });

    res.json(details);
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

app.get("/api/debug/test-submit-result/:raceId", async (req, res) => {
  try {
    const { submitRaceResult } = await import("./oracle.js");
    const intentHash = await submitRaceResult(req.params.raceId, 4, 1, 2);
    res.json({ success: true, intentHash });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

app.get("/api/debug/test-finalize/:raceId", async (req, res) => {
  try {
    const { submitFinalize } = await import("./oracle.js");
    const intentHash = await submitFinalize(req.params.raceId);
    res.json({ success: true, intentHash });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

app.get("/api/debug/inspect-race-result/:raceId", async (req, res) => {
  try {
    const { fetchRaceResultRaw } = await import("./scraper.js");
    const date = new Date().toISOString().slice(0, 10);
    const raw = await fetchRaceResultRaw(req.params.raceId, date);
    res.json({ raceId: req.params.raceId, date, raw });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

app.get("/api/debug/test-create-race", async (req, res) => {
  try {
    const { submitCreateRace } = await import("./oracle.js");
    const closeTimeUnix = Math.floor(Date.now() / 1000) + 3600; // 1 hour from now
    const raceId = await submitCreateRace([1, 2, 3, 4], closeTimeUnix);
    res.json({ success: true, raceId });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// TEMPORARY debug route — dumps raw HTML so we can see the real
// selectors to target. Remove before going to production.
app.get("/api/debug/raw-html", async (req, res) => {
  try {
    const { fetchRawHtml } = await import("./scraper.js");
    const target = req.query.url || "https://www.racingpost.com/racecards/";
    const html = await fetchRawHtml(target);
    res.type("text/plain").send(html);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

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
      } catch (err) {
        console.error(`[cron] failed finalizing race ${race.onChainRaceId}:`, err.message);
      }
    }
  }
});

// Fetch once immediately on boot, don't wait for the 6am cron —
// otherwise the API stays empty until the next scheduled run.
(async () => {
  console.log("[startup] fetching today's card");
  try {
    todaysCard = await fetchTodaysCard();
    console.log(`[startup] loaded ${todaysCard.length} meetings`);
  } catch (err) {
    console.error("[startup] fetchTodaysCard failed:", err.message);
    if (err.response) {
      console.error("[startup] response status:", err.response.status);
      console.error("[startup] response headers:", JSON.stringify(err.response.headers));
      console.error("[startup] response body (first 500 chars):", String(err.response.data).slice(0, 500));
    }
  }
})();

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`race-scraper listening on :${port}`));
