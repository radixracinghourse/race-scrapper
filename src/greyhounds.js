// greyhounds.js — UK greyhound racing on the same RaceMarket contract.
//
//   Racecards : Sporting Life (today's meetings, traps, dogs)
//   Results   : GBGB, the sport's governing body (official results API)
//
// Bets are on the TRAP. If a reserve runs from that trap the bet stands;
// if nothing runs from it, the trap is a non-runner and is refunded.
//
// Everything here fails safe: a page that does not look exactly as
// expected throws, so the race is simply not opened (or not settled).
import * as cheerio from "cheerio";
import { fetchRawHtml } from "./scraper.js";

const SL = "https://www.sportinglife.com";
const GBGB = "https://api.gbgb.org.uk/api";

// Tracks whose results GBGB publishes. Others are not offered at all,
// because we could not settle them.
const TRACKS = {
  "nottingham": "Nottingham", "kinsley": "Kinsley", "monmore": "Monmore", "romford": "Romford",
  "doncaster": "Doncaster", "harlow": "Harlow", "hove": "Hove", "dunstall-park": "Dunstall Park",
  "yarmouth": "Yarmouth", "sunderland": "Sunderland", "newcastle": "Newcastle", "sheffield": "Sheffield",
  "towcester": "Towcester", "oxford": "Oxford", "central-park": "Central Park"
};

export const isDog = (race) => race?.game === "greyhounds";
export const runnerLabel = (race, n) => (isDog(race) ? `Trap ${n}` : `№${n}`);

const norm = (s) => String(s || "").replace(/\(.*?\)/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
export const ukToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());

// ---------------------------------------------------------------
// Racecards
// ---------------------------------------------------------------
export function parseCardList(html, date) {
  const $ = cheerio.load(html);
  const byTrack = {};
  $("a[href*='/greyhounds/racecards/']").each((_, el) => {
    const m = ($(el).attr("href") || "").match(/\/greyhounds\/racecards\/(\d{4}-\d\d-\d\d)\/([a-z0-9-]+)\/racecard\/(\d+)/);
    const time = $(el).text().match(/\b([01]\d|2[0-3]):[0-5]\d\b/)?.[0];
    if (!m || !time || m[1] !== date || !TRACKS[m[2]]) return;
    (byTrack[m[2]] ||= new Map()).set(m[3], { id: m[3], time, path: m[0] });
  });
  return Object.entries(byTrack).map(([slug, races]) => ({
    course: TRACKS[slug], game: "greyhounds", date,
    races: [...races.values()].sort((a, b) => a.time.localeCompare(b.time)).map((r, i) => ({
      raceId: `gh-${r.id}`, game: "greyhounds", course: TRACKS[slug], date, time: r.time,
      title: `Race ${i + 1}`, sourceUrl: SL + r.path
    }))
  }));
}
export async function fetchDogCard() {
  const date = ukToday();
  return parseCardList(await fetchRawHtml(`${SL}/greyhounds/racecards`), date);
}

// All visible text (plus image labels), one piece per " | ".
export function pageText(html) {
  const $ = cheerio.load(html);
  $("script,style,noscript,svg title").remove();
  const out = [];
  const walk = (node) => {
    if (node.type === "text") { const t = node.data.replace(/\s+/g, " ").trim(); if (t) out.push(t); }
    if (node.name === "img" && node.attribs?.alt) out.push(node.attribs.alt.trim());
    for (const c of node.children || []) walk(c);
  };
  walk($("body")[0] || $.root()[0]);
  return out.join(" | ");
}

// Each runner reads: trap number, dog name, "(d - bk)" = sex and colour,
// then best/last time, trainer, breeding and "Form: 12345".
const SEX = String.raw`\([\s|]*[db][\s|]*-[\s|]*[a-z][a-z &/]*[\s|]*\)`;
export function parseRunners(html) {
  const text = pageText(html);
  const total = (text.match(new RegExp(SEX, "gi")) || []).length;
  const re = new RegExp(String.raw`(?:^|[\s|])(?:trap\s*)?([1-8])[\s|]+([A-Za-z][A-Za-z0-9'’.&\- ]{1,40}?)[\s|]*(?:\((?:res|r|w|m)\)[\s|]*)?${SEX}`, "gi");
  const hits = [...text.matchAll(re)];
  const horses = hits.map((h, i) => {
    const rest = text.slice(h.index + h[0].length, hits[i + 1]?.index ?? h.index + h[0].length + 600);
    return {
      number: Number(h[1]), name: h[2].trim(),
      jockey: rest.match(/Trainer[\s:|]+([A-Z][A-Za-z'’.\- ]{2,40})/)?.[1]?.trim() || "",
      trainer: rest.match(/Form[\s:|]+([0-9A-Z-]{1,8})\b/)?.[1] ? `Form ${rest.match(/Form[\s:|]+([0-9A-Z-]{1,8})\b/)[1]}` : ""
    };
  });
  if (horses.length < 4) throw new Error(`only ${horses.length} dogs readable`);
  if (horses.length !== total) throw new Error("some dogs could not be read");
  // Traps are always listed 1, 2, 3...: anything else means we misread.
  if (horses.some((h, i) => i && h.number <= horses[i - 1].number)) throw new Error("trap numbers out of order");
  return horses;
}
export async function fetchDogRace(url) {
  return { horses: parseRunners(await fetchRawHtml(url)) };
}
export async function debugDogRace(url) {
  const html = await fetchRawHtml(url);
  let horses = null, error = null;
  try { horses = parseRunners(html); } catch (e) { error = e.message; }
  return { url, horses, error, text: pageText(html).slice(0, 5000) };
}

// ---------------------------------------------------------------
// Official results
// ---------------------------------------------------------------
async function getJson(url) {
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (radixarena.lol)" },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`GBGB HTTP ${res.status}`);
  return res.json();
}

const listCache = new Map(); // date -> { items, at }
export async function fetchResultList(date) {
  const c = listCache.get(date);
  if (c && Date.now() - c.at < 60000) return c.items;
  const items = [];
  for (let page = 1, pages = 1; page <= Math.min(pages, 15); page++) {
    const d = await getJson(`${GBGB}/results?page=${page}&itemsPerPage=20&date=${date}&race_type=race`);
    items.push(...(d.items || []));
    pages = d.meta?.pageCount || 1;
  }
  listCache.clear();
  listCache.set(date, { items, at: Date.now() });
  return items;
}

// "(4-2-1) £12.30" -> [4,2,1]
const combo = (s) => (String(s || "").match(/\((\d(?:-\d)+)\)/)?.[1] || "").split("-").filter(Boolean).map(Number);

// One GBGB race -> { first, second, third, nonRunners } | { cancel } | null (not complete yet)
export function parseOfficialRace(raw, dogs) {
  const traps = raw?.traps || [];
  const ran = traps.filter(t => t.resultPosition != null || t.SP || t.resultComment);
  const placed = ran.filter(t => Number(t.resultPosition) >= 1);
  if (!placed.length) return null;

  // Same race? Most dogs must stand in the same traps as on our card
  // (one or two may have been replaced by a reserve).
  const same = Object.entries(dogs).filter(([n, name]) =>
    traps.some(t => Number(t.trapNumber) === Number(n) && t.dogName && norm(t.dogName) === norm(name))).length;
  if (same < Math.max(2, Object.keys(dogs).length - 2)) throw new Error("dogs do not match our racecard");

  const at = (p) => placed.filter(t => Number(t.resultPosition) === p);
  if ([1, 2, 3].some(p => at(p).length > 1)) return { cancel: "dead heat" };
  if (ran.length < 3) return { cancel: "fewer than three dogs ran" };
  if ([1, 2, 3].some(p => at(p).length === 0)) return null;
  const order = [1, 2, 3].map(p => Number(at(p)[0].trapNumber));

  // The official forecast/tricast must tell the same story.
  for (const c of [combo(raw.raceForecast), combo(raw.raceTricast)]) {
    if (c.length && c.some((n, i) => n !== order[i])) throw new Error(`order ${order} differs from dividend ${c}`);
  }
  const ranTraps = new Set(ran.map(t => Number(t.trapNumber)));
  const nonRunners = Object.keys(dogs).map(Number).filter(n => !ranTraps.has(n));
  return { first: order[0], second: order[1], third: order[2], nonRunners };
}

const mins = (t) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + m; };
export async function fetchDogResult(race) {
  const list = await fetchResultList(race.date);
  const hit = list
    .filter(i => norm(i.trackName) === norm(race.course) && Math.abs(mins(i.raceTime) - mins(race.time)) <= 5)
    .sort((a, b) => Math.abs(mins(a.raceTime) - mins(race.time)) - Math.abs(mins(b.raceTime) - mins(race.time)))[0];
  if (!hit) return null;
  const meetings = await getJson(`${GBGB}/results/meeting/${hit.meetingId}`);
  const raw = (Array.isArray(meetings) ? meetings : [meetings]).flatMap(m => m.races || []).find(r => r.raceId === hit.raceId);
  return raw ? parseOfficialRace(raw, race.dogs || {}) : null;
}
