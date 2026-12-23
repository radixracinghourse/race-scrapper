// greyhounds.js — UK and Irish greyhound racing on the RaceMarket contract.
//
//   UK      racecards: Sporting Life     results: GBGB (governing body)
//   Ireland racecards and results: Greyhound Racing Ireland (governing body)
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

// Irish off times are published as "approx.", so betting closes earlier
// there: nobody may bet on a race that could already be running.
export const closeLeadOf = (race) => (race?.country === "IE" ? 180 : 60);

export const isDog = (race) => race?.game === "greyhounds";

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
    course: TRACKS[slug], game: "greyhounds", country: "GB", date,
    races: [...races.values()].sort((a, b) => a.time.localeCompare(b.time)).map((r, i) => ({
      raceId: `gh-${r.id}`, game: "greyhounds", country: "GB", course: TRACKS[slug], date, time: r.time,
      title: `Race ${i + 1}`, sourceUrl: SL + r.path
    }))
  }));
}
const fetchUkCard = async (date) => parseCardList(await fetchRawHtml(`${SL}/greyhounds/racecards`), date);
export const fetchDogCard = (country, date = ukToday()) => (country === "IE" ? fetchIrishCard(date) : fetchUkCard(date));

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
      jockey: rest.match(/\bT(?:rainer)?\s*:[\s|]*([A-Z][A-Za-z'’.\- ]{2,40})/)?.[1]?.trim() || "",
      trainer: rest.match(/Form[\s:|]+([0-9A-Z-]{1,8})\b/)?.[1] ? `Form ${rest.match(/Form[\s:|]+([0-9A-Z-]{1,8})\b/)[1]}` : ""
    };
  });
  if (horses.length < 4) throw new Error(`only ${horses.length} dogs readable`);
  if (horses.length !== total) throw new Error("some dogs could not be read");
  // Traps are always listed 1, 2, 3...: anything else means we misread.
  if (horses.some((h, i) => i && h.number <= horses[i - 1].number)) throw new Error("trap numbers out of order");
  return horses;
}
const runnersOf = (html, race) => (race.country === "IE" ? parseIrishCard(html).find(r => r.no === race.raceNo)?.horses : parseRunners(html));
export async function fetchDogRace(race) {
  const horses = runnersOf(await fetchRawHtml(race.sourceUrl), race);
  if (!horses) throw new Error("race not on the card any more");
  return { horses };
}
export async function debugDogRace(race) {
  const html = await fetchRawHtml(race.sourceUrl);
  let horses = null, error = null;
  try { horses = runnersOf(html, race); } catch (e) { error = e.message; }
  return { url: race.sourceUrl, horses, error, text: pageText(html).slice(0, 5000) };
}

// ---------------------------------------------------------------
// Ireland
// ---------------------------------------------------------------
const GRI = "https://www.grireland.ie";
const IE_TRACKS = {
  KKY: "Kilkenny", MGR: "Mullingar", CML: "Clonmel", LFD: "Lifford", YGL: "Youghal", ECY: "Enniscorthy",
  NWB: "Newbridge", SPK: "Shelbourne Park", TRL: "Tralee", GLY: "Galway", THR: "Thurles", DLK: "Dundalk",
  CRK: "Curraheen Park", LMK: "Limerick"
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const irishDate = (d) => { const [y, m, day] = d.split("-"); return `${day}-${MONTHS[m - 1]}-${y}`; };
const irishResultUrl = (track, date) => `${GRI}/results/view-results/?track=${track}&date=${irishDate(date)}`;
const titleCase = (s) => s.toLowerCase().replace(/(^|[\s-])([a-z])/g, (_, a, b) => a + b.toUpperCase());

function irishLinks(html, page) {
  const $ = cheerio.load(html);
  const out = new Map();
  $(`a[href*='${page}']`).each((_, el) => {
    const u = new URL(($(el).attr("href") || "").replace(/&amp;/g, "&"), GRI);
    const track = u.searchParams.get("track"), id = u.searchParams.get("id"), date = u.searchParams.get("date");
    if (track && date) out.set(`${track}|${id}|${date}`, { track, id, date, url: u.href });
  });
  return [...out.values()];
}

// "Race 1 | ... | 10:57 Approx." followed by "Trap 1 | DOG NAME | ..."
export function parseIrishCard(html) {
  const text = pageText(html);
  const heads = [...text.matchAll(/\bRace\s+(\d{1,2})\b(?:(?!\bRace\s+\d{1,2}\b)[\s\S]){0,300}?\b(\d{1,2}:\d\d)[\s|]*Approx/g)];
  return heads.map((h, i) => {
    const part = text.slice(h.index + h[0].length, heads[i + 1]?.index ?? text.length);
    const horses = [...part.matchAll(/\bTrap[\s|]*([1-8])\s*\|\s*([A-Z0-9][A-Z0-9 '’.&-]{1,40}?)\s*(?=\||$)/g)]
      .filter(m => /[A-Z]/.test(m[2]))
      .map(m => ({ number: Number(m[1]), name: titleCase(m[2].trim()), jockey: "", trainer: "" }));
    return { no: Number(h[1]), time: h[2].padStart(5, "0"), horses };
  }).filter((r, i, all) => {
    // Anything out of order means we misread the page.
    if (r.horses.some((x, k) => k && x.number <= r.horses[k - 1].number)) throw new Error(`race ${r.no}: traps out of order`);
    if (i && (r.no <= all[i - 1].no || r.time <= all[i - 1].time)) throw new Error("races out of order");
    return r.horses.length >= 4;
  });
}

async function fetchIrishCard(date) {
  const links = irishLinks(await fetchRawHtml(`${GRI}/racing/upcoming-race-cards/`), "upcoming-race-card-summary");
  if (!links.length) throw new Error("no Irish racecards found");
  const out = [];
  for (const l of links.filter(l => l.date === irishDate(date) && IE_TRACKS[l.track] && l.id)) {
    const races = parseIrishCard(await fetchRawHtml(l.url));
    if (!races.length) throw new Error(`${l.track}: racecard not readable`);
    out.push({
      course: IE_TRACKS[l.track], game: "greyhounds", country: "IE", date,
      races: races.map(r => ({
        raceId: `gh-ie-${l.track}-${l.id}-${r.no}`, game: "greyhounds", country: "IE", course: IE_TRACKS[l.track],
        track: l.track, raceNo: r.no, date, time: r.time, title: `Race ${r.no}`, sourceUrl: l.url
      }))
    });
  }
  if (out.length) await checkIrishResults(date);
  return out;
}

// Result tables: a "Race N - ..." heading, then one row per dog with
// position ("1."), trap and name. -> { raceNo: [{ trapNumber, dogName, resultPosition, SP }] }
export function parseIrishResults(html) {
  const $ = cheerio.load(html);
  const races = {};
  let current = null;
  const textOf = (n) => n.type === "text" ? n.data
    : n.name === "img" ? ` ${n.attribs?.alt || (n.attribs?.src || "").match(/(\d)\.(?:png|gif|jpe?g|svg)/i)?.[1] || ""} `
    : (n.children || []).map(textOf).join("");
  const hasRow = (n) => (n.children || []).some(c => c.name === "tr" || hasRow(c));
  const walk = (n) => {
    if (n.type === "text") {
      const m = n.data.match(/^\s*Race\s+(\d{1,2})\b/);
      if (m) current = Number(m[1]);
      else if (/^\s*Race\s*-/.test(n.data)) current = null; // empty section
      return;
    }
    if (n.name === "script" || n.name === "style") return;
    if (n.name === "tr" && !hasRow(n)) {
      const cells = n.children.filter(c => c.name === "td" || c.name === "th").map(c => textOf(c).replace(/\s+/g, " ").trim());
      const trap = cells[1]?.match(/^(?:trap\s*)?([1-8])$/i)?.[1];
      if (current && trap && /[a-z]/i.test(cells[2] || "")) {
        (races[current] ||= []).push({
          trapNumber: trap, dogName: cells[2],
          resultPosition: cells[0].match(/^(\d)\.?$/)?.[1] ? Number(cells[0][0]) : null,
          SP: cells.find(c => /^\d+\/\d+\s*(?:j?f)?$|^evs?f?$/i.test(c)) || null
        });
        return;
      }
    }
    for (const c of n.children || []) walk(c);
  };
  walk($("body")[0] || $.root()[0]);
  return races;
}

const irishPages = new Map(); // url -> { races, at }
async function irishResults(url) {
  const c = irishPages.get(url);
  if (c && Date.now() - c.at < 45000) return c.races;
  const races = parseIrishResults(await fetchRawHtml(url));
  if (irishPages.size > 20) irishPages.clear();
  irishPages.set(url, { races, at: Date.now() });
  return races;
}

// Before offering Irish races, prove that we can read a finished
// meeting: at least four races with a clean 1-2-3.
let irishCheckedOn = null;
async function checkIrishResults(date) {
  if (irishCheckedOn === date) return;
  const last = irishLinks(await fetchRawHtml(`${GRI}/results/`), "view-results").find(l => l.date !== irishDate(date));
  if (!last) throw new Error("no finished Irish meeting to check");
  const races = Object.values(await irishResults(last.url));
  const good = races.filter(rows => [1, 2, 3].every(p => rows.filter(r => r.resultPosition === p).length === 1)).length;
  if (good < 4) throw new Error(`Irish results not readable (${good} of ${races.length} races, ${last.track} ${last.date})`);
  irishCheckedOn = date;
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
  if (race.country === "IE") {
    const rows = (await irishResults(irishResultUrl(race.track, race.date)))[race.raceNo];
    return rows ? parseOfficialRace({ traps: rows }, race.dogs || {}) : null;
  }
  const list = await fetchResultList(race.date);
  const hit = list
    .filter(i => norm(i.trackName) === norm(race.course) && Math.abs(mins(i.raceTime) - mins(race.time)) <= 5)
    .sort((a, b) => Math.abs(mins(a.raceTime) - mins(race.time)) - Math.abs(mins(b.raceTime) - mins(race.time)))[0];
  if (!hit) return null;
  const meetings = await getJson(`${GBGB}/results/meeting/${hit.meetingId}`);
  const raw = (Array.isArray(meetings) ? meetings : [meetings]).flatMap(m => m.races || []).find(r => r.raceId === hit.raceId);
  return raw ? parseOfficialRace(raw, race.dogs || {}) : null;
}
