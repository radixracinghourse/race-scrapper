// telegram-bot.js — community bot for the Radix Arena Telegram group.
//
// Automatic posts (to TELEGRAM_CHAT_ID):
//   🎯 live bets      — every new stake on an open race (pool watcher)
//   ⏰ last call      — N minutes before betting closes
//   💰 big wins       — a claim above TELEGRAM_BIG_WIN_ALERT XRD
//   📊 daily recap    — volume, players, top winners & bettors
// Commands (anyone in the group / DM):
//   /next  /races  /top  /today  /help
//
// Everything is best-effort: Telegram problems never affect betting
// or settlement.
import crypto from "node:crypto";
import { TELEGRAM, IS_MAINNET, EXPLORER_URL, NETWORK_NAME, COMPONENT, WEEKLY_PRIZE_TEXT } from "./config.js";
import { announce, send, keyboard, siteLink, raceLink, alertAdmin, gamesKeyboard } from "./notify.js";
import { loadJson, saveJson } from "./persistence.js";
import { runnerLabel, gameIcon } from "./games.js";
import { TASKS, getSeason, saveSeason, seasonState, computeStandings, freezeFinal, getFinal } from "./season.js";

let deps = null; // { getMeetings, readRaces, closeTimeOf, getLeaderboard, getDailyStats }
const stakeSnapshots = new Map(); // onChainRaceId -> { horse: amount }
const countdownSent = new Set();  // `${raceId}:${minutes}`
let watching = false;

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
const short = (a) => (a.length > 24 ? `${a.slice(0, 12)}…${a.slice(-6)}` : a);
const acctLink = (a) => `<a href="${EXPLORER_URL}/account/${a}">${esc(short(a))}</a>`;
const nowSec = () => Math.floor(Date.now() / 1000);

export function initBot(d) { deps = d; loadLinks(); }

// "💰 Pools" lines: one per pool, with the favourite where there are bets.
function poolLines(pools, race) {
  const line = (p) => {
    const fav = favourite(p.stakes, p.total);
    return `<b>${fmt(p.total)} ${esc(p.symbol)}</b>${fav ? ` · fav ${runnerLabel(race, fav.horse)} (${fav.pct}%)` : ""}`;
  };
  if (pools.length === 1) return `💰 Pool: ${line(pools[0])}`;
  return `💰 Pools:\n${pools.map(p => `• ${line(p)}`).join("\n")}`;
}

function poolsOnChainIds(race) {
  return (deps.poolsOf ? deps.poolsOf(race) : [race]).map(p => p.onChainRaceId).filter(id => id != null);
}

// ---------------------------------------------------------------
// Wallet <-> Telegram links for personal DM alerts.
// All bet data is public on-chain, so linking needs no signature:
// the worst a wrong link does is send someone public info.
// ---------------------------------------------------------------
const LINKS_KEY = `race-scraper:${NETWORK_NAME}:${COMPONENT}:tg-links`;
let links = {};             // account -> [chatId]
const linkCodes = new Map(); // code -> { account, expires }
let botUsername = null;

async function loadLinks() {
  const saved = await loadJson(LINKS_KEY);
  if (saved && typeof saved === "object") links = saved;
}
const saveLinks = () => saveJson(LINKS_KEY, links);

export function chatsFor(account) { return links[account] || []; }

function linkAccount(chatId, account) {
  const list = (links[account] ||= []);
  if (!list.includes(chatId)) list.push(chatId);
  saveLinks();
}

function unlinkChat(chatId) {
  for (const [acc, list] of Object.entries(links)) {
    links[acc] = list.filter(c => c !== chatId);
    if (!links[acc].length) delete links[acc];
  }
  saveLinks();
}

const accountsOf = (chatId) => Object.entries(links).filter(([, l]) => l.includes(chatId)).map(([a]) => a);

// Short one-time code for the website's "Get DM alerts" button
// (Telegram start parameters are limited to 64 characters).
export function createLinkCode(account) {
  const code = crypto.randomBytes(6).toString("hex");
  linkCodes.set(code, { account, expires: Date.now() + 15 * 60 * 1000 });
  for (const [c, v] of linkCodes) if (v.expires < Date.now()) linkCodes.delete(c);
  return { code, url: botUsername ? `https://t.me/${botUsername}?start=link_${code}` : null };
}

export const getBotUsername = () => botUsername;

async function dm(account, html, markup) {
  for (const chatId of chatsFor(account)) await send(chatId, html + (IS_MAINNET ? "" : " <i>(testnet)</i>"), markup);
}

async function symbolOf(resource) {
  try { return (await deps.metaFor(resource)).symbol; } catch { return "XRD"; }
}

const PLACE = { 1: "🥇 1st", 2: "🥈 2nd", 3: "🥉 3rd" };

// 🔔 personal alerts, called by the server on race events
export async function dmRaceEvent(kind, course, race, extra = {}) {
  if (!deps || !TELEGRAM.token || !race.onChainRaceId) return;
  const byAccount = deps.ticketsInRace(race.onChainRaceId);
  for (const [account, tickets] of Object.entries(byAccount)) {
    if (!chatsFor(account).length) continue;
    const sym = await symbolOf(tickets[0].paymentResource);
    const horses = [...new Set(tickets.map(t => t.horseId))];
    const title = `<b>${esc(race.time)} ${esc(course)}</b>`;
    if (kind === "off") {
      await dm(account, `🏁 ${title} is off!\nYou're on ${horses.map(h => runnerLabel(race, h)).join(", ")}. Good luck! 🍀`, null);
    } else if (kind === "result") {
      const r = extra.result;
      const pos = (h) => (h === r.first ? 1 : h === r.second ? 2 : h === r.third ? 3 : 0);
      const lines = horses.map(h => {
        const who = runnerLabel(race, h);
        if ((r.nonRunners || []).includes(h)) return `${who} — non-runner, refunded`;
        const p = pos(h);
        return p ? `${who} — ${PLACE[p]} ✅` : `${who} — unplaced`;
      });
      await dm(account, `📣 Result for ${title}\n${lines.join("\n")}\n⏳ Payouts unlock in 10 minutes.`, null);
    } else if (kind === "settled") {
      // Tell each bettor what actually happened to their tickets.
      const pool = (await deps.readRaces([race.onChainRaceId]).catch(() => ({})))[String(race.onChainRaceId)];
      const r = pool?.result;
      let won = 0, refunded = 0, lost = 0;
      for (const t of tickets) {
        const h = Number(t.horseId);
        if (pool?.status === "Cancelled" || pool?.refundAll || (pool?.nonRunners || []).includes(h)) refunded++;
        else if (r && [r.first, r.second, r.third].includes(h)) won++;
        else lost++;
      }
      const lines = [];
      if (won) lines.push(`🏆 ${won} winning ticket${won > 1 ? "s" : ""} — claim your ${sym}!`);
      if (refunded) lines.push(pool?.refundAll
        ? `↩️ Nobody backed a top-3 finisher, so every bet is refunded in full — collect your ${sym}.`
        : `↩️ ${refunded} ticket${refunded > 1 ? "s" : ""} refunded in full.`);
      if (lost) lines.push(`❌ ${lost} ticket${lost > 1 ? "s" : ""} didn't place this time.`);
      await dm(account, `💸 ${title} is settled\n${lines.join("\n")}`,
        won || refunded ? keyboard([[[won ? "💸 Claim now" : "↩️ Collect refund", siteLink()]]]) : null);
    } else if (kind === "cancelled") {
      await dm(account, `↩️ ${title} was cancelled — your ${sym} is refundable in full.`, keyboard([[["↩️ Get my refund", siteLink()]]]));
    }
  }
}
export const botEnabled = () => Boolean(TELEGRAM.token);

function favourite(stakes, total) {
  const entries = Object.entries(stakes || {}).map(([h, v]) => [h, parseFloat(v)]).filter(([, v]) => v > 0);
  if (!entries.length || !(total > 0)) return null;
  entries.sort((a, b) => b[1] - a[1]);
  return { horse: entries[0][0], pct: Math.round(entries[0][1] / total * 100), backed: entries.length };
}

function todaysRaces() {
  const out = [];
  for (const m of deps.getMeetings()) for (const r of m.races) out.push({ meeting: m, race: r });
  return out;
}

// ---------------------------------------------------------------
// Pool watcher: live bets + last call (runs every 30s)
// ---------------------------------------------------------------
export async function watchTick() {
  if (!deps || !TELEGRAM.token || !TELEGRAM.chatId || watching) return;
  watching = true;
  try {
    const now = nowSec();
    // One entry per pool (XRD pool = the race itself, plus token pools).
    const dogs = (deps.getDogs?.() || []).flatMap(m => m.races.map(r => ({ meeting: m, race: r })));
    const derby = (deps.getDerby?.() || []).flatMap(m => m.races.map(r => ({ meeting: m, race: r })));
    const all = [...todaysRaces(), ...dogs, ...derby]
      .flatMap(x => (deps.poolsOf ? deps.poolsOf(x.race) : [x.race]).map(p => ({ meeting: x.meeting, race: p, isMain: p === x.race })))
      .map(x => ({ ...x, close: deps.closeTimeOf(x.race) }))
      .filter(x => x.close > now - 120);
    const onchainIds = all.filter(x => x.race.onChainRaceId).map(x => x.race.onChainRaceId);
    const pools = onchainIds.length ? await deps.readRaces(onchainIds) : {};

    for (const { meeting, race, close, isMain } of all) {
      const pool = race.onChainRaceId ? pools[String(race.onChainRaceId)] : null;
      const total = pool ? parseFloat(pool.totalPool) : 0;
      const sym = pool ? await symbolOf(pool.paymentResource) : await symbolOf(race.paymentResource);

      // 🏁 personal "your race is off" DMs
      if (race.onChainRaceId && close <= now && close > now - 90 && !countdownSent.has(`${race.onChainRaceId}:off`)) {
        countdownSent.add(`${race.onChainRaceId}:off`);
        dmRaceEvent("off", meeting.course, race);
      }

      // 🎯 live bets
      if (pool) {
        // A race opened in the last 5 min starts from an empty snapshot,
        // so its very first bet is announced too.
        const prev = stakeSnapshots.get(String(race.onChainRaceId)) ||
          (Date.now() - (race.pendingCreateAt || 0) < 300000 ? {} : null);
        const cur = pool.horseStakes || {};
        if (prev) {
          const lines = [];
          for (const [h, v] of Object.entries(cur)) {
            const delta = parseFloat(v) - parseFloat(prev[h] || 0);
            if (delta > 0 && delta >= TELEGRAM.minBetAlert) lines.push(`+${fmt(delta)} ${sym} on ${runnerLabel(race, h)}`);
          }
          if (lines.length) {
            const fav = favourite(cur, total);
            await announce(
              `🎯 <b>NEW BETS · ${esc(race.time)} ${esc(meeting.course)}</b>\n${lines.join("\n")}\n━━━━━━━━━━━━━━\n` +
              `💰 Pool: <b>${fmt(total)} ${sym}</b>${fav ? `\n⭐ Favourite: ${runnerLabel(race, fav.horse)} (${fav.pct}% of pool)` : ""}`,
              keyboard([[[sym === "XRD" ? "🏇 Bet on this race" : `🪙 Bet ${sym} on this race`, raceLink(race.raceId)]]])
            );
          }
        }
        stakeSnapshots.set(String(race.onChainRaceId), { ...cur });
      }

      // ⏰ last call (once per real race, listing every pool)
      for (const mins of (isMain ? TELEGRAM.countdownMinutes : [])) {
        const key = `${race.raceId}:${mins}`;
        const secsLeft = close - now;
        if (countdownSent.has(key) || secsLeft > mins * 60 || secsLeft <= (mins - 1) * 60) continue;
        const pools = await deps.poolSummary(race);
        const anyBets = pools.some(p => p.total > 0);
        // Greyhounds and derbies run all day: only remind people about ones with bets.
        if ((!TELEGRAM.countdownAll || race.game) && !anyBets) continue;
        countdownSent.add(key);
        const smartIds = poolsOnChainIds(race);
        const smartAll = {};
        for (const id of smartIds) for (const [h, n] of Object.entries(deps.getSmartMoney(id))) smartAll[h] = Math.max(smartAll[h] || 0, n);
        const smart = Object.entries(smartAll).sort((a, b) => b[1] - a[1])[0];
        await announce(
          `⏰ <b>LAST CALL · ${mins} MIN LEFT</b>\n${gameIcon(race)} <b>${esc(race.time)} ${esc(meeting.course)}</b>\n<i>${esc(race.title || "")}</i>\n━━━━━━━━━━━━━━\n` +
          poolLines(pools, race) +
          (anyBets ? "" : `\nNo bets yet — be the first to set the odds! 🚀`) +
          (smart ? `\n🧠 Smart money: ${runnerLabel(race, smart[0])} (${smart[1]} top player${smart[1] > 1 ? "s" : ""})` : ""),
          keyboard([[["⚡ Bet now", raceLink(race.raceId)]]])
        );
      }
    }
    if (countdownSent.size > 2000) countdownSent.clear();
  } catch (err) {
    console.warn("[bot] watch tick failed:", err.message);
  } finally {
    watching = false;
  }
}

// 💰 called by the leaderboard scanner for each new payout
// `profit` = payout minus stake (refunds are never passed here).
export function onPayout(account, payout, profit) {
  if (!(profit >= TELEGRAM.bigWinAlert)) return;
  announce(
    `💰 <b>BIG WIN!</b>\n${acctLink(account)} just won <b>+${fmt(profit)} XRD</b> profit 🏆\n(collected ${fmt(payout)} XRD)\nWho's next?`,
    keyboard([...gamesKeyboard().inline_keyboard.map(r => r.map(b => [b.text, b.url])), [["🏆 Leaderboard", siteLink("#leaders")]]])
  );
}

// 📊 daily recap
export function dailyRecap() {
  if (!deps) return;
  const d = deps.getDailyStats();
  if (!(d.volume > 0)) return;
  const winners = d.topWinners.map((r, i) => `${["🥇", "🥈", "🥉"][i]} ${acctLink(r.account)} +${fmt(r.net)} XRD`).join("\n") || "—";
  const bettors = d.topBettors.map((r, i) => `${i + 1}. ${acctLink(r.account)} ${fmt(r.wagered)} XRD (${r.bets} bets)`).join("\n");
  return announce(
    `📊 <b>DAILY RECAP · ${d.date}</b>\n━━━━━━━━━━━━━━\n💰 Volume: <b>${fmt(d.volume)} XRD</b>\n👥 Players: <b>${d.players}</b>\n\n` +
    `<b>🏆 Top winners</b>\n${winners}\n\n<b>🔥 Top bettors</b>\n${bettors}\n━━━━━━━━━━━━━━\nSee you tomorrow 👋`,
    keyboard([[["🏆 Full leaderboard", siteLink("#leaders")]]])
  );
}


// ---------------------------------------------------------------
// 🏁 ARENA Season — task rewards (see season.js)
// ---------------------------------------------------------------
let seasonCache = null;       // { season, standings, at }
let seasonBusy = false;
const CORE_TASKS = ["link", "first", "explorer", "streak", "winner"];
const taskLabel = (t, season) => t.name.replace("{TOKEN}", season.tokenSymbol);
const fmtInt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });

const buyName = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "here"; } };
// soft "where to get it" line — informative, never pushy
const buyLine = (season) => season.buyUrl
  ? `🪙 Don't have ${esc(season.tokenSymbol)} yet? If you're interested, it's available on <a href="${esc(season.buyUrl)}">${esc(buyName(season.buyUrl))}</a>.`
  : "";
const buyButton = (season) => season.buyUrl ? [`🪙 ${season.tokenSymbol} on ${buyName(season.buyUrl)}`, season.buyUrl] : null;
const tasksLink = () => botUsername ? `https://t.me/${botUsername}?start=tasks` : siteLink();
function seasonKeyboard(season, withTasks = true) {
  const row1 = [[`⭐ Bet with ${season.tokenSymbol}`, siteLink()]];
  if (withTasks) row1.push(["📋 My tasks", tasksLink()]);
  const rows = [row1];
  const b = buyButton(season);
  if (b) rows.push([b]);
  return keyboard(rows);
}

function howToJoin(season) {
  return `<b>How to join</b>
` +
    `1️⃣ Open a private chat with me and send <code>/link account_rdx1...</code> (your wallet address)
` +
    `   — or tap “Get alerts” on My Account at radixarena.lol
` +
    `2️⃣ Bet <b>${fmtInt(season.minToken)}+ ${esc(season.tokenSymbol)}</b> in the ${esc(season.tokenSymbol)} pool of any race
` +
    `3️⃣ That's it — bets from your linked wallet are picked up automatically. Check /tasks anytime`;
}

function seasonRules(season) {
  const lines = TASKS.map(t => `${t.icon} ${esc(taskLabel(t, season))} — <b>${t.points}${t.each ? " each" : ""}</b> pts${t.cap ? ` (max ${t.cap})` : ""}`);
  return `${lines.join("\n")}\n━━━━━━━━━━━━━━\n` +
    `🎟 Counts: <b>${esc(season.tokenSymbol)} pool</b> bets of <b>${fmtInt(season.minToken)}+ ${esc(season.tokenSymbol)}</b>` +
    `${season.minXrd ? ` (or ${fmtInt(season.minXrd)}+ XRD)` : ""} on races that settle normally (refunds don't count).\n` +
    `💰 Prize: <b>${fmtInt(season.budget)} ${esc(season.tokenSymbol)}</b>, split by points.\n📅 ${season.start} → ${season.end} (UK)`;
}

async function seasonData(fresh = false) {
  const season = await getSeason();
  if (!season) return null;
  const state = seasonState(season);
  if (state === "ended") {
    const final = await getFinal(season);
    if (final) return { season, state, standings: final };
  }
  if (!fresh && seasonCache && seasonCache.season.id === season.id && Date.now() - seasonCache.at < 120000) {
    return { season, state, standings: seasonCache.standings };
  }
  const standings = await computeStandings(season);
  seasonCache = { season, standings, at: Date.now() };
  return { season, state, standings };
}

// every 2 minutes: start / progress DMs / end of season
export async function seasonTick() {
  if (seasonBusy) return;
  seasonBusy = true;
  try {
    const season = await getSeason();
    if (!season) return;
    const state = seasonState(season);
    const tok = esc(season.tokenSymbol);

    if (state === "live" && !season.announcedStart) {
      season.announcedStart = true;
      await saveSeason(season);
      await announce(`🏁 <b>${esc(season.name.toUpperCase())} IS LIVE</b>\nBet with ${tok}, complete tasks, earn points.\n━━━━━━━━━━━━━━\n${seasonRules(season)}\n━━━━━━━━━━━━━━\n${howToJoin(season)}${buyLine(season) ? `\n━━━━━━━━━━━━━━\n${buyLine(season)}` : ""}`,
        seasonKeyboard(season));
    }

    if (state === "live") {
      const { standings } = await seasonData(true);
      const PKEY = `race-scraper:${NETWORK_NAME}:${COMPONENT}:season-progress:${season.id}`;
      const prevRaw = await loadJson(PKEY);
      const firstRun = !prevRaw; // first tick of this season: record, don't DM
      const prev = prevRaw || {};
      const next = {};
      let changed = false;
      const seenKey = (acc) => `pending:${acc}`;
      for (const r of standings.rows) {
        // 🎟 new bet from a linked wallet → instant DM (points once it settles)
        const seenBefore = new Set(prev[seenKey(r.account)] || []);
        const pendingIds = (r.pending || []).map(b => b.id);
        next[seenKey(r.account)] = [...new Set([...seenBefore, ...pendingIds])].slice(-200);
        const newBets = (r.pending || []).filter(b => !seenBefore.has(b.id));
        if (newBets.length && !firstRun) {
          changed = true;
          const lines = newBets.map(b => `🎟 ${deps.runnerLabelFor(b.raceId, b.horseId)} · ${fmtInt(b.stake)} ${b.isToken ? tok : "XRD"}`).join("\n");
          await dm(r.account, `⏳ <b>Bet picked up for ${esc(season.name)}</b>\n${lines}\nIt counts toward your tasks as soon as the race settles.`, null);
        }
        if (newBets.length && firstRun) changed = true;

        const done = Object.entries(r.tasks).filter(([, t]) => t.done).map(([id, t]) => `${id}:${t.count ?? 1}`);
        next[r.account] = done;
        const before = new Set(prev[r.account] || []);
        const fresh = done.filter(d => !before.has(d));
        if (!fresh.length) continue;
        changed = true;
        if (firstRun) continue;
        const names = fresh.map(d => {
          const t = TASKS.find(x => x.id === d.split(":")[0]);
          return t ? `${t.icon} ${esc(taskLabel(t, season))}` : d;
        });
        await dm(r.account, `✅ <b>Task complete!</b>\n${names.join("\n")}\n━━━━━━━━━━━━━━\n⭐ <b>${r.points} pts</b> · rank #${r.rank} · est. ${fmtInt(r.reward)} ${tok}`,
          keyboard([[["📋 My tasks", tasksLink()]]]));
        const coreDone = CORE_TASKS.every(id => r.tasks[id]?.done);
        const coreBefore = CORE_TASKS.every(id => [...before].some(d => d.startsWith(id + ":")));
        if (coreDone && !coreBefore) {
          await announce(`🎯 ${acctLink(r.account)} completed every ${esc(season.name)} task! <b>${r.points} pts</b> 🔥\nWho's next?`,
            seasonKeyboard(season));
        }
      }
      if (changed || firstRun) await saveJson(PKEY, next);
    }

    if (state === "ended" && !season.ended) {
      const final = await freezeFinal(season);
      season.ended = true;
      await saveSeason(season);
      const top = final.rows.filter(r => r.points > 0).slice(0, 10).map((r, i) =>
        `${["🥇", "🥈", "🥉"][i] || `${i + 1}.`} ${acctLink(r.account)} — ${r.points} pts · ${fmtInt(r.reward)} ${tok}`).join("\n") || "—";
      await announce(`🏁 <b>${esc(season.name.toUpperCase())} IS OVER</b>\n👥 ${final.rows.filter(r => r.points > 0).length} players · ${fmtInt(final.totalPoints)} points\n━━━━━━━━━━━━━━\n${top}\n━━━━━━━━━━━━━━\nRewards (${fmtInt(season.budget)} ${tok}) will be sent to every player with points. Thanks for playing! 🏇`,
        keyboard([[["🏆 Leaderboard", siteLink("#leaders")]]]));
      alertAdmin(`${esc(season.name)} ended — ${final.rows.length} players. Run in Termux:\n<code>npm run admin -- season payout account_rdx1...TREASURY</code>`);
    }
  } catch (err) {
    console.warn("[season] tick failed:", err.message);
  } finally {
    seasonBusy = false;
  }
}

// daily standings while a season is live
export async function seasonDailyPost() {
  try {
    const d = await seasonData();
    if (!d || d.state !== "live") return;
    const top = d.standings.rows.filter(r => r.points > 0).slice(0, 5).map((r, i) =>
      `${["🥇", "🥈", "🥉"][i] || `${i + 1}.`} ${acctLink(r.account)} — ${r.points} pts`).join("\n") || "No points yet — be the first!";
    await announce(`⭐ <b>${esc(d.season.name.toUpperCase())} · STANDINGS</b>\n👥 ${d.standings.rows.filter(r => r.points > 0).length} players · ends ${d.season.end}\n━━━━━━━━━━━━━━\n${top}\n━━━━━━━━━━━━━━\n💰 ${fmtInt(d.season.budget)} ${esc(d.season.tokenSymbol)} split by points · /tasks to join`,
      seasonKeyboard(d.season));
  } catch (err) {
    console.warn("[season] daily post failed:", err.message);
  }
}

async function cmdTasks(chatId, isPrivate) {
  const d = await seasonData();
  if (!d) return { text: "No season running right now. Stay tuned! 👀", markup: null };
  const { season, state, standings } = d;
  const head = `⭐ <b>${esc(season.name.toUpperCase())}</b>${state === "upcoming" ? " · starts " + season.start : state === "ended" ? " · ended" : ""}`;
  if (!isPrivate) {
    return {
      text: `${head}\n━━━━━━━━━━━━━━\n${seasonRules(season)}\n━━━━━━━━━━━━━━\n${howToJoin(season)}${buyLine(season) ? `\n\n${buyLine(season)}` : ""}`,
      markup: seasonKeyboard(season)
    };
  }
  const accounts = accountsOf(chatId);
  if (!accounts.length) {
    return { text: `${head}\n━━━━━━━━━━━━━━\n${seasonRules(season)}\n━━━━━━━━━━━━━━\n👉 Link your wallet to join:\n<code>/link account_rdx1...</code>${buyLine(season) ? `\n\n${buyLine(season)}` : ""}`, markup: seasonKeyboard(season, false) };
  }
  const blocks = accounts.map(acc => {
    const r = standings.rows.find(x => x.account === acc);
    const lines = TASKS.map(t => {
      const st = r?.tasks[t.id] || { done: t.id === "link" };
      const prog = t.target ? ` (${Math.min(st.count || 0, t.target)}/${t.target})` : t.each ? ` (${st.count || 0}/${t.cap})` : "";
      return `${st.done ? "✅" : "⬜"} ${esc(taskLabel(t, season))}${prog}`;
    }).join("\n");
    const pend = r?.pending?.length ? `\n⏳ ${r.pending.length} bet(s) waiting for the race to settle` : "";
    const sum = (r && r.bets) ? `⭐ <b>${r.points} pts</b> · rank #${r.rank}/${standings.rows.filter(x => x.points > 0).length} · est. <b>${fmtInt(r.reward)} ${esc(season.tokenSymbol)}</b>${pend}`
                  : `No settled bets yet — bet ${fmtInt(season.minToken)}+ ${esc(season.tokenSymbol)} to start earning.${pend}`;
    return `👛 ${acctLink(acc)}\n${lines}\n${sum}`;
  }).join("\n\n");
  return { text: `${head}\n━━━━━━━━━━━━━━\n${blocks}\n━━━━━━━━━━━━━━\nBets from your linked wallet are picked up automatically and count once the race settles.`, markup: seasonKeyboard(season, false) };
}

async function cmdPoints() {
  const d = await seasonData();
  if (!d) return { text: "No season running right now. Stay tuned! 👀", markup: null };
  const top = d.standings.rows.filter(r => r.points > 0).slice(0, 10).map((r, i) =>
    `${["🥇", "🥈", "🥉"][i] || `${i + 1}.`} ${acctLink(r.account)} — ${r.points} pts · ~${fmtInt(r.reward)} ${esc(d.season.tokenSymbol)}`).join("\n") || "No points yet — be the first!";
  return {
    text: `⭐ <b>${esc(d.season.name.toUpperCase())} · POINTS</b>\n👥 ${d.standings.rows.filter(r => r.points > 0).length} players · ${d.season.start} → ${d.season.end}\n━━━━━━━━━━━━━━\n${top}\n━━━━━━━━━━━━━━\n💰 ${fmtInt(d.season.budget)} ${esc(d.season.tokenSymbol)} split by points`,
    markup: seasonKeyboard(d.season)
  };
}

// ---------------------------------------------------------------
// Commands (webhook)
// ---------------------------------------------------------------
async function reply(chatId, html, markup) {
  try {
    const body = { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true };
    if (markup) body.reply_markup = markup;
    await fetch(`https://api.telegram.org/bot${TELEGRAM.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch (err) {
    console.warn("[bot] reply failed:", err.message);
  }
}

// Returns { text, markup } for the next `limit` races.
async function nextRaces(limit) {
  const now = nowSec();
  const upcoming = todaysRaces()
    .map(x => ({ ...x, close: deps.closeTimeOf(x.race) }))
    .filter(x => x.close > now)
    .sort((a, b) => a.close - b.close)
    .slice(0, limit);
  if (!upcoming.length) return { text: "No more races today — new card at 6am UK 🌅", markup: null, count: 0 };
  const summaries = await Promise.all(upcoming.map(({ race }) => deps.poolSummary(race)));
  const lines = upcoming.map(({ meeting, race, close }, i) => {
    const mins = Math.max(0, Math.round((close - now) / 60));
    const when = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
    const pools = summaries[i];
    const poolText = pools.map(p => `${fmt(p.total)} ${esc(p.symbol)}`).join(" · ");
    return `🏇 <b>${esc(race.time)} ${esc(meeting.course)}</b>\n     ⏱ closes in ${when} · 💰 ${poolText}`;
  });
  const buttons = upcoming.slice(0, 6).map(({ meeting, race }) => [[`${race.time} ${meeting.course}`.slice(0, 40), raceLink(race.raceId)]]);
  return { text: lines.join("\n"), markup: keyboard(buttons), count: upcoming.length };
}

async function cmdNext(limit) {
  const r = await nextRaces(limit);
  return { text: r.count ? `🔔 <b>COMING UP</b>\n━━━━━━━━━━━━━━\n${r.text}` : r.text, markup: r.markup };
}

async function cmdDerby() {
  const now = nowSec();
  const next = (deps.getDerby?.() || []).flatMap(m => m.races)
    .map(race => ({ race, close: deps.closeTimeOf(race) })).filter(x => x.close > now + 120).slice(0, 3);
  if (!next.length) return { text: "No derby scheduled right now.", markup: null };
  const pools = await Promise.all(next.map(x => deps.poolSummary(x.race)));
  const lines = next.map(({ race, close }, i) => {
    const mins = Math.round((close - now) / 60);
    const when = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
    return `🪙 <b>${esc(race.time)} UK</b> · closes in ${when}\n     💰 ${pools[i].map(p => `${fmt(p.total)} ${esc(p.symbol)}`).join(" · ")}`;
  });
  return {
    text: `🪙 <b>CRYPTO DERBY</b>\n9 coins, 60 minutes, the 3 best % moves win.\n━━━━━━━━━━━━━━\n${lines.join("\n")}`,
    markup: keyboard([[["🪙 Pick your coin", siteLink("#derby")]]])
  };
}

async function cmdDogs() {
  const now = nowSec();
  const next = (deps.getDogs?.() || []).flatMap(m => m.races.map(race => ({ course: m.course, race, close: deps.closeTimeOf(race) })))
    .filter(x => x.close > now + 180).sort((a, b) => a.close - b.close).slice(0, 5);
  if (!next.length) return { text: "No more greyhound races today. New card tomorrow 🌅", markup: null };
  const pools = await Promise.all(next.map(x => deps.poolSummary(x.race)));
  const lines = next.map(({ course, race, close }, i) =>
    `🐕 <b>${esc(race.time)} ${esc(course)}</b>\n     ⏱ closes in ${Math.round((close - now) / 60)}m · 💰 ${pools[i].map(p => `${fmt(p.total)} ${esc(p.symbol)}`).join(" · ")}`);
  return {
    text: `🐕 <b>NEXT GREYHOUND RACES</b>\n━━━━━━━━━━━━━━\n${lines.join("\n")}`,
    markup: keyboard(next.map(({ course, race }) => [[`${race.time} ${course}`, raceLink(race.raceId)]]))
  };
}

// 🔔 hourly "coming up" reminder (only while races are coming)
export async function hourlyDigest() {
  if (!deps || !TELEGRAM.token || !TELEGRAM.chatId) return;
  const now = nowSec();
  const soon = todaysRaces().some(x => {
    const c = deps.closeTimeOf(x.race);
    return c > now && c - now < 90 * 60;
  });
  if (!soon) return;
  const r = await nextRaces(3);
  if (r.count) await announce(`🔔 <b>COMING UP NEXT</b>\n━━━━━━━━━━━━━━\n${r.text}`, r.markup);
}

// 🏆 leaderboard post (midday)
export async function leaderboardPost() {
  if (!deps || !TELEGRAM.token || !TELEGRAM.chatId) return;
  const lb = deps.getLeaderboard(5);
  if (!lb.topVolume.length) return;
  await announce(cmdTop().text, keyboard([[["🏆 Full leaderboard", siteLink("#leaders")], ["🏇 Bet now", siteLink()]]]));
}

const MEDALS = ["🥇", "🥈", "🥉", "4.", "5."];

function weeklyText(final) {
  const w = deps.getWeeklyStats(5);
  const win = w.topWinners.map((r, i) => `${MEDALS[i]} ${acctLink(r.account)} · <b>+${fmt(r.net)} XRD</b>`).join("\n") || "No winners yet";
  const vol = w.topVolume.map((r, i) => `${MEDALS[i]} ${acctLink(r.account)} · <b>${fmt(r.wagered)} XRD</b>`).join("\n") || "No bets yet";
  return `🗓 <b>${final ? "WEEKLY CHAMPIONS" : "THIS WEEK"} · ${w.weekStart} → ${w.weekEnd}</b>\n━━━━━━━━━━━━━━\n` +
    `💰 Volume: <b>${fmt(w.volume)} XRD</b> · 👥 ${w.players} players\n\n<b>Top winners</b>\n${win}\n\n<b>Top volume</b>\n${vol}` +
    (WEEKLY_PRIZE_TEXT ? `\n━━━━━━━━━━━━━━\n🎁 ${esc(WEEKLY_PRIZE_TEXT)}` : "");
}

// 🗓 Sunday evening weekly champions post
export async function weeklyPost() {
  if (!deps || !TELEGRAM.token || !TELEGRAM.chatId) return;
  if (!(deps.getWeeklyStats(1).volume > 0)) return;
  await announce(weeklyText(true), keyboard([[["🏆 Leaderboard", siteLink("#leaders")]]]));
}

function cmdTop() {
  const lb = deps.getLeaderboard(5);
  const w = lb.topWinners.map((r, i) => `${MEDALS[i]} ${acctLink(r.account)} · <b>+${fmt(r.net)} XRD</b>`).join("\n") || "No winners yet";
  const v = lb.topVolume.map((r, i) => `${MEDALS[i]} ${acctLink(r.account)} · <b>${fmt(r.wagered)} XRD</b>`).join("\n") || "No bets yet";
  return {
    text: `🏆 <b>LEADERBOARD</b>\n━━━━━━━━━━━━━━\n<b>Top winners</b>\n${w}\n\n<b>Top volume</b>\n${v}`,
    markup: keyboard([[["🏆 Full leaderboard", siteLink("#leaders")]]])
  };
}

function cmdToday() {
  const d = deps.getDailyStats();
  return {
    text: `📊 <b>TODAY · ${d.date}</b>\n━━━━━━━━━━━━━━\n💰 Volume: <b>${fmt(d.volume)} XRD</b>\n👥 Players: <b>${d.players}</b>`,
    markup: keyboard([[["🏇 Bet now", siteLink()]]])
  };
}

const HELP = `🏇 <b>RADIX ARENA</b>${IS_MAINNET ? "" : " <i>(testnet)</i>"}
On-chain racing pools on Radix. Back a runner, the top 3 share the pool.
━━━━━━━━━━━━━━
<b>Games</b>
/next — next 3 horse races & pools
/races — all remaining horse races today
/dogs — next greyhound races
/derby — next Crypto Derbies

<b>Stats and rewards</b>
/top — all-time leaderboard
/week — this week's leaderboard
/today — today's volume
/tasks — season tasks & your progress
/points — season points ranking
━━━━━━━━━━━━━━
<b>Personal alerts</b> (in a private chat with me):
/link &lt;your account address&gt; — get DMs when your races start, results and payouts
/mybets — your open tickets
/unlink — stop alerts`;

const isAccount = (a) => /^account_(rdx|tdx_2_)1[02-9ac-hj-np-z]{20,90}$/.test(a || "");

async function cmdMyBets(chatId) {
  const accounts = accountsOf(chatId);
  if (!accounts.length) return { text: "No wallet linked yet. Send <code>/link &lt;your account address&gt;</code>.", markup: null };
  const lines = [];
  for (const acc of accounts) {
    const open = deps.openTicketsOf(acc);
    for (const t of open.slice(0, 15)) {
      const label = deps.raceLabel(t.raceId);
      lines.push(`🎟 ${esc(label)} — ${deps.runnerLabelFor(t.raceId, t.horseId)} · ${fmt(t.stake)} ${await symbolOf(t.paymentResource)}`);
    }
  }
  return {
    text: lines.length ? `🎟 <b>YOUR OPEN TICKETS</b>\n━━━━━━━━━━━━━━\n${lines.join("\n")}` : "No open tickets right now.",
    markup: keyboard([[["📋 Open My Bets", siteLink()]]])
  };
}

export async function handleUpdate(update) {
  const msg = update?.message;
  const text = msg?.text?.trim();
  if (!deps || !text || !text.startsWith("/")) return;
  const parts = text.split(/\s+/);
  const cmd = parts[0].split("@")[0].toLowerCase();
  const isPrivate = msg.chat.type === "private";
  const chatId = msg.chat.id;
  let out;

  // Personal alert commands only work in a private chat.
  if (["/link", "/unlink", "/mybets"].includes(cmd) || (cmd === "/start" && parts[1]?.startsWith("link_"))) {
    if (!isPrivate) {
      return reply(chatId, "For personal alerts, open a private chat with me 👇",
        botUsername ? keyboard([[["💬 Open private chat", `https://t.me/${botUsername}`]]]) : null);
    }
    if (cmd === "/start") {
      const entry = linkCodes.get(parts[1].slice(5));
      if (!entry || entry.expires < Date.now()) return reply(chatId, "That link has expired — tap “Get DM alerts” on the website again.");
      linkCodes.delete(parts[1].slice(5));
      linkAccount(chatId, entry.account);
      return reply(chatId, `✅ Linked <code>${esc(entry.account)}</code>\nYou'll get a DM when your races start, results are in, and payouts are ready.\n/unlink to stop.`);
    }
    if (cmd === "/link") {
      if (!isAccount(parts[1])) return reply(chatId, "Send it like this:\n<code>/link account_rdx1...</code>");
      linkAccount(chatId, parts[1]);
      return reply(chatId, `✅ Linked <code>${esc(parts[1])}</code>\nYou'll get a DM when your races start, results are in, and payouts are ready.\n/unlink to stop.`);
    }
    if (cmd === "/unlink") { unlinkChat(chatId); return reply(chatId, "🔕 Done — no more personal alerts."); }
    if (cmd === "/mybets") { out = await cmdMyBets(chatId); return reply(chatId, out.text, out.markup); }
  }

  if (cmd === "/tasks" || (cmd === "/start" && parts[1] === "tasks")) out = await cmdTasks(chatId, isPrivate);
  else if (cmd === "/points") out = await cmdPoints();
  else if (cmd === "/next") out = await cmdNext(3);
  else if (cmd === "/races") out = await cmdNext(30);
  else if (cmd === "/derby") out = await cmdDerby();
  else if (cmd === "/dogs" || cmd === "/greyhounds") out = await cmdDogs();
  else if (cmd === "/top" || cmd === "/leaderboard") out = cmdTop();
  else if (cmd === "/today") out = cmdToday();
  else if (cmd === "/week") out = { text: weeklyText(false), markup: keyboard([[["🏆 Leaderboard", siteLink("#leaders")]]]) };
  else if (cmd === "/start" || cmd === "/help") out = { text: HELP, markup: gamesKeyboard(true) };
  else return;
  await reply(chatId, out.text, out.markup);
}

// Registers https://<railway-domain>/telegram/<secret> with Telegram.
export async function registerWebhook() {
  if (TELEGRAM.token) {
    try {
      const me = await (await fetch(`https://api.telegram.org/bot${TELEGRAM.token}/getMe`)).json();
      botUsername = me?.result?.username || null;
    } catch {}
  }
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.PUBLIC_DOMAIN;
  if (!TELEGRAM.token || !TELEGRAM.webhookSecret || !domain) {
    if (TELEGRAM.token) console.log("[bot] commands disabled (need TELEGRAM_WEBHOOK_SECRET and a public domain)");
    return;
  }
  try {
    const url = `https://${domain}/telegram/${TELEGRAM.webhookSecret}`;
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM.token}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, allowed_updates: ["message"] })
    });
    const data = await res.json();
    console.log("[bot] webhook", data.ok ? "registered" : `failed: ${data.description}`);
    await fetch(`https://api.telegram.org/bot${TELEGRAM.token}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands: [
        { command: "next", description: "Next 3 horse races & pools" },
        { command: "races", description: "All remaining horse races today" },
        { command: "dogs", description: "Next greyhound races" },
        { command: "derby", description: "Next Crypto Derbies" },
        { command: "top", description: "Leaderboard" },
        { command: "today", description: "Today's volume" },
        { command: "week", description: "This week's leaderboard" },
        { command: "tasks", description: "Season tasks & your progress" },
        { command: "points", description: "Season points ranking" },
        { command: "link", description: "Personal alerts for your wallet (private chat)" },
        { command: "mybets", description: "Your open tickets (private chat)" },
        { command: "help", description: "How to use the bot" }
      ] })
    });
  } catch (err) {
    console.warn("[bot] webhook registration failed:", err.message);
  }
}
