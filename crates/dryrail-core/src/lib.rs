//! Pure domain and security engine for `DryRail`.
//!
//! This crate intentionally avoids async runtimes, networking, and filesystem
//! I/O so it can power the local `dryrail` CLI/proxy, future CI replay runners,
//! and multi-target bindings (`PyO3` / `WASM` / `N-API`) from a single source
//! of truth.

pub mod cassette;
pub mod mcp;
pub mod policy;
pub mod presets;
pub mod redact;
pub mod replay;
pub mod telemetry;
pub mod zdr;

use thiserror::Error;

/// Top-level error type returned by `dryrail-core` pure operations.
#[derive(Debug, Error)]
pub enum CoreError {
    #[error("invalid JSON-RPC 2.0 envelope: {0}")]
    InvalidJsonRpc(String),

    #[error("invalid policy configuration: {0}")]
    InvalidPolicy(String),

    #[error("invalid cassette v1 document: {0}")]
    InvalidCassette(String),

    #[error("invalid regex pattern in redaction rule '{rule_id}': {message}")]
    InvalidRedactionPattern { rule_id: String, message: String },

    #[error("cryptographic verification or sealing error: {0}")]
    Crypto(String),

    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
}

pub type CoreResult<T> = Result<T, CoreError>;
