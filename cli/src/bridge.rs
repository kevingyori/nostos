use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::protocol::{parse_activation_result, parse_snapshot, Snapshot};
use crate::{CliError, Result};

const CONNECT_RETRY_MS: u64 = 50;

pub struct ConnectedSnapshot {
    pub raw: Value,
    pub parsed: Snapshot,
}

pub struct Bridge {
    connection: HostConnection,
    snapshot: Option<ConnectedSnapshot>,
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

        let mut connection = spawn_reader(stream);
        connection.send(&serde_json::json!({ "type": "cli-hello" }))?;
        Ok(Bridge {
            connection,
            snapshot: None,
        })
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
                Ok(Incoming::Invalid(error)) => return Err(invalid_data(&error)),
                Err(RecvTimeoutError::Timeout) => return Err(chrome_not_connected()),
                Err(RecvTimeoutError::Disconnected) => return Err(app_disconnected()),
            }
        }
        Ok(self.snapshot.as_ref().expect("snapshot was just set"))
    }

    pub fn activate(&mut self, tab_id: i64, timeout: Duration) -> Result<()> {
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
                Ok(Incoming::Invalid(error)) => return Err(invalid_data(&error)),
                Err(RecvTimeoutError::Timeout) => return Err(no_answer()),
                Err(RecvTimeoutError::Disconnected) => return Err(app_disconnected()),
            }
        }
    }
}

enum Incoming {
    Message(Value),
    Invalid(String),
}

struct HostConnection {
    writer: UnixStream,
    messages: Receiver<Incoming>,
}

impl HostConnection {
    fn send(&mut self, message: &Value) -> Result<()> {
        writeln!(self.writer, "{message}").map_err(|_| app_disconnected())
    }
}

fn spawn_reader(stream: UnixStream) -> HostConnection {
    let writer = stream
        .try_clone()
        .expect("could not clone the Nostos socket");
    let (sender, messages) = mpsc::channel();
    thread::spawn(move || {
        let reader = BufReader::new(stream);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            if line.is_empty() {
                continue;
            }
            let incoming = match serde_json::from_str::<Value>(&line) {
                Ok(value) => Incoming::Message(value),
                Err(error) => Incoming::Invalid(error.to_string()),
            };
            if sender.send(incoming).is_err() {
                break;
            }
        }
    });
    HostConnection { writer, messages }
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

fn invalid_data(error: &str) -> CliError {
    CliError::new(format!("The Nostos host sent invalid data: {error}"))
}
