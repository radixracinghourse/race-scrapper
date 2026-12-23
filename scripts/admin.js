// Operator tools (run from ~/race-scraper, uses the local .env):
//   npm run admin -- balance                        server XRD balance
//   npm run admin -- races                          today's races (raceId, time, course)
//   npm run admin -- race <onChainId>               on-chain state of a race
//   npm run admin -- cancel <onChainId>             cancel a race (everyone refunded)
//   npm run admin -- finalize <onChainId>           finalize after the dispute window
//   npm run admin -- pool list                               show extra token pools
//   npm run admin -- pool add <raceId|all> <resource_...>    add a token pool card (one race, or every race)
//   npm run admin -- pool remove <raceId|all> <resource_...>
//   npm run admin -- pool official <resource_...|none>         mark the project's own token
//   npm run admin -- games announce               one group post for both new games
//   npm run admin -- derby test                   check the price feeds with the last full hour
//   npm run admin -- derby announce               post the Crypto Derby launch message
//   npm run admin -- dogs announce                post the greyhound launch message in the group
//   npm run admin -- season start --budget 50000000 --days 7 --min 100000 [--token resource_...] [--min-xrd N] [--name "Season 1"] [--start YYYY-MM-DD] [--buy https://...]
//   npm run admin -- season show                  current standings
//   npm run admin -- season end                   end the season now (bot freezes results)
//   npm run admin -- season buy <url|none>        where to get the token (soft mention in bot posts)
//   npm run admin -- season payout <treasury account_...> [--batch 40]   write payout manifests
import { NETWORK_NAME, COMPONENT, ORACLE_ACCOUNT } from "../src/config.js";
import { readRace, submitCancelRace, submitFinalize, getOracleXrdBalance, getRacesKvStore } from "../src/oracle.js";
import { loadState } from "../src/persistence.js";
import { addPool, removePool, refreshPools, extraPoolsFor, checkTokenSafety, setOfficial } from "../src/tokens.js";
import { startSeason, getSeason, saveSeason, seasonState, computeStandings, getFinal, payoutManifests } from "../src/season.js";
import { notifyDogsLaunch, notifyDerbyLaunch, notifyNewGames } from "../src/notify.js";
import { collectQuotes, readableCoins, enoughCoins, rank, coinSymbol } from "../src/derby.js";
import { DERBY } from "../src/config.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const flag = (name, def = undefined) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
};

const [cmd, arg, arg2, arg3] = process.argv.slice(2);
console.log(`network=${NETWORK_NAME}\ncomponent=${COMPONENT}\nserver=${ORACLE_ACCOUNT}\n`);

async function todaysRaces() {
  const { todaysCard } = await loadState();
  const out = [];
  for (const m of todaysCard || []) for (const r of m.races) out.push({ ...r, course: m.course });
  return out.sort((a, b) => a.time.localeCompare(b.time));
}

switch (cmd) {
  case "balance":
    console.log("XRD:", await getOracleXrdBalance());
    console.log("races KV store:", await getRacesKvStore());
    break;
  case "races": {
    const cfg = await refreshPools();
    for (const r of await todaysRaces()) {
      const event = ((cfg.byRace || {})[String(r.raceId)] || []).map(x => cfg.meta?.[x]?.symbol || "TOKEN");
      console.log(`${r.time}  ${r.course.padEnd(22)}  raceId=${r.raceId}${r.onChainRaceId != null ? `  onChain=${r.onChainRaceId}` : ""}${event.length ? `  event pool: ${event.join(",")}` : ""}`);
    }
    const all = (cfg.all || []).map(x => cfg.meta?.[x]?.symbol || "TOKEN");
    if (all.length) console.log(`\nPools on every race: XRD, ${all.join(", ")}`);
    break;
  }
  case "race":
    console.log(JSON.stringify(await readRace(arg), null, 2));
    break;
  case "cancel":
    console.log("cancelled, tx:", await submitCancelRace(arg));
    break;
  case "finalize":
    console.log("finalized, tx:", await submitFinalize(arg));
    break;
  case "pool": {
    if (arg === "add") {
      if (!arg2 || !arg3) { console.log("usage: pool add <raceId|all> <resource_...> [--force]"); break; }
      if (arg2 !== "all" && !(await todaysRaces()).some(r => String(r.raceId) === String(arg2))) {
        console.log(`❌ raceId ${arg2} is not on today's card (see: npm run admin -- races)`); break;
      }
      const safety = await checkTokenSafety(arg3);
      if (!safety.ok) {
        console.log("⚠️  Token safety check:\n - " + safety.problems.join("\n - "));
        if (!(safety.unknown && process.argv.includes("--force"))) {
          console.log(safety.unknown ? "Run again with --force only if you trust this token." : "❌ Refused — winners might not be able to claim from this pool.");
          break;
        }
      }
      const meta = await addPool(arg2, arg3);
      console.log(`✅ ${meta.symbol} pool added to ${arg2 === "all" ? "EVERY race" : `race ${arg2}`}. The bot announces it within a minute.`);
    } else if (arg === "official") {
      if (!arg2) { console.log("usage: pool official <resource_...|none>"); break; }
      if (arg2 === "none") { await setOfficial(null); console.log("✅ no official token any more"); break; }
      const meta = await setOfficial(arg2);
      console.log(`✅ ${meta?.symbol || "token"} is now the OFFICIAL token (shown first, marked Official). Live within a minute.`);
    } else if (arg === "remove") {
      if (!arg2 || !arg3) { console.log("usage: pool remove <raceId|all> <resource_...>"); break; }
      await removePool(arg2, arg3);
      console.log("✅ removed (pools that already have bets keep settling normally)");
    } else {
      console.log(JSON.stringify(await refreshPools(), null, 2));
    }
    break;
  }
  case "games":
    if (arg !== "announce") { console.log("usage: games announce"); break; }
    await notifyNewGames(DERBY);
    console.log("✅ announcement for both new games sent (check the group)");
    break;
  case "derby": {
    if (arg === "announce") { await notifyDerbyLaunch(DERBY); console.log("✅ launch message sent (check the group)"); break; }
    if (arg !== "test") { console.log("usage: derby test | derby announce"); break; }
    const end = Math.floor(Date.now() / 3600000) * 3600, start = end - 3600;
    console.log(`Checking ${new Date(start * 1000).toISOString()} → ${new Date(end * 1000).toISOString()} (~10s)...\n`);
    const { quotes, errors } = await collectQuotes(start, end);
    const coins = readableCoins(quotes);
    const out = rank(quotes, coins, 2);
    out?.order.forEach((n, i) => console.log(`${i + 1}. ${coinSymbol(n).padEnd(5)} ${(out.changes[n] * 100).toFixed(3).padStart(8)}%   ${Object.entries(quotes[n]).map(([e, c]) => `${e} ${(c * 100).toFixed(3)}%`).join("  ")}`));
    for (const [k, v] of Object.entries(errors)) console.log(`⚠️  ${k}: ${v}`);
    console.log(enoughCoins(coins) ? `\n✅ ${coins.length} of 9 coins readable${coins.includes(9) ? "" : " (XRD is missing, derbies open without it)"}` : "\n❌ not enough coins readable, a derby would NOT open for betting");
    break;
  }
  case "dogs":
    if (arg !== "announce") { console.log("usage: dogs announce"); break; }
    await notifyDogsLaunch();
    console.log("✅ launch message sent (check the group)");
    break;
  case "season": {
    if (arg === "start") {
      const cfg = await refreshPools();
      const token = flag("token", cfg.official);
      const budget = Number(flag("budget"));
      const min = Number(flag("min"));
      if (!token || !(budget > 0) || !(min > 0)) {
        console.log("usage: season start --budget 50000000 --days 7 --min 100000 [--token resource_...] [--min-xrd N] [--name \"Season 1\"] [--start YYYY-MM-DD]");
        console.log("(token defaults to the official token — set one with: pool official <resource>)");
        break;
      }
      const cur = await getSeason();
      if (cur && seasonState(cur) === "live" && !process.argv.includes("--force")) {
        console.log(`❌ ${cur.name} is still live until ${cur.end}. End it first (season end) or add --force.`); break;
      }
      const s = await startSeason({
        name: flag("name"), budget, days: Number(flag("days", 7)), minToken: min,
        minXrd: flag("min-xrd"), token, tokenSymbol: cfg.meta?.[token]?.symbol || "TOKEN", start: flag("start"),
        buyUrl: flag("buy")
      });
      console.log(`✅ ${s.name} saved: ${s.start} → ${s.end} (UK), prize ${s.budget} ${s.tokenSymbol}, min bet ${s.minToken} ${s.tokenSymbol}${s.minXrd ? ` / ${s.minXrd} XRD` : " (XRD bets don't count)"}`);
      console.log("The bot announces it in the group within ~2 minutes (once the start date is reached).");
    } else if (arg === "buy") {
      const s = await getSeason();
      if (!s) { console.log("no season"); break; }
      s.buyUrl = arg2 && arg2 !== "none" ? arg2 : null;
      await saveSeason(s);
      console.log(s.buyUrl ? `✅ bot will mention: ${s.tokenSymbol} is available on ${s.buyUrl}` : "✅ buy link removed");
    } else if (arg === "end") {
      const s = await getSeason();
      if (!s) { console.log("no season"); break; }
      s.forceEnded = true;
      await saveSeason(s);
      console.log(`✅ ${s.name} ended. The bot freezes the final standings and posts them within ~2 minutes.`);
    } else if (arg === "payout") {
      const s = await getSeason();
      if (!s) { console.log("no season"); break; }
      if (!/^account_(rdx|tdx_2_)1/.test(arg2 || "")) { console.log("usage: season payout <treasury account_...> [--batch 40]"); break; }
      let st = await getFinal(s);
      if (!st) {
        if (seasonState(s) !== "ended") { console.log(`❌ ${s.name} is still ${seasonState(s)}. Wait for the end (or: season end).`); break; }
        console.log("⚠️  final standings not frozen yet (bot not run?) — computing now");
        st = await computeStandings(s);
      }
      const parts = payoutManifests(st, arg2, Number(flag("batch", 40)));
      if (!parts.length) { console.log("nobody earned points — nothing to pay"); break; }
      const dl = path.join(os.homedir(), "storage", "downloads", "radix-deploy");
      const dir = fs.existsSync(dl) ? dl : process.cwd();
      parts.forEach((p, i) => {
        const f = path.join(dir, `season${s.id}-payout-${i + 1}.txt`);
        fs.writeFileSync(f, p.manifest);
        console.log(`📄 ${f}  — ${p.count} players, ${p.total.toFixed(2)} ${s.tokenSymbol}`);
      });
      const sum = parts.reduce((a, p) => a + p.total, 0);
      console.log(`\nTotal ${sum.toFixed(2)} ${s.tokenSymbol} to ${st.rows.filter(r => r.reward > 0).length} players.`);
      console.log("Sign each file with the TREASURY account (Send Raw Transaction). Leftover/refused amounts return to the treasury.");
    } else {
      const s = await getSeason();
      if (!s) { console.log("no season yet"); break; }
      const st = (await getFinal(s)) || await computeStandings(s);
      console.log(`${s.name} · ${seasonState(s)} · ${s.start} → ${s.end} · prize ${s.budget} ${s.tokenSymbol} · min ${s.minToken} ${s.tokenSymbol}`);
      console.log(`${st.rows.length} players, ${st.totalPoints} points\n`);
      for (const r of st.rows.slice(0, Number(flag("top", 30)))) {
        const done = Object.entries(r.tasks).filter(([, t]) => t.done).map(([id, t]) => t.count > 1 ? `${id}x${t.count}` : id).join(",");
        console.log(`#${String(r.rank).padEnd(3)} ${String(r.points).padStart(4)} pts  ${r.reward.toFixed(2).padStart(14)} ${s.tokenSymbol}  ${r.account}  [${done}]`);
      }
    }
    break;
  }
  default:
    console.log("commands: balance | races | race <id> | cancel <id> | finalize <id> | pool list|add|remove|official | games announce | dogs announce | derby test|announce | season start|show|end|payout");
}
