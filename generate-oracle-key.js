import crypto from "node:crypto";
import { PrivateKey, RadixEngineToolkit, NetworkId } from "@radixdlt/radix-engine-toolkit";

const randomHex = crypto.randomBytes(32).toString("hex");
const privateKey = new PrivateKey.Ed25519(randomHex);
const publicKey = privateKey.publicKey();

const address = await RadixEngineToolkit.Derive.virtualAccountAddressFromPublicKey(
  publicKey,
  NetworkId.Stokenet
);

console.log("Private Key (hex):", randomHex);
console.log("Account Address:", address.toString());
