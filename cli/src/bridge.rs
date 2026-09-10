use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::protocol::{
    instance_id, parse_activation_result, parse_command_result, parse_hello_result, parse_snapshot,
    request_id, CommandResult, HelloResult, ProtocolError, Snapshot, PROTOCOL_VERSION,
};
use crate::{CliError, Result};

const CONNECT_RETRY_MS: u64 = 50;
const HELLO_GRACE_MS: u64 = 250;
const MAX_JSON_LINE_BYTES: usize = 8 * 1024 * 1024;
const READ_CHUNK_BYTES: usize = 64 * 1024;

pub struct ConnectedSnapshot {
    pub raw: Value,
    pub parsed: Snapshot,
}

pub struct Bridge {
    connection: HostConnection,
    snapshot: Option<ConnectedSnapshot>,
    version: u32,
}

impl Bridge {
    pub fn connect(path: &Path, timeout: Duration) -> Result<Bridge> {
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
                        return Err(CliError::new(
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
            version: 0,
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
        Ok(bridge)
    }

    /// Waits for the app's `hello-result`. An app that never answers is
    /// speaking version 0 and only replies to `cli-hello`.
    fn negotiate(&mut self, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + hello_grace(timeout);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(value)) => {
                    if let Some(result) = parse_hello_result(&value) {
                        if result.ok {
                            self.version = result.version.unwrap_or(0);
                            return Ok(());
                        }
                        return Err(hello_failed(&result));
                    }
                    if let Some(parsed) = parse_snapshot(&value) {
                        self.snapshot = Some(ConnectedSnapshot { raw: value, parsed });
                    }
                }
                Ok(Incoming::Error(error)) => return Err(CliError::new(error)),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return Err(app_disconnected()),
            }
        }
        self.connection
            .send(&serde_json::json!({ "type": "cli-hello" }))?;
        Ok(())
    }

    pub fn wait_for_snapshot(&mut self, timeout: Duration) -> Result<&ConnectedSnapshot> {
        let deadline = Instant::now() + timeout;
        while self.snapshot.is_none() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(chrome_not_connected());
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(value)) => {
                    if let Some(parsed) = parse_snapshot(&value) {
                        self.snapshot = Some(ConnectedSnapshot { raw: value, parsed });
                    }
                }
                Ok(Incoming::Error(error)) => return Err(CliError::new(error)),
                Err(RecvTimeoutError::Timeout) => return Err(chrome_not_connected()),
                Err(RecvTimeoutError::Disconnected) => return Err(app_disconnected()),
            }
        }
        Ok(self.snapshot.as_ref().expect("snapshot was just set"))
    }

    pub fn activate(&mut self, tab_id: i64, timeout: Duration) -> Result<()> {
        let source_id = self
            .snapshot
            .as_ref()
            .and_then(|snapshot| snapshot.parsed.source_id.clone());
        match source_id {
            Some(source_id) if self.version >= PROTOCOL_VERSION => {
                self.activate_versioned(&source_id, tab_id, timeout)
            }
            // A version 0 app, or a snapshot without a sourceId, only
            // understands the legacy activation exchange.
            _ => self.activate_legacy(tab_id, timeout),
        }
    }

    /// Version 1: the result is a `command-result` matched by `requestId`.
    fn activate_versioned(&mut self, source_id: &str, tab_id: i64, timeout: Duration) -> Result<()> {
        let request_id = request_id();
        let deadline = Instant::now() + timeout;
        self.connection.send(&serde_json::json!({
            "type": "activate-tab",
            "requestId": request_id,
            "sourceId": source_id,
            "tabId": tab_id,
        }))?;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(outcome_unknown(
                    "Chrome did not answer the switch request before the timeout",
                ));
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(value)) => {
                    if let Some(parsed) = parse_snapshot(&value) {
                        self.snapshot = Some(ConnectedSnapshot { raw: value, parsed });
                        continue;
                    }
                    if let Some(result) = parse_command_result(&value) {
                        if result.request_id == request_id {
                            if result.ok {
                                return Ok(());
                            }
                            return Err(command_failed(&result));
                        }
                    }
                }
                Ok(Incoming::Error(error)) => return Err(CliError::new(error)),
                Err(RecvTimeoutError::Timeout) => {
                    return Err(outcome_unknown(
                        "Chrome did not answer the switch request before the timeout",
                    ));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(outcome_unknown(
                        "The Nostos app disconnected after the switch was sent",
                    ));
                }
            }
        }
    }

    /// Version 0: the app broadcasts an `activation-result` for the tab.
    fn activate_legacy(&mut self, tab_id: i64, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        self.connection
            .send(&serde_json::json!({ "type": "activate-tab", "tabId": tab_id }))?;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(no_answer());
            }
            match self.connection.messages.recv_timeout(remaining) {
                Ok(Incoming::Message(value)) => {
                    if let Some(result) = parse_activation_result(&value) {
                        if result.tab_id == tab_id {
                            if result.ok {
                                return Ok(());
                            }
                            return Err(CliError::new(format!(
                                "Chrome could not switch tabs: {}",
                                result
                                    .error
                                    .unwrap_or_else(|| "unknown error".to_string())
                            )));
                        }
                    }
                }
                Ok(Incoming::Error(error)) => return Err(CliError::new(error)),
                Err(RecvTimeoutError::Timeout) => return Err(no_answer()),
                Err(RecvTimeoutError::Disconnected) => return Err(app_disconnected()),
            }
        }
    }
}

enum Incoming {
    Message(Value),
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
            if let Some(offset) = self.buffer[self.search_from..]
                .iter()
                .position(|byte| *byte == b'\n')
            {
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
                Ok(Some(line)) => match serde_json::from_str::<Value>(&line) {
                    Ok(value) => Incoming::Message(value),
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

/// The app only gets a short window to answer the hello before the CLI
/// downgrades, and never more than a quarter of the command timeout.
fn hello_grace(timeout: Duration) -> Duration {
    let quarter = timeout / 4;
    let maximum = Duration::from_millis(HELLO_GRACE_MS);
    if quarter > maximum {
        maximum
    } else {
        quarter
    }
}

fn hello_failed(result: &HelloResult) -> CliError {
    match &result.error {
        Some(error) => CliError::new(format!(
            "Nostos could not negotiate a protocol version: {}",
            describe_error(error)
        )),
        None => CliError::new("Nostos could not negotiate a protocol version."),
    }
}

fn command_failed(result: &CommandResult) -> CliError {
    match &result.error {
        Some(error) => CliError::new(format!(
            "Chrome could not switch tabs: {}",
            describe_error(error)
        )),
        None => CliError::new("Chrome could not switch tabs: unknown error"),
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
    CliError::new(
        "Chrome is not connected. Open Chrome with the Nostos extension, then try again.",
    )
}

fn app_disconnected() -> CliError {
    CliError::new("The Nostos app closed the connection.")
}

fn no_answer() -> CliError {
    CliError::new("Chrome did not answer the switch request. Is the extension still running?")
}

fn outcome_unknown(reason: &str) -> CliError {
    CliError::new(format!("{reason}; outcome unknown. Do not retry."))
}
