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

function slugify(name) {
  return name
    .replace(/\([^)]*\)/g, "")           // drop "(AW)", "(IRE)" etc
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function todayDateString() {
  const d = new Date();
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

// Step 1: list every meeting today (course name, photo, id) from the
// overview page — race-level times are NOT reliably present here
// because only the first meeting is auto-expanded.
async function listTodaysMeetings() {
  const html = await fetchHtml(`${RACINGPOST_BASE}/racecards/`);
  const $ = cheerio.load(html);

  const meetings = [];
  $("[data-testid^='Container__MeetingHeader__']").each((_, el) => {
    const testId = $(el).attr("data-testid") || "";
    const courseId = testId.replace("Container__MeetingHeader__", "");
    const nameEl = $(el).find("[data-testid='Text__MeetingTitle']");
    const courseName = nameEl.text().trim();
    if (!courseId || !courseName) return;

    const img = $(el).find("img[src*='course-photos']").first();
    const coursePhotoUrl = img.length ? extractRealImageUrl(img.attr("src")) : null;

    meetings.push({
      courseId,
      course: courseName,
      slug: slugify(courseName),
      coursePhotoUrl
    });
  });
  return meetings;
}

// Step 2: visit each meeting's own page to get individual race times
// + links, which ARE reliably present there (not gated behind an
// expand click).
async function fetchMeetingRaces(meeting, date) {
  const meetingUrl = `${RACINGPOST_BASE}/racecards/${meeting.courseId}/${meeting.slug}/${date}/`;
  const html = await fetchHtml(meetingUrl);
  const $ = cheerio.load(html);

  const races = [];
  $("a[href*='/racecards/']").each((_, a) => {
    const href = $(a).attr("href") || "";
    const idMatch = href.match(/\/racecards\/(\d+)\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/(\d+)/);
    if (!idMatch) return;

    const text = $(a).text().trim();
    const timeMatch = text.match(/^(\d{2}:\d{2})/);
    if (!timeMatch) return;

    races.push({
      time: timeMatch[1],
      title: text.replace(timeMatch[1], "").trim(),
      sourceUrl: `${RACINGPOST_BASE}${href}`,
      courseId: idMatch[1],
      date: idMatch[3],
      raceId: idMatch[4]
    });
  });

  // de-dupe (the page structure can repeat the same link in mobile
  // + desktop variants of the same component)
  const seen = new Set();
  return races.filter(r => {
    if (seen.has(r.raceId)) return false;
    seen.add(r.raceId);
    return true;
  });
}

export async function fetchTodaysCard() {
  const date = todayDateString();
  const meetings = await listTodaysMeetings();

  const result = [];
  for (const meeting of meetings) {
    try {
      const races = await fetchMeetingRaces(meeting, date);
      if (races.length > 0) {
        result.push({
          course: meeting.course,
          coursePhotoUrl: meeting.coursePhotoUrl,
          races
        });
      }
    } catch (err) {
      console.error(`[scraper] failed fetching races for ${meeting.course}:`, err.message);
    }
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
