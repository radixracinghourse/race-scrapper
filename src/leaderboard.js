// leaderboard.js — builds a leaderboard from the ledger itself (no
// trust in the backend needed): every committed transaction that
// touched the RaceMarket component is scanned for XRD balance changes.
//   component balance up + account down  => that account placed bets
//   component balance down + account up  => that account was paid
// (claims and refunds). Fees are reported separately by the gateway,
// so they never count.
import { gateway, getReceiptResource, readReceipts } from "./oracle.js";
import { COMPONENT, ORACLE_ACCOUNT, TOTE_RESOURCE, NETWORK_NAME, LEADERBOARD_EXCLUDE } from "./config.js";
import { saveJson, loadJson } from "./persistence.js";

export const LB_KEY = `race-scraper:${NETWORK_NAME}:${COMPONENT}:leaderboard:v2`;
let lb = { cursor: 0, accounts: {}, daily: {}, tickets: {}, updatedAt: null };
const MAX_TICKETS_PER_ACCOUNT = 300;
let onBigPayout = null; // callback(account, payout, profit)
export function setBigPayoutHandler(fn) { onBigPayout = fn; }

function ukDate(iso) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(iso ? new Date(iso) : new Date());
}
let loaded = false;
let running = false;

function isContractEntity(addr) {
  return addr === COMPONENT || addr.startsWith("internal_vault_");
}

// Ticket history: which receipt NFTs each account received (bets) and
// gave up (claims), with the transaction ids. Race/horse/stake are
// filled in afterwards from the NFT data.
function processTickets(tx, receipt, newIds) {
  for (const c of tx.balance_changes?.non_fungible_balance_changes || []) {
    if (c.resource_address !== receipt || !c.entity_address.startsWith("account_")) continue;
    const list = ((lb.tickets ||= {})[c.entity_address] ||= []);
    for (const id of c.added || []) {
      if (!list.some(t => t.id === id)) {
        list.push({ id, placedAt: tx.confirmed_at, betTx: tx.intent_hash });
        newIds.push(id);
      }
    }
    for (const id of c.removed || []) {
      const t = list.find(x => x.id === id);
      if (t) { t.claimedAt = tx.confirmed_at; t.claimTx = tx.intent_hash; }
    }
    if (list.length > MAX_TICKETS_PER_ACCOUNT) list.splice(0, list.length - MAX_TICKETS_PER_ACCOUNT);
  }
}

function processTx(tx, live) {
  if (tx.transaction_status !== "CommittedSuccess") return;
  const changes = (tx.balance_changes?.fungible_balance_changes || [])
    .filter(c => c.resource_address === TOTE_RESOURCE);
  const contractDelta = changes
    .filter(c => isContractEntity(c.entity_address))
    .reduce((s, c) => s + parseFloat(c.balance_change), 0);
  if (contractDelta === 0) return;

  for (const c of changes) {
    const addr = c.entity_address;
    if (!addr.startsWith("account_") || addr === ORACLE_ACCOUNT || LEADERBOARD_EXCLUDE.has(addr)) continue;
    const d = parseFloat(c.balance_change);
    const a = (lb.accounts[addr] ||= { wagered: 0, returned: 0, bets: 0, claims: 0 });
    const day = ((lb.daily ||= {})[ukDate(tx.confirmed_at)] ||= {});
    const da = (day[addr] ||= { wagered: 0, returned: 0, bets: 0 });
    if (contractDelta > 0 && d < 0) { a.wagered += -d; a.bets += 1; da.wagered += -d; da.bets += 1; }
    else if (contractDelta < 0 && d > 0) {
      a.returned += d; a.claims += 1; da.returned += d;
      if (live && onBigPayout) {
        // Profit = payout minus the stakes of the XRD tickets handed in by
        // this transaction. Refunds give profit 0, so they never count as
        // a win. If a stake is unknown we stay quiet rather than guess.
        const claimed = ((lb.tickets || {})[addr] || []).filter(t => t.claimTx === tx.intent_hash);
        const xrdTickets = claimed.filter(t => !t.paymentResource || t.paymentResource === TOTE_RESOURCE);
        const known = xrdTickets.length > 0 && xrdTickets.every(t => t.stake !== undefined && t.stake !== null);
        if (known) {
          const staked = xrdTickets.reduce((s, t) => s + parseFloat(t.stake), 0);
          const profit = d - staked;
          if (profit > 1e-6) onBigPayout(addr, d, profit);
        }
      }
    }
  }
}

export async function updateLeaderboard() {
  if (running) return;
  running = true;
  try {
    // The very first scan (empty store) replays history silently.
    let live = true;
    if (!loaded) {
      const saved = await loadJson(LB_KEY);
      if (saved && saved.accounts) lb = saved;
      else live = false;
      loaded = true;
    }
    const receipt = await getReceiptResource();
    const newIds = [];
    for (let page = 0; page < 20; page++) {
      const req = {
        affected_global_entities_filter: [COMPONENT],
        order: "Asc",
        limit_per_page: 100,
        kind_filter: "User",
        opt_ins: { balance_changes: true }
      };
      if (lb.cursor) req.from_ledger_state = { state_version: lb.cursor + 1 };
      const res = await gateway.stream.innerClient.streamTransactions({ streamTransactionsRequest: req });
      const items = res.items || [];
      for (const tx of items) {
        // tickets first, so a claim knows which tickets it paid out
        if (receipt) processTickets(tx, receipt, newIds);
        processTx(tx, live);
        if (tx.state_version > lb.cursor) lb.cursor = tx.state_version;
      }
      if (items.length < 100) break;
    }
    // Fill race / horse / stake for new tickets (while they still exist).
    if (newIds.length) {
      const data = await readReceipts(newIds);
      for (const list of Object.values(lb.tickets || {})) {
        for (const t of list) if (data[t.id] && t.raceId === undefined) Object.assign(t, data[t.id]);
      }
    }
    // keep the last 9 UK days of daily stats (enough for a full week)
    const days = Object.keys(lb.daily || {}).sort();
    for (const d of days.slice(0, Math.max(0, days.length - 9))) delete lb.daily[d];
    lb.updatedAt = new Date().toISOString();
    await saveJson(LB_KEY, lb);
  } catch (err) {
    console.error("[leaderboard] update failed:", err.message);
  } finally {
    running = false;
  }
}

export function getLeaderboard(limit = 20) {
  const rows = Object.entries(lb.accounts).map(([account, a]) => ({
    account,
    wagered: +a.wagered.toFixed(6),
    returned: +a.returned.toFixed(6),
    net: +(a.returned - a.wagered).toFixed(6),
    bets: a.bets,
    claims: a.claims
  }));
  return {
    updatedAt: lb.updatedAt,
    players: rows.length,
    topWinners: rows.filter(r => r.net > 0).sort((x, y) => y.net - x.net).slice(0, limit),
    topVolume: [...rows].sort((x, y) => y.wagered - x.wagered).slice(0, limit)
  };
}

// Stats for one UK day (defaults to today): volume, players, top lists.
export function getDailyStats(date = ukDate()) {
  const day = (lb.daily || {})[date] || {};
  const rows = Object.entries(day).map(([account, a]) => ({
    account, wagered: a.wagered, returned: a.returned, net: a.returned - a.wagered, bets: a.bets
  }));
  return {
    date,
    volume: rows.reduce((s, r) => s + r.wagered, 0),
    players: rows.filter(r => r.bets > 0).length,
    topWinners: rows.filter(r => r.net > 0).sort((a, b) => b.net - a.net).slice(0, 3),
    topBettors: rows.filter(r => r.wagered > 0).sort((a, b) => b.wagered - a.wagered).slice(0, 3)
  };
}

// One account's on-chain betting history + totals.
export function getAccountHistory(account) {
  const a = lb.accounts[account] || { wagered: 0, returned: 0, bets: 0, claims: 0 };
  const tickets = [...((lb.tickets || {})[account] || [])].reverse().slice(0, 100);
  return {
    account,
    totals: { wagered: a.wagered, returned: a.returned, net: a.returned - a.wagered, bets: a.bets, claims: a.claims },
    tickets,
    updatedAt: lb.updatedAt
  };
}

// Monday (UK) of the week containing `date` (YYYY-MM-DD).
export function weekStart(date = ukDate()) {
  const d = new Date(`${date}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Mon=0
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

// Weekly leaderboard (Mon–Sun, UK days), XRD races.
export function getWeeklyStats(limit = 10, start = weekStart()) {
  const end = new Date(`${start}T12:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 6);
  const endStr = end.toISOString().slice(0, 10);
  const agg = {};
  for (const [day, accounts] of Object.entries(lb.daily || {})) {
    if (day < start || day > endStr) continue;
    for (const [account, a] of Object.entries(accounts)) {
      const x = (agg[account] ||= { wagered: 0, returned: 0, bets: 0 });
      x.wagered += a.wagered; x.returned += a.returned; x.bets += a.bets;
    }
  }
  const rows = Object.entries(agg).map(([account, a]) => ({
    account, wagered: +a.wagered.toFixed(6), returned: +a.returned.toFixed(6),
    net: +(a.returned - a.wagered).toFixed(6), bets: a.bets
  }));
  return {
    weekStart: start, weekEnd: endStr,
    volume: rows.reduce((s, r) => s + r.wagered, 0),
    players: rows.filter(r => r.bets > 0).length,
    topWinners: rows.filter(r => r.net > 0).sort((a, b) => b.net - a.net).slice(0, limit),
    topVolume: rows.filter(r => r.wagered > 0).sort((a, b) => b.wagered - a.wagered).slice(0, limit)
  };
}

// "Smart money": which horses the all-time top winners backed in a race.
// Returns { horseId: numberOfTopPlayers }.
export function getSmartMoney(onChainRaceId, topN = 10) {
  const top = Object.entries(lb.accounts)
    .map(([account, a]) => ({ account, net: a.returned - a.wagered }))
    .filter(r => r.net > 0)
    .sort((a, b) => b.net - a.net)
    .slice(0, topN);
  const out = {};
  for (const { account } of top) {
    const horses = new Set(((lb.tickets || {})[account] || [])
      .filter(t => String(t.raceId) === String(onChainRaceId) && t.horseId !== undefined)
      .map(t => String(t.horseId)));
    for (const h of horses) out[h] = (out[h] || 0) + 1;
  }
  return out;
}

// Unclaimed tickets in one race, grouped by account (for DM alerts).
export function ticketsInRace(onChainRaceId) {
  const out = {};
  for (const [account, list] of Object.entries(lb.tickets || {})) {
    const mine = list.filter(t => String(t.raceId) === String(onChainRaceId) && !t.claimedAt);
    if (mine.length) out[account] = mine;
  }
  return out;
}

// Unclaimed tickets of one account (for /mybets).
export function openTicketsOf(account) {
  return ((lb.tickets || {})[account] || []).filter(t => !t.claimedAt && t.raceId !== undefined).reverse();
}
