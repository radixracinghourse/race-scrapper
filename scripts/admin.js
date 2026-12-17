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
import { NETWORK_NAME, COMPONENT, ORACLE_ACCOUNT } from "../src/config.js";
import { readRace, submitCancelRace, submitFinalize, getOracleXrdBalance, getRacesKvStore } from "../src/oracle.js";
import { loadState } from "../src/persistence.js";
import { addPool, removePool, refreshPools, extraPoolsFor, checkTokenSafety, setOfficial } from "../src/tokens.js";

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
  default:
    console.log("commands: balance | races | race <id> | cancel <id> | finalize <id> | pool list|add|remove|official");
}
