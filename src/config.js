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

function address(name, prefix) {
  const v = required(name);
  if (!v.startsWith(`${prefix}_${HRP}`)) {
    throw new Error(`${name}=${v} is not a ${NETWORK} ${prefix} address (expected ${prefix}_${HRP}...)`);
  }
  return v;
}

export const COMPONENT = address("RACE_MARKET_COMPONENT", "component");
export const ORACLE_ACCOUNT = address("ORACLE_ACCOUNT", "account");
export const OPERATOR_BADGE = address("OPERATOR_BADGE", "resource");
export const ORACLE_BADGE = address("ORACLE_BADGE", "resource");
export const TOTE_RESOURCE = (process.env.TOTE_RESOURCE || XRD_BY_NETWORK[NETWORK]).trim();
if (!TOTE_RESOURCE.startsWith(`resource_${HRP}`)) {
  throw new Error(`TOTE_RESOURCE=${TOTE_RESOURCE} is not a ${NETWORK} resource address`);
}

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

export const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",").map(s => s.trim()).filter(Boolean);

export const UPSTASH_CONFIGURED = Boolean(
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
);
