// notify.js — optional Telegram announcements. Silently does nothing
// when TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set, and never
// throws (a Telegram outage must never break settlement).
import { TELEGRAM, SITE_URL, IS_MAINNET } from "./config.js";

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function send(chatId, html) {
  if (!TELEGRAM.token || !chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true })
    });
    if (!res.ok) console.warn("[telegram] send failed:", res.status, (await res.text()).slice(0, 200));
  } catch (err) {
    console.warn("[telegram] send error:", err.message);
  }
}

const tag = IS_MAINNET ? "" : " <i>(testnet)</i>";
const fmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });

export function announce(html) { return send(TELEGRAM.chatId, html + tag); }
// Operator-only alerts (e.g. low server balance). Never posted to the
// community group: without TELEGRAM_ADMIN_CHAT_ID they only go to logs.
export function alertAdmin(html) { return send(TELEGRAM.adminChatId, "🛠 " + html + tag); }

export function notifyCard(meetings) {
  const races = meetings.flatMap(m => m.races.map(r => ({ course: m.course, time: r.time })))
    .sort((a, b) => a.time.localeCompare(b.time));
  if (!races.length) return;
  const list = meetings.map(m => `• ${esc(m.course)} (${m.races.length})`).join("\n");
  return announce(
    `🏇 <b>Today's card is live</b>\n${list}\n\nFirst off: <b>${esc(races[0].course)} ${esc(races[0].time)}</b> (UK)\nBet on any race 👉 ${SITE_URL}`
  );
}

export function notifyRaceOpened(course, race) {
  return announce(`🟢 Betting opened on-chain: <b>${esc(course)} ${esc(race.time)}</b> — ${esc(race.title || "")}\n${SITE_URL}`);
}

export function notifyResult(course, race, result, totalPool) {
  return announce(
    `🏁 <b>${esc(course)} ${esc(race.time)}</b>\n🥇 №${result.first}  🥈 №${result.second}  🥉 №${result.third}` +
    (result.nonRunners?.length ? `\nNon-runners refunded: №${result.nonRunners.join(", №")}` : "") +
    `\nPool: <b>${fmt(totalPool)} XRD</b> · payouts unlock in 10 min`
  );
}

export function notifyFinalized(course, race) {
  return announce(`✅ <b>${esc(course)} ${esc(race.time)}</b> settled — winners can claim in My Bets 👉 ${SITE_URL}`);
}

export function notifyCancelled(course, race, reason) {
  return announce(`⚠️ <b>${esc(course)} ${esc(race.time)}</b> was cancelled (${esc(reason)}).\nEvery bet can be refunded in full from My Bets.`);
}
