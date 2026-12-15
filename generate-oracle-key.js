// Generates the server (oracle/operator) account key.
//   node generate-oracle-key.js mainnet ~/.oracle-key-mainnet.txt
// The private key is written ONLY to the file (chmod 600), never
// printed. Refuses to overwrite an existing key file.
import crypto from "node:crypto";
import fs from "node:fs";
import { PrivateKey, RadixEngineToolkit, NetworkId } from "@radixdlt/radix-engine-toolkit";

const network = (process.argv[2] || "").toLowerCase();
const outFile = process.argv[3];
if (!["mainnet", "stokenet"].includes(network) || !outFile) {
  console.error("usage: node generate-oracle-key.js <mainnet|stokenet> <output-file>");
  process.exit(1);
}
if (fs.existsSync(outFile)) {
  console.error(`Refusing to overwrite existing key file ${outFile}`);
  process.exit(1);
}

const randomHex = crypto.randomBytes(32).toString("hex");
const privateKey = new PrivateKey.Ed25519(randomHex);
const address = await RadixEngineToolkit.Derive.virtualAccountAddressFromPublicKey(
  privateKey.publicKey(),
  network === "mainnet" ? NetworkId.Mainnet : NetworkId.Stokenet
);

fs.writeFileSync(outFile, `Private Key (hex): ${randomHex}\nAccount Address: ${address.toString()}\n`, { mode: 0o600 });
console.log("Account Address:", address.toString());
console.log(`Private key saved to ${outFile} — BACK THIS FILE UP somewhere safe and never share it.`);
