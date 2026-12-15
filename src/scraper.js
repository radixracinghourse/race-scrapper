// scraper.js — pulls today's racecard, results, and course banner
// photos from Racing Post. Selectors are built around URL PATTERNS
// (href/src shapes) rather than CSS class names — Racing Post
// reskins its CSS often, but /racecards/{id}/{slug}/{date}/{raceId}
// and rp-assets.com/course-photos/{code}.jpg have stayed stable.

import puppeteer from "puppeteer";
import * as cheerio from "cheerio";

const RACINGPOST_BASE = "https://www.racingpost.com";

// Racing Post blocks plain HTTP clients (Fastly bot-management,
// confirmed via x-access-decision: block header) — so we drive a
// real headless Chromium instead of axios. This is heavier per
// request, so callers should cache results, not fetch on every hit.
let browserPromise = null;
let browserLaunchedAt = 0;
let browserUseCount = 0;
let activeRequests = 0;
let launchMutex = null; // prevents multiple concurrent launch() calls from different cron ticks stacking up and exhausting OS process/memory limits at once

const BROWSER_MAX_AGE_MS = 30 * 60 * 1000;
const BROWSER_MAX_USES = 40; // lowered — recycle more often to keep memory pressure down on constrained containers

async function recycleBrowserWhenIdle(oldBrowserPromise) {
  while (activeRequests > 0) {
    await new Promise(r => setTimeout(r, 500));
  }
  try {
    const old = await oldBrowserPromise;
    await old.close();
    console.log("[scraper] recycled Puppeteer browser (age/use limit reached)");
  } catch (err) {
    console.error("[scraper] error closing stale browser:", err.message);
  }
}

async function getBrowser() {
  const isStale = browserPromise && (
    Date.now() - browserLaunchedAt > BROWSER_MAX_AGE_MS ||
    browserUseCount >= BROWSER_MAX_USES
  );

  if (isStale) {
    recycleBrowserWhenIdle(browserPromise);
    browserPromise = null;
  }

  if (!browserPromise) {
    // Serialize concurrent launch attempts — if two cron ticks (e.g.
    // result-polling + finalize) both find browserPromise empty at
    // the same instant, only one should actually call launch().
    if (launchMutex) {
      await launchMutex;
    } else {
      launchMutex = (async () => {
        browserLaunchedAt = Date.now();
        browserUseCount = 0;
        try {
          browserPromise = await puppeteer.launch({
            headless: true,
            args: [
              "--no-sandbox",
              "--disable-setuid-sandbox",
              "--disable-dev-shm-usage",
              "--disable-gpu",
              "--single-process", // fewer OS processes per browser — critical on resource-constrained containers hitting EAGAIN on posix_spawn
              "--no-zygote",
              // Chrome spawns a separate chrome_crashpad_handler
              // process for crash reporting even with --single-process
              // — this was the exact subprocess failing to spawn
              // (EAGAIN) after days of uptime. We don't need crash
              // reports; disabling it removes that subprocess entirely.
              "--disable-crash-reporter",
              "--disable-breakpad"
            ]
          });
        } finally {
          launchMutex = null;
        }
      })();
      await launchMutex;
    }
  }

  try {
    return await browserPromise;
  } catch (err) {
    browserPromise = null;
    throw err;
  }
}

export async function fetchRawHtml(url) {
  return fetchHtml(url);
}

async function fetchHtml(url) {
  browserUseCount++;
  activeRequests++;
  try {
    const browser = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.setUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
      );
      await page.goto(url, { waitUntil: "networkidle2", timeout: 20000 });
      return await page.content();
    } finally {
      await page.close();
    }
  } finally {
    activeRequests--;
  }
}

// Racing Post serves course photos through a Next.js image proxy,
// e.g. /_next/image/?url=https%3A%2F%2Fwww.rp-assets.com%2Fcourse-photos%2FGB-16-f.jpg&w=256&q=75
// We want the real underlying rp-assets.com URL, not the resized proxy one.
function extractRealImageUrl(proxiedSrc) {
  try {
    const url = new URL(proxiedSrc, RACINGPOST_BASE);
    const inner = url.searchParams.get("url");
    return inner ? decodeURIComponent(inner) : proxiedSrc;
  } catch {
    return proxiedSrc;
  }
}

function todayDateString() {
  const d = new Date();
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

// Racing Post (Next.js) embeds the full page state as JSON in
// <script id="__NEXT_DATA__">. Parsing that directly is far more
// reliable than guessing CSS selectors — one fetch gets every
// meeting + every race's title/time/class/going/runner-count at once.
function extractNextData(html) {
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) throw new Error("__NEXT_DATA__ script not found — page structure may have changed");
  return JSON.parse(match[1]);
}

// The state tree's exact path under pageProps can shift between
// Racing Post deploys, so search for it by shape (has byDate) rather
// than a single hardcoded path.
function findMeetingsByDate(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return null;
  if (node.byDate && typeof node.byDate === "object") return node.byDate;
  for (const key of Object.keys(node)) {
    const found = findMeetingsByDate(node[key], depth + 1);
    if (found) return found;
  }
  return null;
}

// Photo URLs aren't in the JSON data — only in <img> tags on the
// overview page. The filename pattern isn't consistent enough to
// guess (GB-10-f.jpg vs IRE-176.jpg vs ARO.jpg), so we read the real
// src instead, matched to each meeting via its data-testid.
function extractCoursePhotos(html) {
  const $ = cheerio.load(html);
  const photos = {};
  $("[data-testid^='Container__MeetingHeader__']").each((_, el) => {
    const meetingId = $(el).attr("data-testid").replace("Container__MeetingHeader__", "");
    const img = $(el).find("img[src*='course-photos']").first();
    if (img.length) {
      photos[meetingId] = extractRealImageUrl(img.attr("src"));
    }
  });
  return photos;
}

export async function fetchTodaysCard() {
  const date = todayDateString();
  const html = await fetchHtml(`${RACINGPOST_BASE}/racecards/`);
  const coursePhotos = extractCoursePhotos(html);

  const nextData = extractNextData(html);
  const byDate = findMeetingsByDate(nextData.props?.pageProps);
  if (!byDate || !byDate[date]) {
    console.error("[scraper] no meetings data found for", date);
    return [];
  }

  const { meetings, races } = byDate[date];
  const result = [];

  for (const meetingId of meetings.meetingIds) {
    const m = meetings.byMeetingId[meetingId];
    if (!m || m.isMeetingAbandoned) continue;

    const meetingRaces = (m.raceIds || [])
      .map(id => races.byRaceId[id])
      .filter(Boolean)
      .map(r => ({
        time: r.startTime,
        title: r.raceTitle,
        raceClass: r.raceClass,
        going: r.going,
        distance: r.displayDistance,
        runners: r.numberOfRunners,
        isHandicap: r.isHandicap,
        sourceUrl: `${RACINGPOST_BASE}${r.raceUrl}`,
        courseId: meetingId,
        date,
        raceId: r.raceId
      }))
      .sort((a, b) => a.time.localeCompare(b.time));

    if (meetingRaces.length === 0) continue;

    result.push({
      course: m.name,
      courseKey: m.courseKey,
      going: m.goingDetails,
      weather: m.weather,
      meetingType: m.meetingType,
      countryCode: m.countryCode,
      coursePhotoUrl: coursePhotos[meetingId] || null,
      races: meetingRaces
    });
  }

  return result;
}

// Fetches full runner list for a single race — call this lazily
// (only when a race is about to open for betting), not for every
// race on every poll, to keep request volume reasonable.
export async function fetchRaceCard(sourceUrl) {
  const html = await fetchHtml(sourceUrl);
  const nextData = extractNextData(html);
  const raceObj = findRaceObjectInPageProps(nextData.props?.pageProps);

  if (!raceObj || !Array.isArray(raceObj.runners)) {
    return { horses: [] };
  }

  const horses = raceObj.runners
    .filter(r => !r.nonRunner)
    .map((r) => ({
      // startNumber is null on early/antepost racecards before saddle
      // cloth numbers are drawn. Never guess it from array position —
      // a guessed number can point bets at the wrong horse. The
      // server refuses to open a race on-chain until every runner has
      // a real number.
      number: Number.isInteger(Number(r.startNumber)) && r.startNumber !== null ? Number(r.startNumber) : null,
      name: r.horseName,
      jockey: r.jockeyName,
      trainer: r.trainerName,
      draw: r.draw,
      silkImageUrl: r.silkImage || null,
      forecastOdds: r.forecastOddsValue ?? null
    }))
    .sort((a, b) => (a.number ?? 999) - (b.number ?? 999));

  return { horses };
}

function findRaceObjectInPageProps(node, depth = 0, seen = new Set()) {
  if (!node || typeof node !== "object" || depth > 8) return null;
  if (seen.has(node)) return null;
  seen.add(node);

  if (Array.isArray(node.runners) && node.runners[0]?.horseName) {
    return node;
  }

  for (const key of Object.keys(node)) {
    const found = findRaceObjectInPageProps(node[key], depth + 1, seen);
    if (found) return found;
  }
  return null;
}

// Results live at a DATE-SCOPED url, not the default /results/
// (which redirects to "today" per UK time and drops older dates
// once the UK calendar day rolls over). Confirmed against a real
// finished race: /results/2026-08-26/ contains a flat array with
// race objects keyed by raceUid, each holding isResult/runners.
// Cached per date — the frontend can ask about many races on the
// same day in quick succession (Results tab checks up to 40 at
// once), and this page already contains ALL of that day's results
// in one payload, so there's no reason to re-fetch it per race.
const resultsPageCache = new Map(); // date -> { data, fetchedAt }
const RESULTS_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes

async function fetchResultsPageData(date) {
  const cached = resultsPageCache.get(date);
  if (cached && Date.now() - cached.fetchedAt < RESULTS_CACHE_TTL_MS) {
    return cached.data;
  }
  const html = await fetchHtml(`${RACINGPOST_BASE}/results/${date}/`);
  const data = extractNextData(html);
  resultsPageCache.set(date, { data, fetchedAt: Date.now() });
  return data;
}

// Finds a single race's result object by raceUid within the
// results page's embedded JSON. The exact nesting path under
// pageProps varies release to release (same issue as racecards),
// so we search by shape (an object with a matching raceUid) rather
// than a hardcoded path.
function findRaceByUid(node, raceUid, depth = 0, seen = new Set()) {
  if (!node || typeof node !== "object" || depth > 8) return null;
  if (seen.has(node)) return null;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) {
      if (item && typeof item === "object" && String(item.raceUid) === String(raceUid)) {
        return item;
      }
      const found = findRaceByUid(item, raceUid, depth + 1, seen);
      if (found) return found;
    }
    return null;
  }

  for (const key of Object.keys(node)) {
    const found = findRaceByUid(node[key], raceUid, depth + 1, seen);
    if (found) return found;
  }
  return null;
}

export async function fetchRaceResultRaw(raceId, date) {
  const nextData = await fetchResultsPageData(date);
  return findRaceByUid(nextData.props?.pageProps, raceId);
}

// Confirmed field shape from a real completed race (Kempton
// 925907, 2026-08-26): raceObj.isResult === true, raceObj.runners
// is an array of { position: "1st"/"2nd"/"3rd"/..., saddleCloth: "4" }.
function parseRaceResult(raceObj) {
  if (!raceObj || raceObj.isResult !== true) return null;
  const runners = raceObj.runners;
  if (!Array.isArray(runners)) return null;

  const byPosition = {};
  for (const r of runners) {
    if (r.position === "1st") byPosition[1] = parseInt(r.saddleCloth, 10);
    if (r.position === "2nd") byPosition[2] = parseInt(r.saddleCloth, 10);
    if (r.position === "3rd") byPosition[3] = parseInt(r.saddleCloth, 10);
  }

  if (!byPosition[1] || !byPosition[2] || !byPosition[3]) return null;
  // Dead heats / duplicate numbers can't be settled automatically —
  // return null so the race is never submitted wrong (it gets
  // auto-cancelled and refunded instead).
  if (new Set([byPosition[1], byPosition[2], byPosition[3]]).size !== 3) return null;

  // Only horses EXPLICITLY flagged as non-runners are refunded. A
  // horse merely missing from the list is NOT treated as a non-runner.
  const nonRunners = [];
  for (const r of runners) {
    const flagged = r.nonRunner === true || r.isNonRunner === true ||
      /^(NR|N\/R|WD)$/i.test(String(r.position || "").trim());
    const num = parseInt(r.saddleCloth, 10);
    if (flagged && Number.isInteger(num)) nonRunners.push(num);
  }
  return { first: byPosition[1], second: byPosition[2], third: byPosition[3], nonRunners };
}

// Second independent source (Sporting Life), used to cross-check
// Racing Post before a result is trusted enough to submit on-chain.
// Confirmed field shape from real data: fastResults[] entries have
// courseName, time, top_horses[] (usually positions 1-3, but a
// non-winning favourite sometimes gets bumped to
// unplaced_favourite[] instead — checked as a fallback for the
// missing 3rd place).
let slCache = { data: null, fetchedAt: 0 };
const SL_CACHE_TTL_MS = 60 * 1000;

async function fetchSportingLifeResults() {
  if (slCache.data && Date.now() - slCache.fetchedAt < SL_CACHE_TTL_MS) return slCache.data;
  const data = await fetchSportingLifeResultsUncached();
  slCache = { data, fetchedAt: Date.now() };
  return data;
}

async function fetchSportingLifeResultsUncached() {
  const html = await fetchHtml("https://www.sportinglife.com/racing/fast-results");
  const idx = html.indexOf('"fastResults":[');
  if (idx === -1) return [];
  const start = idx + '"fastResults":'.length;
  let depth = 0, end = start;
  for (let i = start; i < html.length; i++) {
    if (html[i] === "[") depth++;
    else if (html[i] === "]") { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  try {
    return JSON.parse(html.slice(start, end));
  } catch {
    return [];
  }
}

function extractSportingLifeResult(race) {
  const byPos = {};
  for (const h of race.top_horses || []) {
    if (h.position >= 1 && h.position <= 3) byPos[h.position] = h.saddlecloth_number;
  }
  // 3rd place sometimes lands in unplaced_favourite instead of top_horses
  for (const h of race.unplaced_favourite || []) {
    if (h.position === 3 && !byPos[3]) byPos[3] = h.saddlecloth_number;
  }
  if (!byPos[1] || !byPos[2] || !byPos[3]) return null;
  return { first: byPos[1], second: byPos[2], third: byPos[3] };
}

// Matches a Racing Post race to a Sporting Life entry by course name
// + off-time — there's no shared ID between the two sites, so this
// is the best available correlation key.
function findSportingLifeMatch(slResults, courseName, time) {
  const normalizedCourse = courseName.toLowerCase().replace(/[^a-z]/g, "");
  return slResults.find(r =>
    r.time === time &&
    r.courseName.toLowerCase().replace(/[^a-z]/g, "").includes(normalizedCourse.slice(0, 6))
  );
}

const CROSS_CHECK_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes (was 1hr — too long for users watching claim status, but keep enough margin for the second source to catch up)

// `firstSeenAt` (unix ms) is when Racing Post FIRST showed a result
// for this race — passed in by the caller, which tracks it per
// race. Used to fall back to single-source trust after an hour if
// Sporting Life never posts a matching result, so a race can't get
// stuck unfinalized forever over one missing source.
export async function fetchConfirmedResult(raceId, date, courseName, time, firstSeenAt) {
  const primary = parseRaceResult(await fetchRaceResultRaw(raceId, date));
  if (!primary) return null; // Racing Post doesn't have it yet — nothing to cross-check

  if (!courseName || !time) {
    console.warn("[scraper] no course/time given for cross-check, trusting Racing Post alone");
    return primary;
  }

  const timedOut = firstSeenAt && (Date.now() - firstSeenAt > CROSS_CHECK_TIMEOUT_MS);

  try {
    const slResults = await fetchSportingLifeResults();
    const match = findSportingLifeMatch(slResults, courseName, time);
    if (!match) {
      if (timedOut) {
        console.warn(`[scraper] cross-check timeout (30min) for ${courseName} ${time} — falling back to Racing Post alone`);
        return primary;
      }
      console.warn(`[scraper] no Sporting Life match yet for ${courseName} ${time} — waiting for second source`);
      return null;
    }
    const secondary = extractSportingLifeResult(match);
    if (!secondary) {
      return timedOut ? primary : null;
    }

    const agrees = primary.first === secondary.first && primary.second === secondary.second && primary.third === secondary.third;
    if (!agrees) {
      // A genuine disagreement is never auto-resolved by timeout —
      // that's a real conflict, not a missing-data situation.
      console.error(`[scraper] MISMATCH for ${courseName} ${time}: RP=${JSON.stringify(primary)} SL=${JSON.stringify(secondary)}`);
      return null;
    }
    return primary;
  } catch (err) {
    console.error("[scraper] Sporting Life cross-check failed:", err.message);
    return timedOut ? primary : null;
  }
}
