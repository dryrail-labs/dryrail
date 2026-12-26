import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  verifyZdrReceipt,
  verifyZdrReceiptAsync,
  type ZdrPublicKeySetDto,
  type ZdrReceiptDto,
} from "../src/index.js";

function createSignedTestReceipt(overrides: Partial<ZdrReceiptDto> = {}): {
  receipt: ZdrReceiptDto;
  keySet: ZdrPublicKeySetDto;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyId = "zdr-key-unit-1";
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const jwk = publicKey.export({ format: "jwk" });

  const base: Omit<ZdrReceiptDto, "signaturePayload" | "signature"> = {
    id: "zdr_sdk_1",
    tenantId: "default",
    branchId: "br_eph_sdk",
    planHash: "sha256:999abc",
    retentionMode: "ephemeral",
    stepCount: 3,
    finalStatus: "committed",
    decisionModelProvider: "ai-gateway",
    decisionModelZdrCompliant: true,
    dekKeyId: "dek_sdk_1",
    cryptoShredded: true,
    ciphertextRowsDeleted: true,
    purgedAt: 1_760_000_000_000,
    memoryPurgeConfirmed: true,
    signatureAlgorithm: "Ed25519",
    publicKeyId,
    createdAt: 1_760_000_000_000,
    ...overrides,
  };

  const payload = [
    "v1",
    base.id,
    base.tenantId,
    base.branchId,
    base.planHash,
    base.retentionMode,
    String(base.stepCount),
    base.finalStatus,
    base.dekKeyId,
    String(base.cryptoShredded),
    String(base.ciphertextRowsDeleted),
    String(base.purgedAt),
  ].join("|");

  const sig = nodeSign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");

  return {
    receipt: {
      ...base,
      signaturePayload: overrides.signaturePayload ?? payload,
      signature: overrides.signature ?? sig,
    },
    keySet: {
      keys: [
        {
          publicKeyId,
          algorithm: "Ed25519",
          publicKeyPem,
          publicKeyBase64Url: String(jwk.x),
          createdAt: 1_760_000_000_000,
          active: true,
        },
      ],
    },
  };
}

describe("SDK offline Ed25519 ZDR receipt verifier (F23)", () => {
  it("verifies authentic Ed25519 receipts both synchronously and via Web Crypto", async () => {
    const { receipt, keySet } = createSignedTestReceipt();
    expect(verifyZdrReceipt(receipt, keySet)).toBe(true);
    expect(await verifyZdrReceiptAsync(receipt, keySet)).toBe(true);

    // Also verifies via raw base64url JWK key when PEM is omitted
    const rawOnlyKeySet: ZdrPublicKeySetDto = {
      keys: keySet.keys.map((k) => ({ ...k, publicKeyPem: "" })),
    };
    expect(verifyZdrReceipt(receipt, rawOnlyKeySet)).toBe(true);
  });

  it("rejects single-character tampering on planHash, purgedAt, dekKeyId, signature, or unshredded receipts", async () => {
    const { receipt, keySet } = createSignedTestReceipt();

    const tamperedCases: ZdrReceiptDto[] = [
      { ...receipt, planHash: "sha256:999abd" },
      { ...receipt, purgedAt: receipt.purgedAt + 1 },
      { ...receipt, dekKeyId: "dek_sdk_2" },
      { ...receipt, finalStatus: "discarded" },
      { ...receipt, cryptoShredded: false },
      { ...receipt, publicKeyId: "wrong-key-id" },
      {
        ...receipt,
        signature: `${receipt.signature.startsWith("A") ? "B" : "A"}${receipt.signature.slice(1)}`,
      },
    ];

    for (const tampered of tamperedCases) {
      expect(verifyZdrReceipt(tampered, keySet)).toBe(false);
      expect(await verifyZdrReceiptAsync(tampered, keySet)).toBe(false);
    }
  });
});
