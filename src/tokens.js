// tokens.js — "token races": the operator picks a race and a token;
// that race (and only that race) accepts bets in that token. The
// contract already enforces one token per race, so tokens can never
// mix inside a pool. Config lives in Upstash so the admin CLI (Termux)
// and the server (Railway) share it.
import { NETWORK_NAME, COMPONENT, TOTE_RESOURCE } from "./config.js";
import { loadJson, saveJson } from "./persistence.js";
import { getTokenMeta } from "./oracle.js";

export const TOKEN_RACES_KEY = `race-scraper:${NETWORK_NAME}:${COMPONENT}:token-races`;

let config = {}; // raceId -> { resource, symbol, name, iconUrl, divisibility }
let loadedAt = 0;

export async function refreshTokenRaces() {
  const c = await loadJson(TOKEN_RACES_KEY);
  if (c && typeof c === "object") config = c;
  loadedAt = Date.now();
  return config;
}

export function tokenRaceFor(raceId) {
  return config[String(raceId)] || null;
}

export function allTokenRaces() {
  return config;
}

const XRD_META = { resource: TOTE_RESOURCE, symbol: "XRD", name: "Radix", divisibility: 18, iconUrl: null };

// Display info for any payment resource (XRD or a token race token).
export async function metaFor(resource) {
  if (!resource || resource === TOTE_RESOURCE) return XRD_META;
  try { return await getTokenMeta(resource); }
  catch { return { resource, symbol: "TOKEN", name: "Token", divisibility: 18, iconUrl: null }; }
}

export const isXrd = (resource) => !resource || resource === TOTE_RESOURCE;

// Used by the admin CLI.
export async function setTokenRace(raceId, resource) {
  const meta = await getTokenMeta(resource);
  if (!meta.fungible) throw new Error(`${resource} is not a fungible token`);
  await refreshTokenRaces();
  config[String(raceId)] = { resource, symbol: meta.symbol, name: meta.name, iconUrl: meta.iconUrl, divisibility: meta.divisibility };
  await saveJson(TOKEN_RACES_KEY, config);
  return config[String(raceId)];
}

export async function clearTokenRace(raceId) {
  await refreshTokenRaces();
  delete config[String(raceId)];
  await saveJson(TOKEN_RACES_KEY, config);
}
