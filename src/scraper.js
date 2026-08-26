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
function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });
  }
  return browserPromise;
}

export async function fetchRawHtml(url) {
  return fetchHtml(url);
}

async function fetchHtml(url) {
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
  const $ = cheerio.load(html);

  // NOTE: horse-level selectors (name/jockey/trainer/number/photo)
  // need to be filled in against the real race-detail page HTML —
  // we've only confirmed the meetings-list page structure so far.
  // Flagging clearly rather than guessing at unverified selectors.
  return {
    horses: [],
    _todo: "inspect a real race URL's HTML to fill in horse-level selectors"
  };
}

async function fetchResultFrom(sourceUrl) {
  try {
    const html = await fetchHtml(sourceUrl);
    const $ = cheerio.load(html);
    // NOTE: same as above — needs real result-page HTML to finish.
    return null;
  } catch (err) {
    console.error(`[scraper] fetch failed for ${sourceUrl}:`, err.message);
    return null;
  }
}

export async function fetchConfirmedResult(raceUrl, secondarySourceUrl) {
  const [a, b] = await Promise.all([
    fetchResultFrom(raceUrl),
    fetchResultFrom(secondarySourceUrl)
  ]);
  if (!a || !b) return null;
  const matches = a.first === b.first && a.second === b.second && a.third === b.third;
  if (!matches) {
    console.warn(`[scraper] MISMATCH:`, a, b);
    return null;
  }
  return a;
}
