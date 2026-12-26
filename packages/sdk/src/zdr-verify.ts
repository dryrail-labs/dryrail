import type { ZdrPublicKeyEntryDto, ZdrPublicKeySetDto, ZdrReceiptDto } from "./types.js";

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

interface NodeCryptoSubset {
  createPublicKey(input: string | { key: Uint8Array; format: "der"; type: "spki" }): unknown;
  verify(algorithm: null, data: Uint8Array, key: unknown, signature: Uint8Array): boolean;
}

const textEncoder = new TextEncoder();

function decodeBase64Url(input: string): Uint8Array {
  if (input.length === 0) {
    return new Uint8Array(0);
  }
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const paddingLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(paddingLength);
  const binary = globalThis.atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function getNodeCrypto(): NodeCryptoSubset | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (proc === undefined || typeof proc.getBuiltinModule !== "function") {
    return undefined;
  }
  return proc.getBuiltinModule("node:crypto") as NodeCryptoSubset | undefined;
}

function buildCanonicalPayload(receipt: ZdrReceiptDto): string | undefined {
  const stringFields = [
    receipt.id,
    receipt.tenantId,
    receipt.branchId,
    receipt.planHash,
    receipt.retentionMode,
    receipt.finalStatus,
    receipt.dekKeyId,
  ];
  for (const field of stringFields) {
    if (typeof field !== "string" || field.includes("|")) {
      return undefined;
    }
  }
  if (!Number.isSafeInteger(receipt.stepCount) || !Number.isSafeInteger(receipt.purgedAt)) {
    return undefined;
  }
  return [
    "v1",
    receipt.id,
    receipt.tenantId,
    receipt.branchId,
    receipt.planHash,
    receipt.retentionMode,
    String(receipt.stepCount),
    receipt.finalStatus,
    receipt.dekKeyId,
    String(receipt.cryptoShredded),
    String(receipt.ciphertextRowsDeleted),
    String(receipt.purgedAt),
  ].join("|");
}

function resolveMatchingPublicKey(
  receipt: ZdrReceiptDto,
  keySet: ZdrPublicKeySetDto,
): { readonly keyEntry: ZdrPublicKeyEntryDto; readonly payload: string } | undefined {
  if (
    receipt.signatureAlgorithm !== "Ed25519" ||
    receipt.cryptoShredded !== true ||
    receipt.signature.length === 0
  ) {
    return undefined;
  }
  const payload = buildCanonicalPayload(receipt);
  if (payload === undefined || receipt.signaturePayload !== payload) {
    return undefined;
  }
  const keyEntry = keySet.keys.find(
    (k) => k.publicKeyId === receipt.publicKeyId && k.algorithm === "Ed25519",
  );
  if (keyEntry === undefined) {
    return undefined;
  }
  return { keyEntry, payload };
}

function importNodeEd25519PublicKey(
  nodeCrypto: NodeCryptoSubset,
  entry: ZdrPublicKeyEntryDto,
): unknown {
  if (entry.publicKeyPem.trim().length > 0) {
    return nodeCrypto.createPublicKey(entry.publicKeyPem);
  }
  const rawBytes = decodeBase64Url(entry.publicKeyBase64Url);
  if (rawBytes.length !== 32) {
    throw new Error("Invalid Ed25519 raw public key length.");
  }
  const spkiDer = new Uint8Array(ED25519_SPKI_PREFIX.length + rawBytes.length);
  spkiDer.set(ED25519_SPKI_PREFIX, 0);
  spkiDer.set(rawBytes, ED25519_SPKI_PREFIX.length);
  return nodeCrypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
}

/**
 * Pure offline verification of an Ed25519-signed `ZdrReceiptDto` against the gateway's
 * `/.well-known/dryrail-zdr-keys.json` public key set (synchronous Node 24+ implementation).
 */
export function verifyZdrReceipt(receipt: ZdrReceiptDto, keySet: ZdrPublicKeySetDto): boolean {
  const matched = resolveMatchingPublicKey(receipt, keySet);
  if (matched === undefined) {
    return false;
  }
  const nodeCrypto = getNodeCrypto();
  if (nodeCrypto === undefined) {
    throw new Error(
      "verifyZdrReceipt requires a synchronous Node.js runtime; use verifyZdrReceiptAsync in browser environments.",
    );
  }
  try {
    const publicKey = importNodeEd25519PublicKey(nodeCrypto, matched.keyEntry);
    const sigBytes = decodeBase64Url(receipt.signature);
    const dataBytes = textEncoder.encode(matched.payload);
    return nodeCrypto.verify(null, dataBytes, publicKey, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Web Crypto async variant of `verifyZdrReceipt` for browser and edge runtimes.
 */
export async function verifyZdrReceiptAsync(
  receipt: ZdrReceiptDto,
  keySet: ZdrPublicKeySetDto,
): Promise<boolean> {
  const matched = resolveMatchingPublicKey(receipt, keySet);
  if (matched === undefined) {
    return false;
  }
  try {
    const rawKey = decodeBase64Url(matched.keyEntry.publicKeyBase64Url);
    if (rawKey.length !== 32) {
      return false;
    }
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      "raw",
      rawKey.buffer.slice(rawKey.byteOffset, rawKey.byteOffset + rawKey.byteLength) as ArrayBuffer,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const sigBytes = decodeBase64Url(receipt.signature);
    const dataBytes = textEncoder.encode(matched.payload);
    return await globalThis.crypto.subtle.verify(
      "Ed25519",
      cryptoKey,
      sigBytes.buffer.slice(
        sigBytes.byteOffset,
        sigBytes.byteOffset + sigBytes.byteLength,
      ) as ArrayBuffer,
      dataBytes,
    );
  } catch {
    return false;
  }
}
