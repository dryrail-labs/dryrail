//! Offline `Ed25519` ZDR receipt verification compatible with `@dryrail/sdk`
//! (`/.well-known/dryrail-zdr-keys.json`) and optional `AES-256-GCM` ephemeral
//! payload sealing with explicit `Zeroize` key hygiene.

use crate::{CoreError, CoreResult};
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, Generate, Key, KeyInit, Payload},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey, pkcs8::DecodePublicKey};
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

/// `BranchWire` ZDR cryptographic purge receipt (`ZdrReceiptDto` wire shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZdrReceipt {
    pub id: String,
    pub tenant_id: String,
    pub branch_id: String,
    pub plan_hash: String,
    pub retention_mode: String,
    pub step_count: u64,
    pub final_status: String,
    pub dek_key_id: String,
    pub crypto_shredded: bool,
    pub ciphertext_rows_deleted: u64,
    pub purged_at: u64,
    pub public_key_id: String,
    pub signature_algorithm: String,
    pub signature_payload: String,
    pub signature: String,
}

/// Public key entry published at `/.well-known/dryrail-zdr-keys.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZdrPublicKeyEntry {
    pub public_key_id: String,
    pub algorithm: String,
    #[serde(default)]
    pub public_key_pem: String,
    #[serde(default)]
    pub public_key_base64_url: String,
}

/// Public key set published by `BranchWire` / `DryRail` Gateway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZdrPublicKeySet {
    pub keys: Vec<ZdrPublicKeyEntry>,
}

/// Builds the exact v1 canonical signing payload verified by `@branchwire/sdk`.
pub fn build_canonical_receipt_payload(receipt: &ZdrReceipt) -> Option<String> {
    let string_fields = [
        &receipt.id,
        &receipt.tenant_id,
        &receipt.branch_id,
        &receipt.plan_hash,
        &receipt.retention_mode,
        &receipt.final_status,
        &receipt.dek_key_id,
    ];
    for field in string_fields {
        if field.contains('|') {
            return None;
        }
    }

    Some(format!(
        "v1|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        receipt.id,
        receipt.tenant_id,
        receipt.branch_id,
        receipt.plan_hash,
        receipt.retention_mode,
        receipt.step_count,
        receipt.final_status,
        receipt.dek_key_id,
        receipt.crypto_shredded,
        receipt.ciphertext_rows_deleted,
        receipt.purged_at
    ))
}

/// Verifies an `Ed25519`-signed `BranchWire` `ZdrReceipt` offline against a `ZdrPublicKeySet`.
pub fn verify_zdr_receipt(receipt: &ZdrReceipt, key_set: &ZdrPublicKeySet) -> bool {
    if receipt.signature_algorithm != "Ed25519"
        || !receipt.crypto_shredded
        || receipt.signature.is_empty()
    {
        return false;
    }

    let Some(expected_payload) = build_canonical_receipt_payload(receipt) else {
        return false;
    };
    if receipt.signature_payload != expected_payload {
        return false;
    }

    let Some(key_entry) = key_set
        .keys
        .iter()
        .find(|k| k.public_key_id == receipt.public_key_id && k.algorithm == "Ed25519")
    else {
        return false;
    };

    let Ok(verifying_key) = parse_verifying_key(key_entry) else {
        return false;
    };

    let Ok(sig_bytes) = URL_SAFE_NO_PAD.decode(&receipt.signature) else {
        return false;
    };
    let Ok(sig_array): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return false;
    };
    let signature = Signature::from_bytes(&sig_array);

    verifying_key
        .verify_strict(expected_payload.as_bytes(), &signature)
        .is_ok()
}

fn parse_verifying_key(entry: &ZdrPublicKeyEntry) -> CoreResult<VerifyingKey> {
    let pem = entry.public_key_pem.trim();
    if !pem.is_empty() {
        return VerifyingKey::from_public_key_pem(pem)
            .map_err(|err| CoreError::Crypto(format!("invalid Ed25519 PEM key: {err}")));
    }

    let raw = URL_SAFE_NO_PAD
        .decode(entry.public_key_base64_url.trim())
        .map_err(|err| CoreError::Crypto(format!("invalid base64url public key: {err}")))?;
    let key_bytes: [u8; 32] = raw
        .try_into()
        .map_err(|_| CoreError::Crypto("Ed25519 raw public key must be 32 bytes".to_owned()))?;
    VerifyingKey::from_bytes(&key_bytes)
        .map_err(|err| CoreError::Crypto(format!("invalid Ed25519 public key bytes: {err}")))
}

/// Local `Ed25519` receipt signer for edge-side proxy attestations and tests.
pub struct ZdrReceiptSigner {
    public_key_id: String,
    signing_key: SigningKey,
}

impl ZdrReceiptSigner {
    pub fn generate(public_key_id: impl Into<String>) -> Self {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).expect("OS CSPRNG must be available");
        let signing_key = SigningKey::from_bytes(&seed);
        seed.zeroize();
        Self {
            public_key_id: public_key_id.into(),
            signing_key,
        }
    }

    pub fn from_seed_bytes(public_key_id: impl Into<String>, seed: &[u8; 32]) -> Self {
        Self {
            public_key_id: public_key_id.into(),
            signing_key: SigningKey::from_bytes(seed),
        }
    }

    pub fn public_key_entry(&self) -> ZdrPublicKeyEntry {
        let raw = self.signing_key.verifying_key().to_bytes();
        ZdrPublicKeyEntry {
            public_key_id: self.public_key_id.clone(),
            algorithm: "Ed25519".to_owned(),
            public_key_pem: String::new(),
            public_key_base64_url: URL_SAFE_NO_PAD.encode(raw),
        }
    }

    pub fn sign_receipt(&self, mut receipt: ZdrReceipt) -> CoreResult<ZdrReceipt> {
        receipt.public_key_id.clone_from(&self.public_key_id);
        "Ed25519".clone_into(&mut receipt.signature_algorithm);
        let payload = build_canonical_receipt_payload(&receipt).ok_or_else(|| {
            CoreError::Crypto("receipt fields must not contain '|' separator".to_owned())
        })?;
        let signature: Signature = self.signing_key.sign(payload.as_bytes());
        receipt.signature_payload = payload;
        receipt.signature = URL_SAFE_NO_PAD.encode(signature.to_bytes());
        Ok(receipt)
    }
}

/// Ephemeral `AES-256-GCM` payload sealer with automatic key wiping on drop.
pub struct EphemeralPayloadSealer {
    key_bytes: [u8; 32],
}

impl Drop for EphemeralPayloadSealer {
    fn drop(&mut self) {
        self.key_bytes.zeroize();
    }
}

impl EphemeralPayloadSealer {
    pub fn generate() -> Self {
        let key = Key::<Aes256Gcm>::generate();
        let mut key_bytes = [0u8; 32];
        key_bytes.copy_from_slice(key.as_slice());
        Self { key_bytes }
    }

    /// Seals plaintext with AAD, returning `(nonce_12_bytes, ciphertext)`.
    pub fn seal(&self, plaintext: &[u8], aad: &[u8]) -> CoreResult<([u8; 12], Vec<u8>)> {
        let key = Key::<Aes256Gcm>::try_from(self.key_bytes.as_slice())
            .map_err(|err| CoreError::Crypto(format!("invalid AES-256 key: {err}")))?;
        let cipher = Aes256Gcm::new(&key);
        let nonce = Nonce::generate();
        let mut nonce_bytes = [0u8; 12];
        nonce_bytes.copy_from_slice(nonce.as_slice());

        let ciphertext = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad,
                },
            )
            .map_err(|err| CoreError::Crypto(format!("AES-256-GCM seal failed: {err}")))?;
        Ok((nonce_bytes, ciphertext))
    }

    /// Opens ciphertext previously sealed with matching AAD.
    pub fn open(
        &self,
        nonce_bytes: &[u8; 12],
        ciphertext: &[u8],
        aad: &[u8],
    ) -> CoreResult<Vec<u8>> {
        let key = Key::<Aes256Gcm>::try_from(self.key_bytes.as_slice())
            .map_err(|err| CoreError::Crypto(format!("invalid AES-256 key: {err}")))?;
        let cipher = Aes256Gcm::new(&key);
        let nonce = Nonce::try_from(nonce_bytes.as_slice())
            .map_err(|err| CoreError::Crypto(format!("invalid AES-256 nonce: {err}")))?;

        cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: ciphertext,
                    aad,
                },
            )
            .map_err(|err| CoreError::Crypto(format!("AES-256-GCM open failed: {err}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_and_verifies_branchwire_compatible_zdr_receipt() {
        let signer = ZdrReceiptSigner::generate("zdr_key_2026_12");
        let receipt = ZdrReceipt {
            id: "zdr_01JXYZ".to_owned(),
            tenant_id: "tenant_acme".to_owned(),
            branch_id: "br_01JABC".to_owned(),
            plan_hash: "deadbeefcafebabe".to_owned(),
            retention_mode: "ephemeral".to_owned(),
            step_count: 3,
            final_status: "committed".to_owned(),
            dek_key_id: "dek_01".to_owned(),
            crypto_shredded: true,
            ciphertext_rows_deleted: 4,
            purged_at: 1_796_256_000_000,
            public_key_id: String::new(),
            signature_algorithm: String::new(),
            signature_payload: String::new(),
            signature: String::new(),
        };

        let attested = signer.sign_receipt(receipt).expect("sign ok");
        let key_set = ZdrPublicKeySet {
            keys: vec![signer.public_key_entry()],
        };
        assert!(verify_zdr_receipt(&attested, &key_set));

        let mut tampered = attested.clone();
        tampered.step_count = 99;
        assert!(!verify_zdr_receipt(&tampered, &key_set));
    }

    #[test]
    fn seals_and_opens_ephemeral_payload_with_aad() {
        let sealer = EphemeralPayloadSealer::generate();
        let (nonce, ciphertext) = sealer
            .seal(b"sensitive tool args", b"br_01JABC")
            .expect("seal ok");
        let opened = sealer
            .open(&nonce, &ciphertext, b"br_01JABC")
            .expect("open ok");
        assert_eq!(opened, b"sensitive tool args");

        assert!(sealer.open(&nonce, &ciphertext, b"wrong_branch").is_err());
    }
}
