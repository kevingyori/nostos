//! Opt-in phase timing for diagnosing where a command spends its time.
//!
//! Enable with `NOSTOS_TRACE=1`; every line goes to stderr so stdout stays
//! machine-readable. Disabled by default, so normal runs are unaffected.

use std::time::Instant;

pub fn enabled() -> bool {
    match std::env::var("NOSTOS_TRACE") {
        Ok(value) => !value.is_empty() && value != "0",
        Err(_) => false,
    }
}

pub fn line(message: &str) {
    if enabled() {
        eprintln!("nostos-trace: {message}");
    }
}

/// Prints the time since `mark` under `name`, then resets `mark`.
pub fn phase(mark: &mut Instant, name: &str) {
    if enabled() {
        let now = Instant::now();
        line(&format!(
            "{name:<16} {:>8.2} ms",
            now.duration_since(*mark).as_secs_f64() * 1000.0
        ));
        *mark = now;
    }
}
