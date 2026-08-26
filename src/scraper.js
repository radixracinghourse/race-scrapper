// scraper.js — pulls today's racecard, results, and course banner
// photos from Racing Post. Selectors are built around URL PATTERNS
// (href/src shapes) rather than CSS class names — Racing Post
// reskins its CSS often, but /racecards/{id}/{slug}/{date}/{raceId}
// and rp-assets.com/course-photos/{code}.jpg have stayed stable.

import axios from "axios";
import * as cheerio from "cheerio";

const RACINGPOST_BASE = "https://www.racingpost.com";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
  "Referer": "https://www.google.com/",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "cross-site",
  "Connection": "keep-alive"
};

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

export async function fetchTodaysCard() {
  const res = await axios.get(`${RACINGPOST_BASE}/racecards/`, { headers: HEADERS, timeout: 10000 });
  const $ = cheerio.load(res.data);

  const meetings = [];

  // Each meeting block contains a course photo <img> and one or more
  // race links matching /racecards/{id}/{slug}/{date}/{raceId}
  $("img[src*='course-photos']").each((_, imgEl) => {
    const img = $(imgEl);
    const courseName = img.attr("alt")?.replace(" racecourse", "").trim();
    if (!courseName) return;

    const coursePhotoUrl = extractRealImageUrl(img.attr("src"));

    // Walk up to the nearest ancestor that also contains this
    // meeting's race links, then collect them.
    const container = img.closest("div, section, li");
    const raceLinks = container.find("a[href*='/racecards/']").filter((_, a) => {
      const href = $(a).attr("href") || "";
      return /\/racecards\/\d+\/[^/]+\/\d{4}-\d{2}-\d{2}\/\d+/.test(href);
    });

    const races = [];
    raceLinks.each((_, a) => {
      const href = $(a).attr("href");
      const text = $(a).text().trim();
      const timeMatch = text.match(/^(\d{2}:\d{2})/);
      const idMatch = href.match(/\/racecards\/(\d+)\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/(\d+)/);
      if (!timeMatch || !idMatch) return;

      races.push({
        time: timeMatch[1],
        title: text.replace(timeMatch[1], "").trim(),
        sourceUrl: `${RACINGPOST_BASE}${href}`,
        courseId: idMatch[1],
        date: idMatch[3],
        raceId: idMatch[4]
      });
    });

    if (races.length > 0) {
      meetings.push({ course: courseName, coursePhotoUrl, races });
    }
  });

  return meetings;
}

// Fetches full runner list for a single race — call this lazily
// (only when a race is about to open for betting), not for every
// race on every poll, to keep request volume reasonable.
export async function fetchRaceCard(sourceUrl) {
  const res = await axios.get(sourceUrl, { headers: HEADERS, timeout: 10000 });
  const $ = cheerio.load(res.data);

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
    const res = await axios.get(sourceUrl, { headers: HEADERS, timeout: 8000 });
    const $ = cheerio.load(res.data);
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
