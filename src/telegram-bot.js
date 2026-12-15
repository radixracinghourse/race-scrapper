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
import { TELEGRAM, SITE_URL, IS_MAINNET, EXPLORER_URL } from "./config.js";
import { announce } from "./notify.js";

let deps = null; // { getMeetings, readRaces, closeTimeOf, getLeaderboard, getDailyStats }
const stakeSnapshots = new Map(); // onChainRaceId -> { horse: amount }
const countdownSent = new Set();  // `${raceId}:${minutes}`
let watching = false;

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
const short = (a) => (a.length > 24 ? `${a.slice(0, 12)}…${a.slice(-6)}` : a);
const acctLink = (a) => `<a href="${EXPLORER_URL}/account/${a}">${esc(short(a))}</a>`;
const nowSec = () => Math.floor(Date.now() / 1000);

export function initBot(d) { deps = d; }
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
    const all = todaysRaces().map(x => ({ ...x, close: deps.closeTimeOf(x.race) }))
      .filter(x => x.close > now - 120);
    const onchainIds = all.filter(x => x.race.onChainRaceId).map(x => x.race.onChainRaceId);
    const pools = onchainIds.length ? await deps.readRaces(onchainIds) : {};

    for (const { meeting, race, close } of all) {
      const pool = race.onChainRaceId ? pools[String(race.onChainRaceId)] : null;
      const total = pool ? parseFloat(pool.totalPool) : 0;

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
            if (delta > 0 && delta >= TELEGRAM.minBetAlert) lines.push(`+${fmt(delta)} XRD on №${h}`);
          }
          if (lines.length) {
            const fav = favourite(cur, total);
            await announce(
              `🎯 <b>New bets · ${esc(meeting.course)} ${esc(race.time)}</b>\n${lines.join("\n")}\n` +
              `Pool: <b>${fmt(total)} XRD</b>${fav ? ` · fav №${fav.horse} (${fav.pct}%)` : ""}\n👉 ${SITE_URL}`
            );
          }
        }
        stakeSnapshots.set(String(race.onChainRaceId), { ...cur });
      }

      // ⏰ last call
      for (const mins of TELEGRAM.countdownMinutes) {
        const key = `${race.raceId}:${mins}`;
        const secsLeft = close - now;
        if (countdownSent.has(key) || secsLeft > mins * 60 || secsLeft <= (mins - 1) * 60) continue;
        if (!TELEGRAM.countdownAll && !(total > 0)) continue;
        countdownSent.add(key);
        const fav = pool ? favourite(pool.horseStakes, total) : null;
        await announce(
          `⏰ <b>${mins} min left · ${esc(meeting.course)} ${esc(race.time)}</b>\n${esc(race.title || "")}\n` +
          (total > 0
            ? `Pool: <b>${fmt(total)} XRD</b> · ${fav.backed} horses backed · fav №${fav.horse} (${fav.pct}%)`
            : `No bets yet — be the first to set the odds!`) +
          `\n👉 ${SITE_URL}`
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
export function onPayout(account, amount) {
  if (amount < TELEGRAM.bigWinAlert) return;
  announce(`💰 <b>Big win!</b> ${acctLink(account)} just collected <b>${fmt(amount)} XRD</b> 🏆\n👉 ${SITE_URL}`);
}

// 📊 daily recap
export function dailyRecap() {
  if (!deps) return;
  const d = deps.getDailyStats();
  if (!(d.volume > 0)) return;
  const winners = d.topWinners.map((r, i) => `${["🥇", "🥈", "🥉"][i]} ${acctLink(r.account)} +${fmt(r.net)} XRD`).join("\n") || "—";
  const bettors = d.topBettors.map((r, i) => `${i + 1}. ${acctLink(r.account)} ${fmt(r.wagered)} XRD (${r.bets} bets)`).join("\n");
  return announce(
    `📊 <b>Daily recap · ${d.date}</b>\nVolume: <b>${fmt(d.volume)} XRD</b> · ${d.players} players\n\n` +
    `<b>Top winners</b>\n${winners}\n\n<b>Top bettors</b>\n${bettors}\n\nSee you tomorrow 🏇 ${SITE_URL}`
  );
}

// ---------------------------------------------------------------
// Commands (webhook)
// ---------------------------------------------------------------
async function reply(chatId, html) {
  try {
    await fetch(`https://api.telegram.org/bot${TELEGRAM.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true })
    });
  } catch (err) {
    console.warn("[bot] reply failed:", err.message);
  }
}

async function cmdNext(limit) {
  const now = nowSec();
  const upcoming = todaysRaces()
    .map(x => ({ ...x, close: deps.closeTimeOf(x.race) }))
    .filter(x => x.close > now)
    .sort((a, b) => a.close - b.close)
    .slice(0, limit);
  if (!upcoming.length) return "No more races today — new card at 6am UK 🌅";
  const ids = upcoming.filter(x => x.race.onChainRaceId).map(x => x.race.onChainRaceId);
  const pools = ids.length ? await deps.readRaces(ids) : {};
  const lines = upcoming.map(({ meeting, race, close }) => {
    const p = race.onChainRaceId ? pools[String(race.onChainRaceId)] : null;
    const total = p ? parseFloat(p.totalPool) : 0;
    const mins = Math.max(0, Math.round((close - now) / 60));
    return `🏇 <b>${esc(race.time)} ${esc(meeting.course)}</b> · closes in ${mins}m\n   ${total > 0 ? `Pool ${fmt(total)} XRD` : "No bets yet"}`;
  });
  return `${lines.join("\n")}\n\n👉 ${SITE_URL}`;
}

function cmdTop() {
  const lb = deps.getLeaderboard(5);
  const w = lb.topWinners.map((r, i) => `${i + 1}. ${acctLink(r.account)} +${fmt(r.net)} XRD`).join("\n") || "No winners yet";
  const v = lb.topVolume.map((r, i) => `${i + 1}. ${acctLink(r.account)} ${fmt(r.wagered)} XRD`).join("\n") || "No bets yet";
  return `🏆 <b>Top winners</b>\n${w}\n\n🔥 <b>Top volume</b>\n${v}\n\nFull board 👉 ${SITE_URL}`;
}

function cmdToday() {
  const d = deps.getDailyStats();
  return `📊 <b>Today (${d.date})</b>\nVolume: <b>${fmt(d.volume)} XRD</b> · ${d.players} players\n👉 ${SITE_URL}`;
}

const HELP = `🏇 <b>Radix Arena bot</b>${IS_MAINNET ? "" : " <i>(testnet)</i>"}
/next — next 3 races & their pools
/races — all remaining races today
/top — leaderboard
/today — today's volume
Bet 👉 ${SITE_URL}`;

export async function handleUpdate(update) {
  const msg = update?.message;
  const text = msg?.text?.trim();
  if (!deps || !text || !text.startsWith("/")) return;
  const cmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();
  let out;
  if (cmd === "/next") out = await cmdNext(3);
  else if (cmd === "/races") out = await cmdNext(30);
  else if (cmd === "/top" || cmd === "/leaderboard") out = cmdTop();
  else if (cmd === "/today") out = cmdToday();
  else if (cmd === "/start" || cmd === "/help") out = HELP;
  else return;
  await reply(msg.chat.id, out);
}

// Registers https://<railway-domain>/telegram/<secret> with Telegram.
export async function registerWebhook() {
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
        { command: "next", description: "Next 3 races & pools" },
        { command: "races", description: "All remaining races today" },
        { command: "top", description: "Leaderboard" },
        { command: "today", description: "Today's volume" },
        { command: "help", description: "How to use the bot" }
      ] })
    });
  } catch (err) {
    console.warn("[bot] webhook registration failed:", err.message);
  }
}
