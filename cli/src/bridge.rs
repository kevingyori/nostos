use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::protocol::{
    instance_id, parse_message, request_id, CommandResult, HelloResult, Message, ProtocolError,
    Snapshot, PROTOCOL_VERSION,
};
use crate::trace;
use crate::{CliError, Result};

const CONNECT_RETRY_MS: u64 = 50;
const MAX_JSON_LINE_BYTES: usize = 8 * 1024 * 1024;
const READ_CHUNK_BYTES: usize = 64 * 1024;
const DEFAULT_REFRESH_TIMEOUT_MS: u64 = 1_500;

/// A snapshot plus the JSON line it arrived on. The line is kept so commands
/// that echo the document (`list --json`) can rebuild it on demand; most
/// commands only ever touch `parsed`.
pub struct ConnectedSnapshot {
    pub line: String,
    pub parsed: Snapshot,
}

/// A completed command round trip. Protocol-level failures (timeout,
/// disconnect, handshake errors) are `Err`; a well-formed result that reports
/// `ok: false` is still `Ok` so callers can print it and exit nonzero.
pub struct CommandOutcome {
    pub raw: Value,
    pub parsed: CommandResult,
}

pub struct Bridge {
    connection: HostConnection,
    snapshot: Option<ConnectedSnapshot>,
    hello: Option<HelloResult>,
}

impl Bridge {
    pub fn connect(path: &Path, timeout: Duration) -> Result<Bridge> {
        let mut mark = Instant::now();
        let deadline = Instant::now() + timeout;
        let stream = loop {
            match UnixStream::connect(path) {
                Ok(stream) => break stream,
                Err(error) => {
                    let retryable = matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound
                            | std::io::ErrorKind::ConnectionRefused
                    );
                    if !retryable {
                        return Err(CliError::new(format!(
                            "Could not connect to {}: {error}",
                            path.display()
                        )));
                    }
                    if Instant::now() >= deadline {
                        return Err(CliError::coded(
                            "app-not-running",
                            "Nostos is not running. Open the Nostos app and try again.",
                        ));
                    }
                    thread::sleep(Duration::from_millis(CONNECT_RETRY_MS));
                }
            }
        };

        let mut bridge = Bridge {
            connection: spawn_reader(stream),
            snapshot: None,
            hello: None,
        };
        bridge.connection.send(&serde_json::json!({
            "type": "hello",
            "role": "cli",
            "protocol": { "min": PROTOCOL_VERSION, "max": PROTOCOL_VERSION },
            "client": {
                "name": "nostos-cli",
                "version": env!("CARGO_PKG_VERSION"),
                "instanceId": instance_id(),
            },
            "receive": ["tabs-snapshot"],
        }))?;
        bridge.negotiate(timeout)?;
        trace::phase(&mut mark, "connect+hello");
        Ok(bridge)
    }

    /// Waits for the app's `hello-result` on the normal command timeout. The
    /// app must answer the handshake; there is no fallback for an app that
    /// does not.
    fn negotiate(&mut self, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(handshake_timeout());
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(Message::HelloResult(result))) => {
                    if result.ok {
                        self.hello = Some(result);
                        return Ok(());
                    }
                    return Err(hello_failed(&result));
                }
                Ok(Incoming::Message(Message::Snapshot { line, parsed })) => {
                    self.snapshot = Some(ConnectedSnapshot { line, parsed });
                }
                Ok(Incoming::Message(_)) => {}
                Ok(Incoming::Error(error)) => return Err(CliError::new(error)),
                Err(RecvTimeoutError::Timeout) => return Err(handshake_timeout()),
                Err(RecvTimeoutError::Disconnected) => return Err(app_disconnected()),
            }
        }
    }

    /// The negotiated hello-result, including the connected source's identity
    /// when one is attached.
    pub fn hello(&self) -> Option<&HelloResult> {
        self.hello.as_ref()
    }

    pub fn wait_for_snapshot(&mut self, timeout: Duration) -> Result<&ConnectedSnapshot> {
        let mut mark = Instant::now();
        let deadline = Instant::now() + timeout;
        while self.snapshot.is_none() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(chrome_not_connected());
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(Message::Snapshot { line, parsed })) => {
                    self.snapshot = Some(ConnectedSnapshot { line, parsed });
                }
                Ok(Incoming::Message(_)) => {}
                Ok(Incoming::Error(error)) => return Err(CliError::new(error)),
                Err(RecvTimeoutError::Timeout) => return Err(chrome_not_connected()),
                Err(RecvTimeoutError::Disconnected) => return Err(app_disconnected()),
            }
        }
        trace::phase(&mut mark, "snapshot");
        trace_snapshot(self.snapshot.as_ref().expect("snapshot was just set"));
        Ok(self.snapshot.as_ref().expect("snapshot was just set"))
    }

    /// Moves the snapshot out of the bridge, for commands that consume it and
    /// never issue another command (`list --json`).
    pub fn take_snapshot(&mut self, timeout: Duration) -> Result<ConnectedSnapshot> {
        self.wait_for_snapshot(timeout)?;
        Ok(self.snapshot.take().expect("snapshot was just set"))
    }

    /// Sends one command envelope and waits for the correlated result.
    /// `fields` is merged into the command object after `type`, `requestId`,
    /// and `sourceId`.
    pub fn run_command(
        &mut self,
        command: &str,
        fields: Value,
        timeout: Duration,
    ) -> Result<CommandOutcome> {
        let source_id = self
            .snapshot
            .as_ref()
            .and_then(|snapshot| snapshot.parsed.source_id.clone())
            .ok_or_else(|| {
                CliError::new(
                    "The Nostos app sent a snapshot without a source id. \
                     Open or update the Nostos app and try again.",
                )
            })?;
        let resolved_revision = self
            .snapshot
            .as_ref()
            .map(|snapshot| snapshot.parsed.revision)
            .unwrap_or(0);
        let request_id = request_id();
        let mut message = serde_json::json!({
            "type": command,
            "requestId": request_id,
            "sourceId": source_id,
        });
        if let (Value::Object(object), Value::Object(fields)) = (&mut message, fields) {
            for (key, value) in fields {
                object.insert(key, value);
            }
        }
        let mut mark = Instant::now();
        self.connection.send(&message)?;
        trace::phase(&mut mark, "command-send");
        let result_at;

        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(outcome_unknown(&format!(
                    "Chrome did not answer the {command} request before the timeout"
                )));
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(Message::Snapshot { line, parsed })) => {
                    self.snapshot = Some(ConnectedSnapshot { line, parsed });
                    trace_snapshot(self.snapshot.as_ref().expect("snapshot was just set"));
                }
                Ok(Incoming::Message(Message::CommandResult { raw, parsed })) => {
                    if parsed.request_id == request_id {
                        trace::phase(&mut mark, "command-result");
                        result_at = wall_millis();
                        let outcome = CommandOutcome { raw, parsed };
                        if trace::enabled() {
                            if let Some(timings) =
                                outcome.raw.get("result").and_then(|value| value.get("timings"))
                            {
                                trace::line(&format!("extension timings {timings}"));
                            }
                        }
                        // Give the next command in a script a fresh state
                        // to resolve against. Activation is excluded to
                        // keep the switching path fast.
                        if outcome.parsed.ok && command != "activate-tab" {
                            self.wait_for_refresh(&source_id, resolved_revision, refresh_timeout());
                            trace::phase(&mut mark, "refresh");
                            if trace::enabled() {
                                let revision = self
                                    .snapshot
                                    .as_ref()
                                    .map(|snapshot| snapshot.parsed.revision)
                                    .unwrap_or(0);
                                let generated = self
                                    .snapshot
                                    .as_ref()
                                    .map(|snapshot| snapshot.parsed.generated_at)
                                    .unwrap_or(0.0);
                                let snapshot_at = wall_millis();
                                trace::line(&format!(
                                    "refresh revision {resolved_revision} -> {revision}: extension build {:.1}ms, app+transport {:.1}ms, total {:.1}ms",
                                    generated - result_at,
                                    snapshot_at - generated,
                                    snapshot_at - result_at,
                                ));
                            }
                        }
                        return Ok(outcome);
                    }
                }
                Ok(Incoming::Message(_)) => {}
                Ok(Incoming::Error(error)) => return Err(CliError::new(error)),
                Err(RecvTimeoutError::Timeout) => {
                    return Err(outcome_unknown(&format!(
                        "Chrome did not answer the {command} request before the timeout"
                    )));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(outcome_unknown(&format!(
                        "The Nostos app disconnected after the {command} command was sent"
                    )));
                }
            }
        }
    }

    /// After a successful mutation, waits briefly for the snapshot the
    /// mutation triggers, so a script's next command resolves against state
    /// that includes this change. Best effort: the result is already known
    /// and is never turned into an error here.
    fn wait_for_refresh(&mut self, source_id: &str, revision: i64, timeout: Duration) {
        if self.has_newer_snapshot(source_id, revision) {
            return;
        }
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return;
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(Message::Snapshot { line, parsed })) => {
                    self.snapshot = Some(ConnectedSnapshot { line, parsed });
                    trace_snapshot(self.snapshot.as_ref().expect("snapshot was just set"));
                    if self.has_newer_snapshot(source_id, revision) {
                        return;
                    }
                }
                Ok(Incoming::Message(_)) => {}
                Ok(Incoming::Error(_)) => return,
                Err(RecvTimeoutError::Timeout) => return,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    fn has_newer_snapshot(&self, source_id: &str, revision: i64) -> bool {
        self.snapshot.as_ref().is_some_and(|snapshot| {
            snapshot.parsed.source_id.as_deref() == Some(source_id)
                && snapshot.parsed.revision > revision
        })
    }
}

fn refresh_timeout() -> Duration {
    std::env::var("NOSTOS_REFRESH_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|milliseconds| Duration::from_secs_f64(milliseconds / 1000.0))
        .unwrap_or(Duration::from_millis(DEFAULT_REFRESH_TIMEOUT_MS))
}

/// Messages are moved once per socket line, so the size difference between
/// the variants is not worth an extra heap allocation to flatten.
#[allow(clippy::large_enum_variant)]
enum Incoming {
    Message(Message),
    Error(String),
}

struct HostConnection {
    writer: UnixStream,
    messages: Receiver<Incoming>,
}

impl HostConnection {
    /// Writes one complete JSON line. All socket writes go through here, and
    /// the bridge owns this connection on a single thread, so lines never
    /// interleave.
    fn send(&mut self, message: &Value) -> Result<()> {
        let mut line = serde_json::to_string(message)
            .map_err(|error| CliError::new(format!("Could not encode a message: {error}")))?;
        line.push('\n');
        self.writer
            .write_all(line.as_bytes())
            .map_err(|_| app_disconnected())
    }
}

/// Decodes newline-delimited JSON without buffering unboundedly. Complete
/// lines are decoded as whole byte strings, so a multibyte character split
/// across reads is never corrupted; a newline byte cannot appear inside one.
struct LineReader {
    stream: UnixStream,
    buffer: Vec<u8>,
    /// Bytes before this index are known to contain no newline, so each byte
    /// is scanned at most once.
    search_from: usize,
}

impl LineReader {
    fn new(stream: UnixStream) -> LineReader {
        LineReader {
            stream,
            buffer: Vec::new(),
            search_from: 0,
        }
    }

    fn next_line(&mut self) -> std::result::Result<Option<String>, String> {
        loop {
            // memchr scans with SIMD (or SWAR fallbacks); the scalar iterator
            // position this replaced cost ~270us per 859KiB line on an M1.
            if let Some(offset) = memchr::memchr(b'\n', &self.buffer[self.search_from..]) {
                let newline = self.search_from + offset;
                if newline > MAX_JSON_LINE_BYTES {
                    return Err(line_too_long(newline));
                }
                let mut line: Vec<u8> = self.buffer.drain(..=newline).collect();
                self.search_from = 0;
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                if line.iter().all(|byte| byte.is_ascii_whitespace()) {
                    continue;
                }
                return String::from_utf8(line)
                    .map(Some)
                    .map_err(|_| "The Nostos host sent invalid UTF-8.".to_string());
            }
            self.search_from = self.buffer.len();
            if self.buffer.len() > MAX_JSON_LINE_BYTES {
                return Err(line_too_long(self.buffer.len()));
            }
            let mut chunk = [0u8; READ_CHUNK_BYTES];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Ok(None),
                Ok(read) => self.buffer.extend_from_slice(&chunk[..read]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    return Err(format!("Could not read from the Nostos socket: {error}"));
                }
            }
        }
    }
}

fn spawn_reader(stream: UnixStream) -> HostConnection {
    let writer = stream
        .try_clone()
        .expect("could not clone the Nostos socket");
    let (sender, messages) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = LineReader::new(stream);
        loop {
            let incoming = match reader.next_line() {
                Ok(Some(line)) => match parse_message(line) {
                    Ok(message) => Incoming::Message(message),
                    Err(error) => {
                        Incoming::Error(format!("The Nostos host sent invalid data: {error}"))
                    }
                },
                Ok(None) => break,
                Err(error) => {
                    let _ = sender.send(Incoming::Error(error));
                    break;
                }
            };
            if sender.send(incoming).is_err() {
                break;
            }
        }
    });
    HostConnection { writer, messages }
}

fn handshake_timeout() -> CliError {
    CliError::new(
        "Nostos did not answer the protocol handshake. \
         Open or update the Nostos app and try again.",
    )
}

fn hello_failed(result: &HelloResult) -> CliError {
    let guidance = "Open or update the Nostos app and try again.";
    match &result.error {
        Some(error) => CliError::new(format!(
            "Nostos could not negotiate a protocol version: {}. {guidance}",
            describe_error(error)
        )),
        None => CliError::new(format!(
            "Nostos could not negotiate a protocol version. {guidance}"
        )),
    }
}

fn describe_error(error: &ProtocolError) -> String {
    if error.code.is_empty() || error.message.contains(&error.code) {
        error.message.clone()
    } else {
        format!("{} ({})", error.message, error.code)
    }
}

fn line_too_long(bytes: usize) -> String {
    format!(
        "The Nostos host sent a line of {bytes} bytes; the maximum is {MAX_JSON_LINE_BYTES}."
    )
}

fn chrome_not_connected() -> CliError {
    CliError::coded(
        "source-disconnected",
        "Chrome is not connected. Open Chrome with the Nostos extension, then try again.",
    )
}

fn app_disconnected() -> CliError {
    CliError::new("The Nostos app closed the connection.")
}

/// Prints the extension's snapshot-build telemetry when tracing is on, so a
/// slow refresh can be attributed to Chrome queries, serialization, or the
/// app and transport that follow.
fn trace_snapshot(snapshot: &ConnectedSnapshot) {
    if !trace::enabled() {
        return;
    }
    let Some(timings) = &snapshot.parsed.timings else {
        return;
    };
    trace::line(&format!(
        "snapshot timings  query={:>5.0}ms serialize={:>5.0}ms total={:>5.0}ms",
        timings.query.unwrap_or(0.0),
        timings.serialize.unwrap_or(0.0),
        timings.total.unwrap_or(0.0),
    ));
}

/// Wall-clock milliseconds, to compare against snapshot `generatedAt` values.
fn wall_millis() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn outcome_unknown(reason: &str) -> CliError {
    CliError::coded(
        "outcome-unknown",
        format!("{reason}; outcome unknown. Do not retry."),
    )
}
