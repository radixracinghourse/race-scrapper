// Operator tools (run from ~/race-scraper, uses the local .env):
//   npm run admin -- balance                        server XRD balance
//   npm run admin -- races                          today's races (raceId, time, course)
//   npm run admin -- race <onChainId>               on-chain state of a race
//   npm run admin -- cancel <onChainId>             cancel a race (everyone refunded)
//   npm run admin -- finalize <onChainId>           finalize after the dispute window
//   npm run admin -- token-race list                show token races
//   npm run admin -- token-race set <raceId> <resource_...>   race takes bets in that token
//   npm run admin -- token-race clear <raceId>
import { NETWORK_NAME, COMPONENT, ORACLE_ACCOUNT } from "../src/config.js";
import { readRace, submitCancelRace, submitFinalize, getOracleXrdBalance, getRacesKvStore } from "../src/oracle.js";
import { loadState } from "../src/persistence.js";
import { setTokenRace, clearTokenRace, refreshTokenRaces } from "../src/tokens.js";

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
    const tokens = await refreshTokenRaces();
    for (const r of await todaysRaces()) {
      const t = tokens[String(r.raceId)];
      console.log(`${r.time}  ${r.course.padEnd(22)}  raceId=${r.raceId}${r.onChainRaceId != null ? `  onChain=${r.onChainRaceId}` : ""}${t ? `  TOKEN=${t.symbol}` : ""}`);
    }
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
  case "token-race": {
    if (arg === "set") {
      if (!arg2 || !arg3) { console.log("usage: token-race set <raceId> <resource_...>"); break; }
      const race = (await todaysRaces()).find(r => String(r.raceId) === String(arg2));
      if (!race) { console.log(`❌ raceId ${arg2} is not on today's card (see: npm run admin -- races)`); break; }
      if (race.onChainRaceId != null) { console.log("❌ This race is already open on-chain in XRD — a token can only be set before the first bet."); break; }
      const t = await setTokenRace(arg2, arg3);
      console.log(`✅ ${race.time} ${race.course} now takes bets in ${t.symbol} (${t.name}). The bot will announce it within a minute.`);
    } else if (arg === "clear") {
      await clearTokenRace(arg2);
      console.log(`✅ token removed from race ${arg2}`);
    } else {
      console.log(JSON.stringify(await refreshTokenRaces(), null, 2));
    }
    break;
  }
  default:
    console.log("commands: balance | races | race <id> | cancel <id> | finalize <id> | token-race list|set|clear");
}
