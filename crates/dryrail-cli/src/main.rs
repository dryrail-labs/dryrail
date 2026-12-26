//! Binary entrypoint for the unified `dryrail` CLI.

use std::process::ExitCode;
use std::time::Duration;

fn main() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed building tokio runtime");

    let exit_code = runtime.block_on(dryrail_cli::run_cli());
    // `tokio::io::stdin()` uses a blocking pool thread that remains parked in `read(0)`
    // if the wrapped child exits while parent stdin stays open. Bound shutdown so
    // telemetry flushes complete via `block_on` without hanging on stdin.
    runtime.shutdown_timeout(Duration::from_millis(100));
    exit_code
}
