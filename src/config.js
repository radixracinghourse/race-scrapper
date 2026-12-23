// config.js — single source of truth for network + addresses.
// Refuses to start if anything required is missing or belongs to the
// wrong network (a stokenet address on mainnet would silently break
// every transaction, so fail loudly at boot instead).

import "dotenv/config";
import { NetworkId } from "@radixdlt/radix-engine-toolkit";

const NETWORK = (process.env.RADIX_NETWORK || "stokenet").toLowerCase();
if (!["mainnet", "stokenet"].includes(NETWORK)) {
  throw new Error(`RADIX_NETWORK must be "mainnet" or "stokenet", got "${NETWORK}"`);
}

export const IS_MAINNET = NETWORK === "mainnet";
export const NETWORK_NAME = NETWORK;
export const NETWORK_ID = IS_MAINNET ? NetworkId.Mainnet : NetworkId.Stokenet;
export const GATEWAY_URL =
  process.env.RADIX_GATEWAY_URL ||
  (IS_MAINNET ? "https://mainnet.radixdlt.com" : "https://stokenet.radixdlt.com");

const XRD_BY_NETWORK = {
  mainnet: "resource_rdx1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxradxrd",
  stokenet: "resource_tdx_2_1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxtfd2jc"
};
const HRP = IS_MAINNET ? "rdx1" : "tdx_2_1";

function required(name) {
  const v = (process.env[name] || "").trim();
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

// Strict: the whole value must be ONE bech32m address — catches values
// corrupted by copy/paste (two addresses glued together, stray spaces,
// wrapped lines).
function address(name, prefix) {
  const v = required(name);
  const re = new RegExp(`^${prefix}_${HRP}[02-9ac-hj-np-z]{20,90}$`);
  if (!re.test(v)) {
    throw new Error(`${name}="${v}" is not a single valid ${NETWORK} ${prefix} address (expected ${prefix}_${HRP}...)`);
  }
  return v;
}

export const COMPONENT = address("RACE_MARKET_COMPONENT", "component");
export const ORACLE_ACCOUNT = address("ORACLE_ACCOUNT", "account");
export const OPERATOR_BADGE = address("OPERATOR_BADGE", "resource");
export const ORACLE_BADGE = address("ORACLE_BADGE", "resource");
if (!process.env.TOTE_RESOURCE) process.env.TOTE_RESOURCE = XRD_BY_NETWORK[NETWORK];
export const TOTE_RESOURCE = address("TOTE_RESOURCE", "resource");

// Accounts never shown on the leaderboard (owner, team wallets...).
export const LEADERBOARD_EXCLUDE = new Set(
  (process.env.LEADERBOARD_EXCLUDE || "").split(",").map(s => s.trim()).filter(Boolean)
);

export const EXPLORER_URL = IS_MAINNET ? "https://dashboard.radixdlt.com" : "https://stokenet-dashboard.radixdlt.com";

// Shown on the weekly leaderboard and in the weekly bot post, e.g.
// "Top 3 weekly winners share 50% of this week's platform fees".
export const WEEKLY_PRIZE_TEXT = (process.env.WEEKLY_PRIZE_TEXT || "").trim();

// Where people can get the official token (soft mention in bot posts).
// Set TOKEN_BUY_URL=none to leave it out.
export const TOKEN_BUY_URL = (() => {
  const v = (process.env.TOKEN_BUY_URL || "https://rlyfun.com/ARENA").trim();
  return /^https:\/\//.test(v) ? v : null;
})();

export const SITE_URL = (process.env.SITE_URL || "https://radixarena.lol").replace(/\/$/, "");

// Optional Telegram announcements.
export const TELEGRAM = {
  token: (process.env.TELEGRAM_BOT_TOKEN || "").trim(),
  chatId: (process.env.TELEGRAM_CHAT_ID || "").trim(),
  adminChatId: (process.env.TELEGRAM_ADMIN_CHAT_ID || "").trim(),
  // Secret path segment for the command webhook (/next, /top ...).
  webhookSecret: (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim(),
  // Minutes before betting closes to post "last call" alerts.
  countdownMinutes: (process.env.TELEGRAM_COUNTDOWN_MINUTES || "5")
    .split(",").map(Number).filter(n => n > 0 && n < 180),
  // true: last-call alerts for every race; false: only races with bets.
  countdownAll: process.env.TELEGRAM_COUNTDOWN_ALL !== "false",
  minBetAlert: Number(process.env.TELEGRAM_MIN_BET_ALERT || 0),
  bigWinAlert: Number(process.env.TELEGRAM_BIG_WIN_ALERT || 50)
};

const pk = required("ORACLE_PRIVATE_KEY");
if (!/^[0-9a-fA-F]{64}$/.test(pk)) throw new Error("ORACLE_PRIVATE_KEY must be 64 hex characters");
export const ORACLE_PRIVATE_KEY_HEX = pk;

// Optional override; normally discovered from the component state.
export const KV_STORE_ADDRESS_OVERRIDE = (process.env.KV_STORE_ADDRESS || "").trim() || null;

// Fee lock per transaction (unused part is not charged).
export const LOCK_FEE = process.env.LOCK_FEE || "10";

// Create every race on-chain at 6am (eager) or only when someone
// opens it (lazy, default — far cheaper on mainnet).
export const EAGER_CREATE = process.env.EAGER_CREATE === "true";

// Hours after the off-time with no confirmed result before the race is
// cancelled automatically (bettors can then claim a full refund).
export const AUTO_CANCEL_AFTER_HOURS = Number(process.env.AUTO_CANCEL_AFTER_HOURS || 4);

// Greyhound racing (second game). GREYHOUNDS_ENABLED=false hides it.
// The daily cap protects the server's XRD: opening a pool costs a fee.
export const GREYHOUNDS = {
  enabled: process.env.GREYHOUNDS_ENABLED !== "false",
  maxPoolsPerDay: Number(process.env.GREYHOUNDS_MAX_POOLS_PER_DAY || 80)
};

// Crypto Derby. DERBY_ENABLED=false hides it (let open races settle first).
export const DERBY = {
  enabled: process.env.DERBY_ENABLED !== "false",
  everyHours: Math.min(24, Math.max(2, Math.floor(Number(process.env.DERBY_EVERY_HOURS) || 3))),
  minutes: 60,
  upcoming: 3
};

export const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",").map(s => s.trim()).filter(Boolean);

export const UPSTASH_CONFIGURED = Boolean(
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
);
