// oracle.js — builds and submits Radix transaction manifests.
// STUB: actual submission needs the Radix Engine Toolkit / Gateway SDK
// (@radixdlt/radix-engine-toolkit, @radixdlt/babylon-gateway-api-sdk).
// Left as a clearly-marked TODO so it doesn't silently pretend to work.

import 'dotenv/config';

const COMPONENT = process.env.RACE_MARKET_COMPONENT;
const ORACLE_ACCOUNT = process.env.ORACLE_ACCOUNT;
const ORACLE_BADGE = process.env.ORACLE_BADGE;

export function buildCreateRaceManifest(horseNumbers, closeTimeUnix) {
  const horsesArg = horseNumbers.map(n => `${n}u8`).join(", ");
  return `
CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "lock_fee"
    Decimal("10")
;
CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "create_proof_of_amount"
    Address("${process.env.RACE_MARKET_OWNER_BADGE || ORACLE_BADGE}")
    Decimal("1")
;
CALL_METHOD
    Address("${COMPONENT}")
    "create_race"
    Array<U8>(${horsesArg})
    ${closeTimeUnix}i64
;
CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "deposit_batch"
    Expression("ENTIRE_WORKTOP")
;`.trim();
}

export function buildSubmitResultManifest(raceId, first, second, third) {
  return `
CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "lock_fee"
    Decimal("10")
;
CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "create_proof_of_amount"
    Address("${ORACLE_BADGE}")
    Decimal("1")
;
CALL_METHOD
    Address("${COMPONENT}")
    "submit_result"
    ${raceId}u64
    ${first}u8
    ${second}u8
    ${third}u8
;
CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "deposit_batch"
    Expression("ENTIRE_WORKTOP")
;`.trim();
}

export function buildFinalizeManifest(raceId) {
  return `
CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "lock_fee"
    Decimal("10")
;
CALL_METHOD
    Address("${COMPONENT}")
    "finalize"
    ${raceId}u64
;`.trim();
}

// TODO: sign `manifest` with ORACLE_PRIVATE_KEY and POST to
// RADIX_GATEWAY_URL /transaction/submit using the toolkit SDK.
export async function submitManifest(manifest) {
  console.log("[oracle] would submit manifest:\n", manifest);
  throw new Error("submitManifest not implemented yet — wire up Radix Engine Toolkit here");
}
