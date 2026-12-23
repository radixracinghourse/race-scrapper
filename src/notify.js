// notify.js — optional Telegram announcements. Silently does nothing
// when TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set, and never
// throws (a Telegram outage must never break settlement).
import { TELEGRAM, SITE_URL, IS_MAINNET } from "./config.js";
import { runnerLabel } from "./greyhounds.js";

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Deep links into the site.
export const siteLink = (path = "") => `${SITE_URL}/${path}`;
export const raceLink = (raceId) => siteLink(`?race=${encodeURIComponent(raceId)}`);

// Inline keyboard: rows of [label, url] pairs.
export function keyboard(rows) {
  return { inline_keyboard: rows.map(r => r.map(([text, url]) => ({ text, url }))) };
}
export const defaultButtons = () => keyboard([[["🏇 Bet now", siteLink()], ["🏆 Leaderboard", siteLink("#leaders")]]]);

export async function send(chatId, html, replyMarkup) {
  if (!TELEGRAM.token || !chatId) return;
  try {
    const body = { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true };
    if (replyMarkup) body.reply_markup = replyMarkup;
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok) console.warn("[telegram] send failed:", res.status, (await res.text()).slice(0, 200));
  } catch (err) {
    console.warn("[telegram] send error:", err.message);
  }
}

const tag = IS_MAINNET ? "" : " <i>(testnet)</i>";
const fmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });

export function announce(html, replyMarkup = defaultButtons()) { return send(TELEGRAM.chatId, html + tag, replyMarkup); }
// Operator-only alerts (e.g. low server balance). Never posted to the
// community group: without TELEGRAM_ADMIN_CHAT_ID they only go to logs.
export function alertAdmin(html) { return send(TELEGRAM.adminChatId, "🛠 " + html + tag, null); }

export function notifyCard(meetings) {
  const races = meetings.flatMap(m => m.races.map(r => ({ course: m.course, time: r.time })))
    .sort((a, b) => a.time.localeCompare(b.time));
  if (!races.length) return;
  const list = meetings.map(m => `▸ <b>${esc(m.course)}</b> · ${m.races.length} races`).join("\n");
  return announce(
    `☀️ <b>TODAY'S CARD IS LIVE</b>\n━━━━━━━━━━━━━━\n${list}\n━━━━━━━━━━━━━━\n` +
    `🕐 First off: <b>${esc(races[0].time)} ${esc(races[0].course)}</b> (UK)\n` +
    `Every race is open for betting now. Good luck! 🍀`
  );
}

export function notifyRaceOpened(course, race) {
  return announce(`🟢 Betting opened on-chain: <b>${esc(course)} ${esc(race.time)}</b> — ${esc(race.title || "")}\n${SITE_URL}`);
}

// "💰 Pools" block listing every pool of a race: • 100 XRD / • 50 WOWO
export function poolsBlock(pools) {
  if (!pools?.length) return "";
  if (pools.length === 1) return `💰 Pool: <b>${fmt(pools[0].total)} ${esc(pools[0].symbol)}</b>`;
  return `💰 Pools:\n${pools.map(p => `• <b>${fmt(p.total)} ${esc(p.symbol)}</b>${p.official ? " ⭐" : ""}`).join("\n")}`;
}

export function notifyResult(course, race, result, pools) {
  const who = (n) => esc(runnerLabel(race, n));
  return announce(
    `🏁 <b>RESULT · ${esc(race.time)} ${esc(course)}</b>\n━━━━━━━━━━━━━━\n` +
    `🥇 ${who(result.first)}\n🥈 ${who(result.second)}\n🥉 ${who(result.third)}\n━━━━━━━━━━━━━━\n` +
    (result.nonRunners?.length ? `↩️ Non-runners refunded: ${result.nonRunners.map(who).join(", ")}\n` : "") +
    `${poolsBlock(pools)}\n⏳ Payouts unlock in 10 minutes`,
    keyboard([[["📋 My Bets", siteLink()]]])
  );
}

export function notifyFinalized(course, race) {
  return announce(
    `✅ <b>${esc(race.time)} ${esc(course)} is settled</b>\nPayouts and refunds are ready — open My Bets to collect.`,
    keyboard([[["💸 Open My Bets", siteLink()]]])
  );
}

export function notifyDogsLaunch() {
  return announce(
    `🐕 <b>NEW: GREYHOUND RACING</b>\n━━━━━━━━━━━━━━\n` +
    `Real UK greyhound races, all day long.\n\n` +
    `▸ Pick a trap, the top 3 share the pool\n` +
    `▸ Same rules as the horses: one shared pool, split 3:2:1 after a 5% fee\n` +
    `▸ Bets are on the trap: if a reserve runs from it, your bet stands\n` +
    `▸ Empty trap or cancelled race = full refund\n` +
    `▸ Official results from GBGB\n━━━━━━━━━━━━━━\n` +
    `Next races: /dogs`,
    keyboard([[["🐕 Pick your trap", siteLink("#greyhounds")]]])
  );
}

export function notifyCancelled(course, race, reason) {
  return announce(
    `⚠️ <b>${esc(race.time)} ${esc(course)} was cancelled</b> (${esc(reason)})\nEvery bet is refundable in full — no fee.`,
    keyboard([[["↩️ Get my refund", siteLink()]]])
  );
}
