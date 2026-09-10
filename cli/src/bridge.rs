use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::protocol::{parse_activation_result, parse_snapshot, Snapshot};
use crate::{CliError, Result};

const SOCKET_RETRY_MS: u64 = 100;

pub struct ConnectedSnapshot {
    pub raw: Value,
    pub parsed: Snapshot,
}

pub struct Bridge {
    server: Server,
    connection: Option<HostConnection>,
    snapshot: Option<ConnectedSnapshot>,
}

impl Bridge {
    pub fn connect(path: &Path, timeout: Duration) -> Result<Bridge> {
        Ok(Bridge {
            server: Server::start(path, timeout)?,
            connection: None,
            snapshot: None,
        })
    }

    pub fn wait_for_snapshot(&mut self, timeout: Duration) -> Result<&ConnectedSnapshot> {
        let deadline = Instant::now() + timeout;
        while self.snapshot.is_none() {
            if self.connection.is_none() {
                self.connection = Some(self.server.accept(deadline)?);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(not_connected());
            }
            let incoming = self
                .connection
                .as_ref()
                .expect("connection was just accepted")
                .messages
                .recv_timeout(remaining);
            match incoming {
                Ok(Incoming::Message(value)) => {
                    if let Some(parsed) = parse_snapshot(&value) {
                        self.snapshot = Some(ConnectedSnapshot { raw: value, parsed });
                    }
                }
                Ok(Incoming::Invalid(error)) => return Err(invalid_data(&error)),
                Err(RecvTimeoutError::Timeout) => return Err(not_connected()),
                Err(RecvTimeoutError::Disconnected) => self.connection = None,
            }
        }
        Ok(self.snapshot.as_ref().expect("snapshot was just set"))
    }

    pub fn activate(&mut self, tab_id: i64, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        let connection = self.connection.as_mut().ok_or_else(disconnected)?;
        let message = serde_json::json!({ "type": "activate-tab", "tabId": tab_id });
        writeln!(connection.writer, "{message}").map_err(|_| disconnected())?;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(no_answer());
            }
            match connection.messages.recv_timeout(remaining) {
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
                Err(RecvTimeoutError::Disconnected) => return Err(disconnected()),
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

struct Server {
    connections: Receiver<UnixStream>,
    path: PathBuf,
}

impl Server {
    fn start(path: &Path, timeout: Duration) -> Result<Server> {
        let deadline = Instant::now() + timeout;
        loop {
            match UnixListener::bind(path) {
                Ok(listener) => {
                    let (sender, connections) = mpsc::channel();
                    thread::spawn(move || {
                        for stream in listener.incoming() {
                            let Ok(stream) = stream else { break };
                            if sender.send(stream).is_err() {
                                break;
                            }
                        }
                    });
                    return Ok(Server {
                        connections,
                        path: path.to_path_buf(),
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
                    if !socket_is_active(path)? {
                        let _ = std::fs::remove_file(path);
                        continue;
                    }
                    if Instant::now() >= deadline {
                        return Err(CliError::new(
                            "Another Nostos command is already running. Try again in a moment.",
                        ));
                    }
                    thread::sleep(Duration::from_millis(SOCKET_RETRY_MS));
                }
                Err(error) => {
                    return Err(CliError::new(format!(
                        "Could not listen on {}: {error}",
                        path.display()
                    )));
                }
            }
        }
    }

    fn accept(&self, deadline: Instant) -> Result<HostConnection> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(not_connected());
        }
        match self.connections.recv_timeout(remaining) {
            Ok(stream) => Ok(spawn_reader(stream)),
            Err(_) => Err(not_connected()),
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn spawn_reader(stream: UnixStream) -> HostConnection {
    let writer = stream.try_clone().expect("could not clone the host socket");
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

fn socket_is_active(path: &Path) -> Result<bool> {
    match UnixStream::connect(path) {
        Ok(probe) => {
            drop(probe);
            Ok(true)
        }
        Err(error) => match error.kind() {
            std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::NotFound => Ok(false),
            _ => Err(CliError::new(format!(
                "Could not probe {}: {error}",
                path.display()
            ))),
        },
    }
}

fn not_connected() -> CliError {
    CliError::new(
        "Chrome is not connected. Open Chrome with the Nostos extension, then try again.",
    )
}

fn disconnected() -> CliError {
    CliError::new("Chrome disconnected before the tab could be activated.")
}

fn no_answer() -> CliError {
    CliError::new("Chrome did not answer the switch request. Is the extension still running?")
}

fn invalid_data(error: &str) -> CliError {
    CliError::new(format!("The Nostos host sent invalid data: {error}"))
}
