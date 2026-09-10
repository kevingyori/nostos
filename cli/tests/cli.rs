use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

struct TempSocket {
    path: PathBuf,
    directory: PathBuf,
}

impl TempSocket {
    fn new() -> TempSocket {
        let count = COUNTER.fetch_add(1, Ordering::SeqCst);
        let directory = std::env::temp_dir().join(format!(
            "nostos-cli-{}-{}",
            std::process::id(),
            count
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("cli.sock");
        assert!(
            path.as_os_str().len() < 100,
            "socket path is too long: {}",
            path.display()
        );
        TempSocket { path, directory }
    }
}

impl Drop for TempSocket {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

struct FakeApp {
    listener: UnixListener,
}

impl FakeApp {
    fn start(socket: &Path) -> FakeApp {
        FakeApp {
            listener: UnixListener::bind(socket).unwrap(),
        }
    }

    fn accept(&self) -> AppClient {
        let (stream, _) = self.listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let reader = BufReader::new(stream.try_clone().unwrap());
        AppClient { stream, reader }
    }
}

struct AppClient {
    stream: UnixStream,
    reader: BufReader<UnixStream>,
}

impl AppClient {
    fn expect_hello(&mut self) {
        assert_eq!(self.next_message(), json!({ "type": "cli-hello" }));
    }

    fn send(&mut self, message: &Value) {
        writeln!(self.stream, "{message}").unwrap();
    }

    fn next_message(&mut self) -> Value {
        let mut line = String::new();
        self.reader.read_line(&mut line).unwrap();
        assert!(!line.is_empty(), "the CLI closed the connection early");
        serde_json::from_str(&line).unwrap()
    }
}

struct Cli {
    child: Child,
}

fn start_cli(args: &[&str], socket: &Path, envs: &[(&str, &str)]) -> Cli {
    let mut command = Command::new(env!("CARGO_BIN_EXE_nostos"));
    command
        .args(args)
        .env("NOSTOS_SOCKET_PATH", socket)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in envs {
        command.env(key, value);
    }
    Cli {
        child: command.spawn().unwrap(),
    }
}

impl Cli {
    fn wait(self) -> (i32, String, String) {
        let output = self.child.wait_with_output().unwrap();
        (
            output.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    }
}

fn snapshot() -> Value {
    json!({
        "type": "tabs-snapshot",
        "generatedAt": 1,
        "activeTabId": 5,
        "tabs": [
            {
                "id": 5,
                "windowId": 1,
                "index": 0,
                "active": true,
                "pinned": false,
                "title": "Gmail",
                "url": "https://mail.google.com/mail/u/0",
                "lastAccessed": 20
            },
            {
                "id": 9,
                "windowId": 1,
                "index": 1,
                "active": false,
                "pinned": false,
                "title": "GitHub",
                "url": "https://github.com/kevingyori/nostos",
                "lastAccessed": 10
            }
        ]
    })
}

#[test]
fn list_prints_tabs_by_recency_with_the_active_tab_marked() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["list"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        "* 1  Gmail (mail.google.com)\n  2  GitHub (github.com)\n"
    );
}

#[test]
fn list_json_prints_the_whole_snapshot() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["list", "--json"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(parsed, snapshot());
}

#[test]
fn switch_activates_the_tab_at_the_given_list_number() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "2"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    assert_eq!(
        client.next_message(),
        json!({ "type": "activate-tab", "tabId": 9 })
    );
    client.send(&json!({ "type": "activation-result", "tabId": 9, "ok": true }));

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to GitHub (github.com)\n");
}

#[test]
fn switch_falls_back_to_a_tab_id_when_the_number_is_out_of_range() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "5"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    assert_eq!(
        client.next_message(),
        json!({ "type": "activate-tab", "tabId": 5 })
    );
    client.send(&json!({ "type": "activation-result", "tabId": 5, "ok": true }));

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to Gmail (mail.google.com)\n");
}

#[test]
fn switch_id_forces_the_selector_to_be_a_tab_id() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "9", "--id"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    assert_eq!(
        client.next_message(),
        json!({ "type": "activate-tab", "tabId": 9 })
    );
    client.send(&json!({ "type": "activation-result", "tabId": 9, "ok": true }));

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to GitHub (github.com)\n");
}

#[test]
fn switch_reports_ambiguous_text_matches() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "g"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(
        stderr.contains("\"g\" matches 2 tabs:"),
        "unexpected stderr: {stderr}"
    );
    assert!(stderr.contains("1  Gmail (mail.google.com)"), "{stderr}");
    assert!(stderr.contains("2  GitHub (github.com)"), "{stderr}");
}

#[test]
fn switch_reports_a_failed_activation() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "1"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    assert_eq!(
        client.next_message(),
        json!({ "type": "activate-tab", "tabId": 5 })
    );
    client.send(&json!({
        "type": "activation-result",
        "tabId": 5,
        "ok": false,
        "error": "No tab with id 5."
    }));

    let (code, _, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert!(stderr.contains("No tab with id 5."), "{stderr}");
}

#[test]
fn commands_fail_when_the_app_is_not_running() {
    let socket = TempSocket::new();
    let cli = start_cli(&["list"], &socket.path, &[("NOSTOS_TIMEOUT_MS", "200")]);

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("Nostos is not running"), "{stderr}");
}

#[test]
fn commands_fail_when_chrome_is_not_connected() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["list"],
        &socket.path,
        &[("NOSTOS_TIMEOUT_MS", "200")],
    );
    let mut client = app.accept();
    client.expect_hello();

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("Chrome is not connected"), "{stderr}");
}

#[test]
fn broken_pipe_exits_quietly() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let mut command = Command::new(env!("CARGO_BIN_EXE_nostos"));
    command
        .args(["list", "--json"])
        .env("NOSTOS_SOCKET_PATH", &socket.path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    drop(child.stdout.take());

    let mut client = app.accept();
    client.expect_hello();
    let mut large = snapshot();
    large["tabs"][0]["title"] = Value::String("x".repeat(128 * 1024));
    client.send(&large);

    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0));
    assert!(
        output.stderr.is_empty(),
        "unexpected stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn help_prints_usage_without_a_connection() {
    let socket = TempSocket::new();
    let cli = start_cli(&["--help"], &socket.path, &[("NOSTOS_TIMEOUT_MS", "200")]);

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert!(stdout.contains("Usage:"), "{stdout}");
    assert!(stdout.contains("nostos switch <selector>"), "{stdout}");
}
