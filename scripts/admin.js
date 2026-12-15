// Operator tools (run from the folder that has the .env):
//   npm run admin -- balance          server account XRD balance
//   npm run admin -- race <id>        show on-chain state of a race
//   npm run admin -- cancel <id>      cancel a race (bettors get refunds)
//   npm run admin -- finalize <id>    finalize after the dispute window
import { NETWORK_NAME, COMPONENT, ORACLE_ACCOUNT } from "../src/config.js";
import { readRace, submitCancelRace, submitFinalize, getOracleXrdBalance, getRacesKvStore } from "../src/oracle.js";

const [cmd, arg] = process.argv.slice(2);
console.log(`network=${NETWORK_NAME}\ncomponent=${COMPONENT}\nserver=${ORACLE_ACCOUNT}\n`);

switch (cmd) {
  case "balance":
    console.log("XRD:", await getOracleXrdBalance());
    console.log("races KV store:", await getRacesKvStore());
    break;
  case "race":
    console.log(JSON.stringify(await readRace(arg), null, 2));
    break;
  case "cancel":
    console.log("cancelled, tx:", await submitCancelRace(arg));
    break;
  case "finalize":
    console.log("finalized, tx:", await submitFinalize(arg));
    break;
  default:
    console.log("commands: balance | race <id> | cancel <id> | finalize <id>");
}
