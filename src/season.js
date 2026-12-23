// season.js — "ARENA Season" task rewards.
//
// Points are earned only by betting on Radix Arena, and every task is
// checked from on-chain data (bet tickets + race results). At the end of
// the season the reward budget is split by points. Payouts are NOT sent
// by the server: the admin CLI writes manifests that the treasury owner
// signs in their own wallet.
//
// Only wallets linked to the Telegram bot take part. Each new bet from
// a linked wallet shows up right away as "pending"; it turns into
// points once its race settles.
// A bet counts when:
//   * it was placed during the season (UK dates),
//   * it is in the season token's pool (e.g. ARENA) with at least the
//     minimum stake (XRD bets only count if minXrd is set),
//   * its race is FINALIZED, with no "refund everyone", and its horse
//     ran (refunded / cancelled bets never count).
import { NETWORK_NAME, COMPONENT, TOTE_RESOURCE, ORACLE_ACCOUNT, LEADERBOARD_EXCLUDE } from "./config.js";
import { loadJson, saveJson } from "./persistence.js";
import { readRaces } from "./oracle.js";
import { LB_KEY } from "./leaderboard.js";

const BASE = `race-scraper:${NETWORK_NAME}:${COMPONENT}`;
export const SEASON_KEY = `${BASE}:season`;
export const SEASON_FINAL_KEY = `${BASE}:season-final`;
const LINKS_KEY = `${BASE}:tg-links`; // same key as telegram-bot.js

export const TASKS = [
  { id: "link",     icon: "🔗", name: "Link your wallet to the bot", points: 10 },
  { id: "first",    icon: "🏇", name: "Place your first {TOKEN} bet",  points: 30 },
  { id: "explorer", icon: "🗺️", name: "Bet on 5 different races",     points: 40, target: 5 },
  { id: "streak",   icon: "🔥", name: "Bet on 3 different days",      points: 50, target: 3 },
  { id: "winner",   icon: "🏆", name: "Back a top-3 finisher",        points: 25, each: true, cap: 10 },
  { id: "top10",    icon: "👑", name: "Season top 10 by {TOKEN} volume", points: 100 }
];

export const ukDate = (iso) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(iso ? new Date(iso) : new Date());

function addDays(date, n) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export async function getSeason() {
  const s = await loadJson(SEASON_KEY);
  return s && s.id ? s : null;
}

// opts: { name, budget, days, minXrd, minToken, token, tokenSymbol, start }
export async function startSeason(opts) {
  const prev = await getSeason();
  const start = opts.start || ukDate();
  const season = {
    id: (prev?.id || 0) + 1,
    name: opts.name || `Season ${(prev?.id || 0) + 1}`,
    start,
    end: addDays(start, Math.max(1, opts.days) - 1),
    budget: Number(opts.budget),
    minXrd: opts.minXrd ? Number(opts.minXrd) : null, // null = XRD bets don't count
    minToken: Number(opts.minToken),
    token: opts.token,
    tokenSymbol: opts.tokenSymbol || "TOKEN",
    buyUrl: opts.buyUrl || null,
    ended: false,
    createdAt: new Date().toISOString()
  };
  await saveJson(SEASON_KEY, season);
  return season;
}

export async function saveSeason(season) { await saveJson(SEASON_KEY, season); }

export const seasonState = (s, today = ukDate()) =>
  !s ? "none" : (today > s.end || s.ended || s.forceEnded) ? "ended" : today < s.start ? "upcoming" : "live";

// Builds everyone's progress for a season from on-chain data.
// -> { season, rows: [{ account, points, tasks:{id:{done,count,points}}, reward, rank, net }], totalPoints }
export async function computeStandings(season) {
  const lb = (await loadJson(LB_KEY)) || { tickets: {}, daily: {} };
  const links = (await loadJson(LINKS_KEY)) || {};
  const excluded = (a) => a === ORACLE_ACCOUNT || LEADERBOARD_EXCLUDE.has(a) || !links[a]?.length;

  // 1) tickets placed in the season with a big enough stake
  const candidates = [];
  for (const [account, list] of Object.entries(lb.tickets || {})) {
    if (excluded(account)) continue;
    for (const t of list) {
      if (!t.placedAt || t.raceId === undefined || t.stake == null) continue;
      const day = ukDate(t.placedAt);
      if (day < season.start || day > season.end) continue;
      const isXrd = !t.paymentResource || t.paymentResource === TOTE_RESOURCE;
      const isToken = t.paymentResource === season.token;
      const min = isToken ? season.minToken : (isXrd && season.minXrd) ? season.minXrd : Infinity;
      if (!(parseFloat(t.stake) >= min)) continue;
      candidates.push({ account, day, isToken, ...t });
    }
  }

  // XRD and token pools of one race share close time and runners.
  const raceKey = (r, c) => (r.closeTime ? `${r.closeTime}:${(r.horses || []).join(",")}` : c.raceId);

  // 2) keep only bets on finalized races that were not refunded
  const races = candidates.length ? await readRaces(candidates.map(c => c.raceId)) : {};
  const per = {};
  const blank = () => ({ bets: 0, volume: 0, races: new Set(), days: new Set(), winRaces: new Set(), pending: [] });
  for (const c of candidates) {
    const r = races[String(c.raceId)];
    if (r && ["Open", "Closed", "ResultSubmitted"].includes(r.status)) {
      (per[c.account] ||= blank()).pending.push({ id: c.id, raceId: c.raceId, stake: parseFloat(c.stake), horseId: c.horseId, isToken: c.isToken });
      continue;
    }
    if (!r || r.status !== "Finalized" || r.refundAll) continue;
    if ((r.nonRunners || []).includes(Number(c.horseId))) continue;
    const p = (per[c.account] ||= blank());
    p.bets += 1;
    if (c.isToken) p.volume += parseFloat(c.stake);
    p.races.add(raceKey(r, c)); // XRD + token pools of one race share a close time
    p.days.add(c.day);
    const res = r.result;
    if (res && [res.first, res.second, res.third].includes(Number(c.horseId))) p.winRaces.add(raceKey(r, c));
  }

  // 3) top 10 by counted token volume
  const top10 = new Set(
    Object.keys(per).filter(a => per[a].volume > 0).sort((a, b) => per[b].volume - per[a].volume).slice(0, 10)
  );

  // 4) points
  const T = Object.fromEntries(TASKS.map(t => [t.id, t]));
  const rows = [];
  for (const [account, p] of Object.entries(per)) {
    const winCount = Math.min(p.winRaces.size, T.winner.cap);
    const tasks = {
      link:     { done: Boolean(links[account]?.length) },
      first:    { done: p.bets >= 1 },
      explorer: { done: p.races.size >= T.explorer.target, count: p.races.size },
      streak:   { done: p.days.size >= T.streak.target, count: p.days.size },
      winner:   { done: winCount > 0, count: winCount },
      top10:    { done: top10.has(account) }
    };
    let points = 0;
    for (const [id, st] of Object.entries(tasks)) {
      st.points = !st.done ? 0 : T[id].each ? T[id].points * st.count : T[id].points;
      points += st.points;
    }
    rows.push({ account, points, tasks, volume: p.volume, bets: p.bets, pending: p.pending });
  }
  rows.sort((a, b) => b.points - a.points || b.bets - a.bets);
  const totalPoints = rows.reduce((s, r) => s + r.points, 0);
  rows.forEach((r, i) => {
    r.rank = i + 1;
    r.reward = totalPoints > 0 ? Math.floor((r.points / totalPoints) * season.budget * 1e6) / 1e6 : 0;
  });
  return { season, rows, totalPoints, computedAt: new Date().toISOString() };
}

// Freezes the final standings once the season is over.
export async function freezeFinal(season) {
  const st = await computeStandings(season);
  await saveJson(SEASON_FINAL_KEY, { ...st, seasonId: season.id });
  return st;
}
export async function getFinal(season) {
  const f = await loadJson(SEASON_FINAL_KEY);
  return f && f.seasonId === season.id ? f : null;
}

// Payout manifests (batches) — signed by the treasury account owner.
export function payoutManifests(standings, fromAccount, batch = 40) {
  const token = standings.season.token;
  const rows = standings.rows.filter(r => r.reward > 0);
  const out = [];
  for (let i = 0; i < rows.length; i += batch) {
    const part = rows.slice(i, i + batch);
    // exact sums in micro-units, so the withdraw equals the deposits
    const micro = part.map(r => BigInt(Math.floor(r.reward * 1e6)));
    const totalMicro = micro.reduce((a, b) => a + b, 0n);
    const dec = (u) => `${u / 1000000n}.${String(u % 1000000n).padStart(6, "0")}`;
    const total = Number(totalMicro) / 1e6;
    let m = `CALL_METHOD\n    Address("${fromAccount}")\n    "withdraw"\n    Address("${token}")\n    Decimal("${dec(totalMicro)}")\n;\n`;
    part.forEach((r, j) => {
      m += `TAKE_FROM_WORKTOP\n    Address("${token}")\n    Decimal("${dec(micro[j])}")\n    Bucket("b${j}")\n;\n`;
      m += `CALL_METHOD\n    Address("${r.account}")\n    "try_deposit_or_refund"\n    Bucket("b${j}")\n    Enum<0u8>()\n;\n`;
    });
    // anything refused or left over goes back to the treasury
    m += `CALL_METHOD\n    Address("${fromAccount}")\n    "deposit_batch"\n    Expression("ENTIRE_WORKTOP")\n;\n`;
    out.push({ manifest: m, count: part.length, total });
  }
  return out;
}
