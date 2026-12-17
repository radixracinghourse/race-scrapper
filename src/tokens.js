// tokens.js — approved betting tokens.
//
// The operator approves a token ONCE; after that anyone can bet on any
// race with it. Each (race, token) pair is its own on-chain pool, so
// tokens never mix: the contract itself rejects any other token for a
// pool. Approved tokens live in Upstash so the admin CLI (Termux) and
// the server (Railway) share them.
import { NETWORK_NAME, COMPONENT, TOTE_RESOURCE } from "./config.js";
import { loadJson, saveJson } from "./persistence.js";
import { getTokenMeta, gateway } from "./oracle.js";

export const POOLS_KEY = `race-scraper:${NETWORK_NAME}:${COMPONENT}:token-pools`;

// { meta: { resource: {symbol,...} }, all: [resource], byRace: { raceId: [resource] },
//   official: resource|null }  — the project's own token, shown first
let cfg = { meta: {}, all: [], byRace: {}, official: null };

export async function refreshPools() {
  const c = await loadJson(POOLS_KEY);
  if (c && typeof c === "object") cfg = { meta: c.meta || {}, all: c.all || [], byRace: c.byRace || {}, official: c.official || null };
  return cfg;
}
export const poolConfig = () => cfg;

export const isXrd = (resource) => !resource || resource === TOTE_RESOURCE;

export const officialToken = () => cfg.official || null;
export const isOfficial = (resource) => !!resource && resource === cfg.official;

// Put the official token first, keep the rest in the order added.
export function sortPools(list) {
  return [...list].sort((a, b) => (isOfficial(b) ? 1 : 0) - (isOfficial(a) ? 1 : 0));
}

// Extra token pools offered on a race (besides XRD).
export function extraPoolsFor(raceId) {
  return sortPools([...new Set([...(cfg.all || []), ...((cfg.byRace || {})[String(raceId)] || [])])]);
}
export const poolAllowed = (raceId, resource) => isXrd(resource) || extraPoolsFor(raceId).includes(resource);

const XRD_META = { resource: TOTE_RESOURCE, symbol: "XRD", name: "Radix", divisibility: 18, iconUrl: null };

// Display info for any payment resource.
export async function metaFor(resource) {
  if (isXrd(resource)) return XRD_META;
  if (cfg.meta[resource]) return { resource, ...cfg.meta[resource] };
  try { return await getTokenMeta(resource); }
  catch { return { resource, symbol: "TOKEN", name: "Token", divisibility: 18, iconUrl: null }; }
}

// Safety check before approving: the token must be a plain fungible
// that nobody can recall, freeze or block withdrawals/deposits of —
// otherwise its issuer could empty a pool and winners couldn't claim.
export async function checkTokenSafety(resource) {
  const res = await gateway.state.innerClient.stateEntityDetails({
    stateEntityDetailsRequest: { addresses: [resource] }
  });
  const item = res.items?.[0];
  if (!item) return { ok: false, problems: ["resource not found on this network"] };
  if (item.details?.type !== "FungibleResource") return { ok: false, problems: ["not a fungible token"] };
  const entries = item.details?.role_assignments?.entries;
  if (!entries) return { ok: false, unknown: true, problems: ["could not read the token's role assignments"] };

  const ruleOf = (name) => {
    const e = entries.find(x => x.role_key?.name === name && (x.role_key?.module || "Main") === "Main");
    if (!e) return null;
    return e.assignment?.explicit_rule?.type || (e.assignment?.resolution === "Owner" ? "Owner" : "Unknown");
  };
  const problems = [];
  for (const role of ["recaller", "freezer"]) {
    const r = ruleOf(role);
    if (r && r !== "DenyAll") problems.push(`${role} is enabled (${r}) — the issuer could take tokens back out of a pool`);
  }
  for (const role of ["withdrawer", "depositor"]) {
    const r = ruleOf(role);
    if (r && r !== "AllowAll") problems.push(`${role} is restricted (${r}) — payouts could be blocked`);
  }
  return { ok: problems.length === 0, problems };
}

// raceId = a Racing Post race id, or "all" for every race.
export async function addPool(raceId, resource) {
  const meta = await getTokenMeta(resource);
  await refreshPools();
  cfg.meta[resource] = { symbol: meta.symbol, name: meta.name, iconUrl: meta.iconUrl, divisibility: meta.divisibility };
  if (raceId === "all") { if (!cfg.all.includes(resource)) cfg.all.push(resource); }
  else {
    const list = (cfg.byRace[String(raceId)] ||= []);
    if (!list.includes(resource)) list.push(resource);
  }
  await saveJson(POOLS_KEY, cfg);
  return cfg.meta[resource];
}

// Mark one token as the project's official token (or none).
export async function setOfficial(resource) {
  await refreshPools();
  cfg.official = resource || null;
  await saveJson(POOLS_KEY, cfg);
  return cfg.official ? (cfg.meta[cfg.official] || await getTokenMeta(cfg.official)) : null;
}

export async function removePool(raceId, resource) {
  await refreshPools();
  if (raceId === "all") cfg.all = cfg.all.filter(r => r !== resource);
  else if (cfg.byRace[String(raceId)]) {
    cfg.byRace[String(raceId)] = cfg.byRace[String(raceId)].filter(r => r !== resource);
    if (!cfg.byRace[String(raceId)].length) delete cfg.byRace[String(raceId)];
  }
  await saveJson(POOLS_KEY, cfg);
}
