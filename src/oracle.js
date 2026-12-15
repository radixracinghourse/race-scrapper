// oracle.js — builds, signs and submits transactions to Radix, and
// reads race state back from the ledger. Network (mainnet/stokenet)
// and every address come from config.js.

import {
  PrivateKey,
  PublicKey,
  TransactionBuilder,
  RadixEngineToolkit
} from "@radixdlt/radix-engine-toolkit";
import { GatewayApiClient } from "@radixdlt/babylon-gateway-api-sdk";
import {
  NETWORK_ID, GATEWAY_URL, COMPONENT, ORACLE_ACCOUNT, OPERATOR_BADGE,
  ORACLE_BADGE, TOTE_RESOURCE, ORACLE_PRIVATE_KEY_HEX, LOCK_FEE,
  KV_STORE_ADDRESS_OVERRIDE
} from "./config.js";

export const gateway = GatewayApiClient.initialize({
  networkId: NETWORK_ID,
  applicationName: "radix-arena-oracle",
  basePath: GATEWAY_URL
});

const privateKey = new PrivateKey.Ed25519(ORACLE_PRIVATE_KEY_HEX);

// ---------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------

function lockFee() {
  return `CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "lock_fee"
    Decimal("${LOCK_FEE}")
;`;
}

function proof(badge) {
  return `CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "create_proof_of_amount"
    Address("${badge}")
    Decimal("1")
;`;
}

function depositRest() {
  return `CALL_METHOD
    Address("${ORACLE_ACCOUNT}")
    "deposit_batch"
    Expression("ENTIRE_WORKTOP")
;`;
}

function u8(n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 0 || v > 255) throw new Error(`Invalid u8: ${n}`);
  return `${v}u8`;
}

function u64(n) {
  const s = String(n);
  if (!/^\d+$/.test(s)) throw new Error(`Invalid u64: ${n}`);
  return `${s}u64`;
}

// NOTE: create_race MUST stay the 3rd instruction (index 2) — the race
// id is read from that instruction's output in getCreateRaceIdFromReceipt.
function buildCreateRaceManifest(horseNumbers, closeTimeUnix, paymentResource = TOTE_RESOURCE) {
  if (!Number.isInteger(closeTimeUnix)) throw new Error(`Invalid close time: ${closeTimeUnix}`);
  return [
    lockFee(),
    proof(OPERATOR_BADGE),
    `CALL_METHOD
    Address("${COMPONENT}")
    "create_race"
    Array<U8>(${horseNumbers.map(u8).join(", ")})
    ${closeTimeUnix}i64
    Address("${paymentResource}")
;`,
    depositRest()
  ].join("\n");
}

function buildSubmitResultManifest(raceId, first, second, third, nonRunners) {
  return [
    lockFee(),
    proof(ORACLE_BADGE),
    `CALL_METHOD
    Address("${COMPONENT}")
    "submit_result"
    ${u64(raceId)}
    ${u8(first)}
    ${u8(second)}
    ${u8(third)}
    Array<U8>(${(nonRunners || []).map(u8).join(", ")})
;`,
    depositRest()
  ].join("\n");
}

function buildFinalizeManifest(raceId) {
  return [
    lockFee(),
    `CALL_METHOD
    Address("${COMPONENT}")
    "finalize"
    ${u64(raceId)}
;`
  ].join("\n");
}

function buildCancelManifest(raceId) {
  return [
    lockFee(),
    proof(OPERATOR_BADGE),
    `CALL_METHOD
    Address("${COMPONENT}")
    "cancel_race"
    ${u64(raceId)}
;`,
    depositRest()
  ].join("\n");
}

// ---------------------------------------------------------------
// Signing / submission
// ---------------------------------------------------------------

async function buildAndSubmit(manifestString) {
  const currentEpoch = await gateway.status.getCurrent().then(s => s.ledger_state.epoch);
  const notaryPublicKey = new PublicKey.Ed25519(privateKey.publicKey().hex());

  const transaction = await TransactionBuilder.new().then(builder =>
    builder
      .header({
        networkId: NETWORK_ID,
        startEpochInclusive: currentEpoch,
        endEpochExclusive: currentEpoch + 10,
        nonce: Math.floor(Math.random() * 0xffffffff),
        notaryPublicKey,
        notaryIsSignatory: true,
        tipPercentage: 0
      })
      .manifest({ instructions: { kind: "String", value: manifestString }, blobs: [] })
      .notarize((hash) => privateKey.signToSignature(hash))
  );

  const intentHash = (await RadixEngineToolkit.NotarizedTransaction.intentHash(transaction)).id;
  const compiled = await RadixEngineToolkit.NotarizedTransaction.compile(transaction);
  await gateway.transaction.innerClient.transactionSubmit({
    transactionSubmitRequest: { notarized_transaction_hex: Buffer.from(compiled).toString("hex") }
  });
  console.log("[oracle] submitted", intentHash);
  return intentHash;
}

// Submits and waits for the final result. Throws on failure with the
// on-chain error message included.
async function signAndSubmit(manifestString) {
  const intentHash = await buildAndSubmit(manifestString);
  const status = await waitForCommit(intentHash);
  if (status.status !== "CommittedSuccess") {
    const reason = status.error_message || status.intent_status_description || "";
    throw new Error(`Transaction ${intentHash} committed with status ${status.status} ${reason}`.trim());
  }
  return intentHash;
}

// Polls until the transaction reaches a final state. "Unknown" right
// after submission is treated as still pending.
export async function waitForCommit(intentHash, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const status = await gateway.transaction.getStatus(intentHash);
      if (status.status !== "Pending" && status.status !== "Unknown") return status;
    } catch (err) {
      console.warn("[oracle] status poll failed, retrying:", err.message);
    }
    await new Promise(r => setTimeout(r, 2500));
  }
  const err = new Error(`Transaction ${intentHash} did not commit within ${timeoutMs}ms`);
  err.intentHash = intentHash;
  err.timeout = true;
  throw err;
}

export async function getTxStatus(intentHash) {
  return gateway.transaction.getStatus(intentHash);
}

// ---------------------------------------------------------------
// Public actions
// ---------------------------------------------------------------

// Returns { intentHash } immediately after submission so the caller
// can persist it BEFORE waiting (prevents duplicate races if the
// server restarts while waiting).
export async function submitCreateRaceAsync(horseNumbers, closeTimeUnix, paymentResource) {
  const intentHash = await buildAndSubmit(buildCreateRaceManifest(horseNumbers, closeTimeUnix, paymentResource));
  return { intentHash };
}

// SBOR u64 = 0x5c (prefix) + 0x0a (U64) + 8 bytes little-endian.
function decodeSborU64Hex(hex) {
  if (!hex || !hex.startsWith("5c0a")) throw new Error(`Expected SBOR U64 hex (5c0a...), got: ${hex}`);
  return Buffer.from(hex.slice(4), "hex").readBigUInt64LE(0);
}

export async function getCreateRaceIdFromReceipt(intentHash) {
  const details = await gateway.transaction.getCommittedDetails(intentHash, {
    optIns: { receiptOutput: true }
  });
  const raceIdHex = details?.transaction?.receipt?.output?.[2]?.hex;
  if (!raceIdHex) throw new Error(`Could not find create_race output in receipt for ${intentHash}`);
  return decodeSborU64Hex(raceIdHex).toString();
}

export async function submitRaceResult(raceId, first, second, third, nonRunners = []) {
  return signAndSubmit(buildSubmitResultManifest(raceId, first, second, third, nonRunners));
}

export async function submitFinalize(raceId) {
  return signAndSubmit(buildFinalizeManifest(raceId));
}

export async function submitCancelRace(raceId) {
  return signAndSubmit(buildCancelManifest(raceId));
}

// ---------------------------------------------------------------
// Reading on-chain state
// ---------------------------------------------------------------

let kvStoreAddress = KV_STORE_ADDRESS_OVERRIDE;
let receiptResource = null;

function findFieldValue(node, fieldName, depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return null;
  if (node.field_name === fieldName && typeof node.value === "string") return node.value;
  for (const v of Object.values(node)) {
    const found = findFieldValue(v, fieldName, depth + 1);
    if (found) return found;
  }
  return null;
}

// The `races` KeyValueStore address changes with every new component,
// so discover it from the component state instead of hardcoding it.
export async function getRacesKvStore() {
  if (kvStoreAddress) return kvStoreAddress;
  const res = await gateway.state.innerClient.stateEntityDetails({
    stateEntityDetailsRequest: { addresses: [COMPONENT] }
  });
  const state = res.items?.[0]?.details?.state;
  receiptResource = findFieldValue(state, "receipt_manager");
  const addr = findFieldValue(state, "races");
  if (!addr || !addr.startsWith("internal_keyvaluestore_")) {
    throw new Error(`Could not find the races KeyValueStore in component ${COMPONENT} state`);
  }
  kvStoreAddress = addr;
  console.log("[oracle] races KeyValueStore:", addr);
  return addr;
}

function sborU64KeyHex(id) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(id));
  return "5c0a" + buf.toString("hex");
}

// Vec<u8> comes back either as {kind:"Bytes", hex:"0102"} or as an
// Array of U8 elements depending on gateway version — accept both.
function u8List(field) {
  if (!field) return [];
  if (typeof field.hex === "string") {
    return [...Buffer.from(field.hex, "hex")];
  }
  return (field.elements || []).map(e => Number(e.value));
}

function parseRaceEntry(entry) {
  const fields = entry.value.programmatic_json.fields;
  const get = (name) => fields.find(f => f.field_name === name);

  const horseStakes = {};
  for (const e of get("horse_stakes")?.entries || []) {
    horseStakes[e.key.value] = e.value.value;
  }
  const resultField = get("result");
  const r = resultField?.variant_name === "Some"
    ? resultField.fields[0].fields.map(f => Number(f.value))
    : null;
  const nonRunners = u8List(get("non_runners"));

  return {
    totalPool: get("total_pool")?.value ?? "0",
    finalizedPool: get("finalized_pool")?.value ?? "0",
    refundPool: get("refund_pool")?.value ?? "0",
    weightedTotal: get("weighted_total")?.value ?? "0",
    refundAll: get("refund_all")?.value === true,
    horses: u8List(get("horses")),
    horseStakes,
    nonRunners,
    status: get("status")?.variant_name,
    paymentResource: get("payment_resource")?.value,
    closeTime: Number(get("close_time")?.value ?? 0),
    result: r ? { first: r[0], second: r[1], third: r[2] } : null
  };
}

// Reads one or many races. Returns { [onChainRaceId]: race }.
export async function readRaces(onChainIds) {
  const ids = [...new Set(onChainIds.map(String))];
  const out = {};
  if (ids.length === 0) return out;
  const kv = await getRacesKvStore();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const res = await gateway.state.innerClient.keyValueStoreData({
      stateKeyValueStoreDataRequest: {
        key_value_store_address: kv,
        keys: chunk.map(id => ({ key_hex: sborU64KeyHex(id) }))
      }
    });
    for (const entry of res.entries || []) {
      const id = String(entry.key.programmatic_json.value);
      out[id] = parseRaceEntry(entry);
    }
  }
  return out;
}

export async function readRace(onChainId) {
  return (await readRaces([onChainId]))[String(onChainId)] || null;
}

export async function getOracleXrdBalance() {
  const details = await gateway.state.getEntityDetailsVaultAggregated(ORACLE_ACCOUNT);
  const item = details.fungible_resources?.items?.find(r => r.resource_address === TOTE_RESOURCE);
  return item ? item.vaults.items.reduce((s, v) => s + parseFloat(v.amount), 0) : 0;
}

// Bet receipt NFT resource (discovered from the component state).
export async function getReceiptResource() {
  if (receiptResource) return receiptResource;
  try {
    const res = await gateway.state.innerClient.stateEntityDetails({
      stateEntityDetailsRequest: { addresses: [COMPONENT] }
    });
    receiptResource = findFieldValue(res.items?.[0]?.details?.state, "receipt_manager");
  } catch (err) {
    console.warn("[oracle] could not read receipt resource:", err.message);
  }
  return receiptResource;
}

// Reads bet receipt data: { [localId]: { raceId, horseId, stake } }.
// Burned receipts may come back without data — they are skipped.
export async function readReceipts(ids) {
  const out = {};
  const res = await getReceiptResource();
  if (!res || !ids.length) return out;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    try {
      const items = await gateway.state.getNonFungibleData(res, chunk);
      for (const nft of items || []) {
        const fields = nft?.data?.programmatic_json?.fields;
        if (!fields) continue;
        const get = (n) => fields.find(f => f.field_name === n)?.value;
        out[nft.non_fungible_id] = {
          raceId: String(get("race_id")), horseId: Number(get("horse_id")),
          stake: get("stake"), paymentResource: get("payment_resource")
        };
      }
    } catch (err) {
      console.warn("[oracle] readReceipts failed:", err.message);
    }
  }
  return out;
}

// Token metadata (symbol, name, icon, divisibility), cached.
const tokenMetaCache = new Map();
export async function getTokenMeta(resource) {
  if (tokenMetaCache.has(resource)) return tokenMetaCache.get(resource);
  const res = await gateway.state.innerClient.stateEntityDetails({
    stateEntityDetailsRequest: { addresses: [resource], opt_ins: { explicit_metadata: ["symbol", "name", "icon_url"] } }
  });
  const item = res.items?.[0];
  if (!item) throw new Error(`Unknown resource ${resource}`);
  const md = {};
  for (const m of item.explicit_metadata?.items || item.metadata?.items || []) {
    md[m.key] = m.value?.typed?.value ?? null;
  }
  const meta = {
    resource,
    fungible: item.details?.type === "FungibleResource",
    divisibility: item.details?.divisibility ?? 18,
    symbol: (md.symbol || md.name || "TOKEN").toString().slice(0, 12),
    name: md.name || md.symbol || "Token",
    iconUrl: md.icon_url || null
  };
  tokenMetaCache.set(resource, meta);
  return meta;
}
