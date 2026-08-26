// oracle.js — builds, signs, and submits transactions to Radix
// Stokenet using the Radix Engine Toolkit + Gateway API SDK.
//
// NOTE: this is written against radix-engine-toolkit ^1.x and
// babylon-gateway-api-sdk ^1.x API shapes. Package APIs do shift
// between versions — if you hit a "not a function" error after
// npm install pins a different minor version, paste the error here
// and we'll adjust the specific call, not the whole file.

import 'dotenv/config';
import {
  PrivateKey,
  PublicKey,
  TransactionBuilder,
  NetworkId,
  RadixEngineToolkit
} from "@radixdlt/radix-engine-toolkit";
import { GatewayApiClient } from "@radixdlt/babylon-gateway-api-sdk";

const COMPONENT = process.env.RACE_MARKET_COMPONENT;
const ORACLE_ACCOUNT = process.env.ORACLE_ACCOUNT;
const ORACLE_BADGE = process.env.ORACLE_BADGE;
const ORACLE_PRIVATE_KEY_HEX = process.env.ORACLE_PRIVATE_KEY;
const GATEWAY_URL = process.env.RADIX_GATEWAY_URL || "https://stokenet.radixdlt.com";

const gateway = GatewayApiClient.initialize({
  networkId: NetworkId.Stokenet,
  applicationName: "race-market-oracle",
  basePath: GATEWAY_URL
});

function getOraclePrivateKey() {
  return new PrivateKey.Ed25519(ORACLE_PRIVATE_KEY_HEX);
}

function buildSubmitResultManifestString(raceId, first, second, third) {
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

function buildFinalizeManifestString(raceId) {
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

const OWNER_BADGE = process.env.RACE_MARKET_OWNER_BADGE;

function buildCreateRaceManifestString(horseNumbers, closeTimeUnix) {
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
    Address("${OWNER_BADGE}")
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

// Builds, signs, and submits a manifest string. Returns the
// transaction intent hash (useful for polling status afterward).
async function signAndSubmit(manifestString) {
  const currentEpoch = await gateway.status.getCurrent().then(s => s.ledger_state.epoch);
  const privateKey = getOraclePrivateKey();
  const notaryPublicKey = new PublicKey.Ed25519(privateKey.publicKey().hex());

  const manifest = {
    instructions: { kind: "String", value: manifestString },
    blobs: []
  };

  const transaction = await TransactionBuilder.new().then(builder =>
    builder
      .header({
        networkId: NetworkId.Stokenet,
        startEpochInclusive: currentEpoch,
        endEpochExclusive: currentEpoch + 10,
        nonce: Math.floor(Math.random() * 0xffffffff),
        notaryPublicKey: notaryPublicKey,
        notaryIsSignatory: true,
        tipPercentage: 0
      })
      .manifest(manifest)
      .notarize((hash) => privateKey.signToSignature(hash))
  );

  const compiled = await RadixEngineToolkit.NotarizedTransaction.compile(transaction);
  const submitResult = await gateway.transaction.innerClient.transactionSubmit({
    transactionSubmitRequest: { notarized_transaction_hex: Buffer.from(compiled).toString("hex") }
  });

  const intentHash = await RadixEngineToolkit.NotarizedTransaction.intentHash(transaction);
  console.log("[oracle] submitted, intent hash:", intentHash.id, submitResult);
  return intentHash.id;
}

export async function submitCreateRace(horseNumbers, closeTimeUnix) {
  const manifest = buildCreateRaceManifestString(horseNumbers, closeTimeUnix);
  const intentHash = await signAndSubmit(manifest);
  await waitForCommit(intentHash);
  return getCreateRaceIdFromReceipt(intentHash);
}

// create_race() returns a u64 race_id — read it back from the
// committed transaction's receipt output instead of guessing.
async function getCreateRaceIdFromReceipt(intentHash) {
  const details = await gateway.transaction.getCommittedDetails(intentHash, {
    optIns: { receiptOutput: true }
  });

  const returnValue = details?.transaction?.receipt?.output?.[0]?.programmatic_json;
  if (!returnValue || returnValue.kind !== "U64") {
    throw new Error(
      `Could not parse race_id from receipt for ${intentHash} — got: ${JSON.stringify(returnValue)}`
    );
  }
  return returnValue.value;
}

export async function submitRaceResult(raceId, first, second, third) {
  const manifest = buildSubmitResultManifestString(raceId, first, second, third);
  return signAndSubmit(manifest);
}

export async function submitFinalize(raceId) {
  const manifest = buildFinalizeManifestString(raceId);
  return signAndSubmit(manifest);
}

// Polls the gateway until a submitted transaction reaches a final
// status (CommittedSuccess / CommittedFailure / Rejected).
export async function waitForCommit(intentHash, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const status = await gateway.transaction.getStatus(intentHash);
    if (status.status !== "Pending") return status;
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error(`Transaction ${intentHash} did not commit within ${timeoutMs}ms`);
}
