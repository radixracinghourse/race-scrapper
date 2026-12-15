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
import { announce, keyboard, siteLink, raceLink } from "./notify.js";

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
              `🎯 <b>NEW BETS · ${esc(race.time)} ${esc(meeting.course)}</b>\n${lines.join("\n")}\n━━━━━━━━━━━━━━\n` +
              `💰 Pool: <b>${fmt(total)} XRD</b>${fav ? `\n⭐ Favourite: №${fav.horse} (${fav.pct}% of pool)` : ""}`,
              keyboard([[["🏇 Bet on this race", raceLink(race.raceId)]]])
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
          `⏰ <b>LAST CALL · ${mins} MIN LEFT</b>\n🏇 <b>${esc(race.time)} ${esc(meeting.course)}</b>\n<i>${esc(race.title || "")}</i>\n━━━━━━━━━━━━━━\n` +
          (total > 0
            ? `💰 Pool: <b>${fmt(total)} XRD</b> · ${fav.backed} horses backed\n⭐ Favourite: №${fav.horse} (${fav.pct}%)`
            : `No bets yet — be the first to set the odds! 🚀`),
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
export function onPayout(account, amount) {
  if (amount < TELEGRAM.bigWinAlert) return;
  announce(
    `💰 <b>BIG WIN!</b>\n${acctLink(account)} just collected <b>${fmt(amount)} XRD</b> 🏆\nWho's next?`,
    keyboard([[["🏇 Try your luck", siteLink()], ["🏆 Leaderboard", siteLink("#leaders")]]])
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
    `<b>🏆 Top winners</b>\n${winners}\n\n<b>🔥 Top bettors</b>\n${bettors}\n━━━━━━━━━━━━━━\nSee you tomorrow 🏇`,
    keyboard([[["🏆 Full leaderboard", siteLink("#leaders")]]])
  );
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
  const ids = upcoming.filter(x => x.race.onChainRaceId).map(x => x.race.onChainRaceId);
  const pools = ids.length ? await deps.readRaces(ids) : {};
  const lines = upcoming.map(({ meeting, race, close }) => {
    const p = race.onChainRaceId ? pools[String(race.onChainRaceId)] : null;
    const total = p ? parseFloat(p.totalPool) : 0;
    const mins = Math.max(0, Math.round((close - now) / 60));
    const when = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
    return `🏇 <b>${esc(race.time)} ${esc(meeting.course)}</b>\n     ⏱ closes in ${when} · ${total > 0 ? `💰 ${fmt(total)} XRD` : "no bets yet"}`;
  });
  const buttons = upcoming.slice(0, 6).map(({ meeting, race }) => [[`${race.time} ${meeting.course}`.slice(0, 40), raceLink(race.raceId)]]);
  return { text: lines.join("\n"), markup: keyboard(buttons), count: upcoming.length };
}

async function cmdNext(limit) {
  const r = await nextRaces(limit);
  return { text: r.count ? `🔔 <b>COMING UP</b>\n━━━━━━━━━━━━━━\n${r.text}` : r.text, markup: r.markup };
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
On-chain horse racing pools on Radix.
━━━━━━━━━━━━━━
/next — next 3 races & pools
/races — all remaining races today
/top — leaderboard
/today — today's volume`;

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
  else if (cmd === "/start" || cmd === "/help") out = { text: HELP, markup: keyboard([[["🏇 Open Radix Arena", siteLink()]]]) };
  else return;
  await reply(msg.chat.id, out.text, out.markup);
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
