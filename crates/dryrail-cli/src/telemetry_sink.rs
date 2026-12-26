//! Non-blocking bounded telemetry sink for `DryRail` Trace (`@bridgetrace/edge-rum`),
//! OpenTelemetry OTLP/HTTP, and local JSONL audit logs.
//!
//! Uses a bounded `mpsc` channel with `try_send` drop-on-full semantics so slow
//! networks or offline collectors never block the wrapped MCP agent.

use dryrail_core::telemetry::{AgenticRumEvent, RumIngestBatch};
use opentelemetry::KeyValue;
use opentelemetry::trace::{Span as _, Tracer as _, TracerProvider as _};
use opentelemetry_otlp::{SpanExporter, WithExportConfig};
use opentelemetry_sdk::Resource;
use opentelemetry_sdk::trace::SdkTracerProvider;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;
use tracing::{debug, warn};

const CHANNEL_CAPACITY: usize = 1024;
const FLUSH_BATCH_SIZE: usize = 32;
const FLUSH_INTERVAL: Duration = Duration::from_millis(500);

/// Telemetry sink configuration built from CLI flags.
#[derive(Debug, Clone, Default)]
pub struct TelemetryConfig {
    pub trace_endpoint: Option<String>,
    pub trace_key: Option<String>,
    pub otlp_endpoint: Option<String>,
    pub audit_log_path: Option<PathBuf>,
    pub service_name: String,
}

/// Structured audit record written to `--audit-log` (contains zero raw payloads/secrets).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditRecord {
    pub timestamp_ms: u64,
    pub server: String,
    pub tool_name: String,
    pub action: String,
    pub duration_ms: u64,
    pub secret_matches: usize,
    pub pii_matches: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
}

/// Event pushed into the non-blocking telemetry channel.
#[derive(Debug, Clone)]
pub enum TelemetryItem {
    Rum(AgenticRumEvent),
    Audit(AuditRecord),
}

/// Non-blocking cloneable sender handle used by MCP proxy tasks.
#[derive(Clone)]
pub struct TelemetrySender {
    tx: Option<mpsc::Sender<TelemetryItem>>,
    dropped_count: Arc<AtomicU64>,
}

impl TelemetrySender {
    pub fn disabled() -> Self {
        Self {
            tx: None,
            dropped_count: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn emit_rum(&self, event: AgenticRumEvent) {
        self.try_send(TelemetryItem::Rum(event));
    }

    pub fn emit_audit(&self, record: AuditRecord) {
        self.try_send(TelemetryItem::Audit(record));
    }

    pub fn dropped_events(&self) -> u64 {
        self.dropped_count.load(Ordering::Relaxed)
    }

    fn try_send(&self, item: TelemetryItem) {
        let Some(ref tx) = self.tx else {
            return;
        };
        if tx.try_send(item).is_err() {
            self.dropped_count.fetch_add(1, Ordering::Relaxed);
        }
    }
}

/// Handle owning the background telemetry worker for graceful shutdown flushing.
pub struct TelemetryWorker {
    sender: TelemetrySender,
    join_handle: Option<tokio::task::JoinHandle<()>>,
}

impl TelemetryWorker {
    pub fn spawn(config: TelemetryConfig) -> Self {
        let has_any_sink = config.trace_endpoint.is_some()
            || config.otlp_endpoint.is_some()
            || config.audit_log_path.is_some();

        if !has_any_sink {
            return Self {
                sender: TelemetrySender::disabled(),
                join_handle: None,
            };
        }

        let (tx, rx) = mpsc::channel(CHANNEL_CAPACITY);
        let sender = TelemetrySender {
            tx: Some(tx),
            dropped_count: Arc::new(AtomicU64::new(0)),
        };
        let join_handle = tokio::spawn(run_worker(config, rx));

        Self {
            sender,
            join_handle: Some(join_handle),
        }
    }

    pub fn sender(&self) -> TelemetrySender {
        self.sender.clone()
    }

    /// Drops the local sender and waits briefly for queued batches to flush.
    pub async fn shutdown(mut self) {
        drop(self.sender);
        if let Some(handle) = self.join_handle.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
        }
    }
}

async fn run_worker(config: TelemetryConfig, mut rx: mpsc::Receiver<TelemetryItem>) {
    let mut client_builder = reqwest::Client::builder().timeout(Duration::from_secs(5));
    if config.trace_endpoint.as_deref().is_some_and(|u| {
        let lower = u.to_ascii_lowercase();
        lower.starts_with("http://127.0.0.1")
            || lower.starts_with("http://localhost")
            || lower.starts_with("http://[::1]")
    }) {
        client_builder = client_builder.no_proxy();
    }
    let http_client = client_builder.build().ok();

    let otlp_provider = config
        .otlp_endpoint
        .as_deref()
        .and_then(|endpoint| init_otlp_provider(endpoint, &config.service_name));

    let mut audit_file = match config.audit_log_path {
        Some(ref path) => tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .await
            .map_err(|err| warn!(error = %err, path = %path.display(), "failed opening audit log"))
            .ok(),
        None => None,
    };

    let mut rum_buffer: Vec<AgenticRumEvent> = Vec::with_capacity(FLUSH_BATCH_SIZE);
    let mut ticker = tokio::time::interval(FLUSH_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            maybe_item = rx.recv() => {
                match maybe_item {
                    Some(TelemetryItem::Rum(ev)) => {
                        if let Some(ref provider) = otlp_provider {
                            emit_otlp_span(provider, &ev);
                        }
                        rum_buffer.push(ev);
                        if rum_buffer.len() >= FLUSH_BATCH_SIZE {
                            flush_rum_batch(http_client.as_ref(), &config, &mut rum_buffer).await;
                        }
                    }
                    Some(TelemetryItem::Audit(record)) => {
                        if let Some(ref mut file) = audit_file
                            && let Ok(line) = serde_json::to_string(&record)
                        {
                            let _ = file.write_all(line.as_bytes()).await;
                            let _ = file.write_all(b"\n").await;
                        }
                    }
                    None => {
                        flush_rum_batch(http_client.as_ref(), &config, &mut rum_buffer).await;
                        if let Some(ref mut file) = audit_file {
                            let _ = file.flush().await;
                        }
                        if let Some(provider) = otlp_provider {
                            let _ = provider.force_flush();
                            let _ = provider.shutdown();
                        }
                        break;
                    }
                }
            }
            _ = ticker.tick() => {
                if !rum_buffer.is_empty() {
                    flush_rum_batch(http_client.as_ref(), &config, &mut rum_buffer).await;
                }
                if let Some(ref mut file) = audit_file {
                    let _ = file.flush().await;
                }
            }
        }
    }
}

async fn flush_rum_batch(
    http_client: Option<&reqwest::Client>,
    config: &TelemetryConfig,
    buffer: &mut Vec<AgenticRumEvent>,
) {
    if buffer.is_empty() {
        return;
    }

    let events = std::mem::take(buffer);
    let Some(endpoint) = config.trace_endpoint.as_deref() else {
        return;
    };
    let Some(client) = http_client else {
        return;
    };

    let batch = RumIngestBatch {
        project_key: config.trace_key.clone(),
        events,
    };

    let mut req = client.post(endpoint).json(&batch);
    if let Some(ref key) = config.trace_key {
        req = req
            .header("x-dryrail-key", key)
            .header("x-bridgetrace-key", key);
    }

    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            debug!(status = %resp.status(), "flushed Agentic RUM batch");
        }
        Ok(resp) => {
            warn!(status = %resp.status(), "DryRail Trace endpoint rejected RUM batch");
        }
        Err(err) => {
            warn!(error = %err, "failed sending Agentic RUM batch (fail-open)");
        }
    }
}

fn init_otlp_provider(endpoint: &str, service_name: &str) -> Option<SdkTracerProvider> {
    let exporter = match SpanExporter::builder()
        .with_http()
        .with_endpoint(endpoint)
        .build()
    {
        Ok(exp) => exp,
        Err(err) => {
            warn!(error = %err, "failed initializing OTLP HTTP span exporter");
            return None;
        }
    };

    let resource = Resource::builder()
        .with_service_name(service_name.to_owned())
        .build();

    Some(
        SdkTracerProvider::builder()
            .with_resource(resource)
            .with_batch_exporter(exporter)
            .build(),
    )
}

fn emit_otlp_span(provider: &SdkTracerProvider, ev: &AgenticRumEvent) {
    let tracer = provider.tracer("dryrail-wrap");
    let mut span = tracer.start(format!("mcp.tools.call.{}", ev.tool_name));
    span.set_attribute(KeyValue::new("dryrail.event_id", ev.event_id.clone()));
    span.set_attribute(KeyValue::new("dryrail.session_id", ev.session_id.clone()));
    span.set_attribute(KeyValue::new("mcp.tool.name", ev.tool_name.clone()));
    span.set_attribute(KeyValue::new(
        "dryrail.duration_ms",
        i64::try_from(ev.duration_ms).unwrap_or(i64::MAX),
    ));
    span.end();
}
