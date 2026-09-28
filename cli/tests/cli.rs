use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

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
    /// The version 1 handshake: checks the CLI's `hello` and answers it with a
    /// successful `hello-result`.
    fn expect_hello(&mut self) {
        self.expect_hello_with(json!({
            "type": "hello-result",
            "ok": true,
            "version": 1,
            "hubVersion": "4.6.0",
            "limits": { "maxLineBytes": 8388608, "maxInFlightCommands": 64 }
        }));
    }

    /// Reads the CLI's `hello` and answers it with a custom `hello-result`,
    /// for tests that exercise status reporting.
    fn expect_hello_with(&mut self, result: Value) {
        let hello = self.next_message();
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["role"], "cli");
        assert_eq!(hello["protocol"], json!({ "min": 1, "max": 1 }));
        assert_eq!(hello["client"]["name"], "nostos-cli");
        assert_eq!(hello["client"]["version"], env!("CARGO_PKG_VERSION"));
        let instance_id = hello["client"]["instanceId"]
            .as_str()
            .unwrap_or_default();
        assert!(
            instance_id.len() == "nostos-".len() + 32
                && instance_id.starts_with("nostos-")
                && instance_id["nostos-".len()..]
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit()),
            "unexpected instanceId: {hello}"
        );
        assert_eq!(hello["receive"], json!(["tabs-snapshot"]));
        self.send(&result);
    }

    /// Reads the CLI's `activate-tab` command and asserts its routing fields.
    fn expect_activate_tab(&mut self, tab_id: i64) -> Value {
        let request = self.next_message();
        assert_eq!(request["type"], "activate-tab");
        assert_eq!(request["sourceId"], "source-1");
        assert_eq!(request["tabId"], tab_id);
        assert!(
            request["windowId"].is_i64(),
            "activate-tab must carry the resolved window id: {request}"
        );
        request
    }

    /// Reads any command and asserts the shared routing fields.
    fn expect_command(&mut self, command: &str) -> Value {
        let request = self.next_message();
        assert_eq!(request["type"], command);
        assert_eq!(request["sourceId"], "source-1");
        let request_id = request["requestId"].as_str().unwrap_or_default();
        assert_eq!(request_id.len(), 26, "not a ULID: {request}");
        request
    }

    /// Answers a command with a successful `command-result`.
    fn complete_command(&mut self, request: &Value, result: Value) {
        self.send(&json!({
            "type": "command-result",
            "requestId": request["requestId"],
            "command": request["type"],
            "sourceId": "source-1",
            "ok": true,
            "result": result
        }));
    }

    /// Answers a command with a structured failure and an optional result.
    fn fail_command(&mut self, request: &Value, code: &str, message: &str, result: Value) {
        let mut response = json!({
            "type": "command-result",
            "requestId": request["requestId"],
            "command": request["type"],
            "sourceId": "source-1",
            "ok": false,
            "error": {
                "code": code,
                "message": message,
                "retryable": false
            }
        });
        if !result.is_null() {
            response["result"] = result;
        }
        self.send(&response);
    }

    /// Answers the CLI's `activate-tab` command with a successful
    /// `command-result`.
    fn complete_activation(&mut self, tab_id: i64) {
        let request = self.expect_activate_tab(tab_id);
        self.send(&json!({
            "type": "command-result",
            "requestId": request["requestId"],
            "command": "activate-tab",
            "sourceId": "source-1",
            "ok": true,
            "result": {}
        }));
    }

    fn send(&mut self, message: &Value) {
        writeln!(self.stream, "{message}").unwrap();
    }

    fn send_bytes(&mut self, bytes: &[u8]) {
        let _ = self.stream.write_all(bytes);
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
        // Tests drive snapshots by hand, so read-your-writes waiting is off
        // unless a test opts back in.
        .env("NOSTOS_REFRESH_TIMEOUT_MS", "0")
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
        "sourceId": "source-1",
        "profileId": "profile-1",
        "revision": 7,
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

/// A snapshot where most-recently-used order, sidebar order, and list
/// numbering all disagree, with groups and tab state to annotate.
fn ordered_snapshot() -> Value {
    json!({
        "type": "tabs-snapshot",
        "sourceId": "source-1",
        "profileId": "profile-1",
        "revision": 7,
        "generatedAt": 1,
        "activeTabId": 9,
        "groups": [
            {
                "id": 4,
                "windowId": 1,
                "title": "Work",
                "color": "blue",
                "collapsed": false
            },
            {
                "id": 5,
                "windowId": 2,
                "title": "",
                "color": "grey",
                "collapsed": true
            }
        ],
        "tabs": [
            {
                "id": 9,
                "windowId": 2,
                "index": 0,
                "active": true,
                "pinned": false,
                "groupId": 5,
                "muted": false,
                "audible": true,
                "discarded": false,
                "title": "Music",
                "url": "https://music.example",
                "lastAccessed": 30
            },
            {
                "id": 5,
                "windowId": 1,
                "index": 1,
                "active": false,
                "pinned": false,
                "groupId": 4,
                "muted": true,
                "audible": false,
                "discarded": false,
                "title": "GitHub",
                "url": "https://github.com/kevingyori/nostos",
                "lastAccessed": 20
            },
            {
                "id": 6,
                "windowId": 1,
                "index": 0,
                "active": false,
                "pinned": true,
                "groupId": null,
                "muted": false,
                "audible": false,
                "discarded": true,
                "title": "Gmail",
                "url": "https://mail.google.com/mail/u/0",
                "lastAccessed": 10
            }
        ]
    })
}

#[test]
fn list_prints_tabs_grouped_by_window_in_sidebar_order() {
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
        "Window 1\n* 1  Gmail (mail.google.com)\n  2  GitHub (github.com)\n"
    );
}

#[test]
fn list_mru_prints_recency_order_and_annotates_state() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["list", "--mru"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        "* 1  [group 5] Music (music.example) [audible]\n  2  [Work] GitHub (github.com) [muted]\n  3  Gmail (mail.google.com) [pinned, discarded]\n"
    );
}

#[test]
fn list_sidebar_order_numbers_grouped_windows_and_states() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["list"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        "Window 1\n  1  Gmail (mail.google.com) [pinned, discarded]\n  2  [Work] GitHub (github.com) [muted]\nWindow 2\n* 3  [group 5] Music (music.example) [audible]\n"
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
    let mut without_positions = parsed.clone();
    for tab in without_positions["tabs"].as_array_mut().unwrap() {
        tab.as_object_mut().unwrap().remove("position");
    }
    assert_eq!(without_positions, snapshot());
    assert_eq!(parsed["tabs"][0]["position"], 1);
    assert_eq!(parsed["tabs"][1]["position"], 2);
}

#[test]
fn list_json_positions_match_the_numbered_list() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["list", "--json"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    // Array order is received (MRU) order; positions are sidebar order.
    assert_eq!(parsed["tabs"][0]["id"], 9);
    assert_eq!(parsed["tabs"][0]["position"], 3);
    assert_eq!(parsed["tabs"][1]["id"], 5);
    assert_eq!(parsed["tabs"][1]["position"], 2);
    assert_eq!(parsed["tabs"][2]["id"], 6);
    assert_eq!(parsed["tabs"][2]["position"], 1);
}

#[test]
fn switch_activates_the_tab_at_the_given_list_number() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "2"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());
    client.complete_activation(9);

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to GitHub (github.com)\n");
}

#[test]
fn switch_defaults_to_sidebar_list_numbers() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "1"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());
    client.complete_activation(6);

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to Gmail (mail.google.com)\n");
}

#[test]
fn switch_mru_uses_recency_list_numbers() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "1", "--mru"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());
    client.complete_activation(9);

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to Music (music.example)\n");
}

#[test]
fn switch_falls_back_to_a_tab_id_when_the_number_is_out_of_range() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "5"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());
    client.complete_activation(5);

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
    client.complete_activation(9);

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to GitHub (github.com)\n");
}

#[test]
fn switch_activates_the_tab_matching_text() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "github"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());
    client.complete_activation(9);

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

    let request = client.expect_activate_tab(5);
    assert_eq!(request["windowId"], 1, "tab 5 lives in window 1");
    client.send(&json!({
        "type": "command-result",
        "requestId": request["requestId"],
        "command": "activate-tab",
        "sourceId": "source-1",
        "ok": false,
        "error": {
            "code": "tab-not-found",
            "message": "No tab with id 5.",
            "retryable": false
        }
    }));

    let (code, _, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert!(stderr.contains("No tab with id 5."), "{stderr}");
}

#[test]
fn switch_matches_the_command_result_by_request_id() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "2"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let request = client.expect_activate_tab(9);
    assert_eq!(request["windowId"], 1, "tab 9 lives in window 1");
    let request_id = request["requestId"].as_str().unwrap().to_string();
    assert_eq!(request_id.len(), 26, "not a ULID: {request}");
    assert!(
        request_id
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()),
        "not a ULID: {request}"
    );

    // A result for another request is ignored, and snapshots keep flowing
    // while the command is in flight.
    let mut newer = snapshot();
    newer["revision"] = json!(8);
    client.send(&newer);
    client.send(&json!({
        "type": "command-result",
        "requestId": "01J00000000000000000000000",
        "command": "activate-tab",
        "sourceId": "source-1",
        "ok": false,
        "error": {
            "code": "tab-not-found",
            "message": "No tab with id 9.",
            "retryable": false
        }
    }));
    client.send(&json!({
        "type": "command-result",
        "requestId": request_id,
        "command": "activate-tab",
        "sourceId": "source-1",
        "ok": true,
        "result": {}
    }));

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Switched to GitHub (github.com)\n");
}

#[test]
fn switch_reports_a_failed_command_result() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "2"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let request = client.expect_activate_tab(9);
    client.send(&json!({
        "type": "command-result",
        "requestId": request["requestId"],
        "command": "activate-tab",
        "sourceId": "source-1",
        "ok": false,
        "error": {
            "code": "tab-not-found",
            "message": "No tab with id 9.",
            "retryable": false
        }
    }));

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("No tab with id 9."), "{stderr}");
    assert!(stderr.contains("tab-not-found"), "{stderr}");
}

#[test]
fn switch_reports_an_unknown_outcome_when_the_app_disconnects_after_dispatch() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "1"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    client.expect_activate_tab(5);
    drop(client);

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("outcome unknown"), "{stderr}");
}

#[test]
fn switch_reports_a_snapshot_without_a_source_id() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "1"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    let mut incomplete = snapshot();
    incomplete.as_object_mut().unwrap().remove("sourceId");
    client.send(&incomplete);

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("without a source id"), "{stderr}");
}

#[test]
fn hello_negotiation_failure_exits_with_the_error() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["list"], &socket.path, &[]);
    let mut client = app.accept();
    let hello = client.next_message();
    assert_eq!(hello["type"], "hello");
    client.send(&json!({
        "type": "hello-result",
        "ok": false,
        "error": {
            "code": "protocol-version-mismatch",
            "message": "Nostos supports protocol 2-2; the client offered 1-1.",
            "retryable": false
        }
    }));

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("Nostos supports protocol 2-2"), "{stderr}");
    assert!(stderr.contains("protocol-version-mismatch"), "{stderr}");
}

#[test]
fn hello_timeout_reports_the_handshake_error() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["list"],
        &socket.path,
        &[("NOSTOS_TIMEOUT_MS", "200")],
    );
    let _client = app.accept();

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(
        stderr.contains("did not answer the protocol handshake"),
        "{stderr}"
    );
}

#[test]
fn oversized_lines_fail_with_a_clear_error() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["list"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send_bytes(&vec![b'x'; 8 * 1024 * 1024 + 1]);

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("maximum is 8388608"), "{stderr}");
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
    assert!(stdout.contains("nostos group --add"), "{stdout}");
}

/// The ordered fixture with a second group also titled "Work".
fn ambiguous_group_snapshot() -> Value {
    let mut snapshot = ordered_snapshot();
    snapshot["groups"][1]["title"] = json!("Work");
    snapshot
}

/// Tab ids that are also valid list numbers, with ids and positions disagreeing:
/// sidebar order is [2, 1, 3], so position 1 is tab id 2.
fn colliding_snapshot() -> Value {
    json!({
        "type": "tabs-snapshot",
        "sourceId": "source-1",
        "profileId": "profile-1",
        "revision": 1,
        "generatedAt": 1,
        "activeTabId": 2,
        "tabs": [
            {
                "id": 2,
                "windowId": 1,
                "index": 0,
                "active": true,
                "pinned": false,
                "title": "Two",
                "url": "https://two.example",
                "lastAccessed": 30
            },
            {
                "id": 1,
                "windowId": 1,
                "index": 1,
                "active": false,
                "pinned": false,
                "title": "One",
                "url": "https://one.example",
                "lastAccessed": 20
            },
            {
                "id": 3,
                "windowId": 1,
                "index": 2,
                "active": false,
                "pinned": false,
                "title": "Three",
                "url": "https://three.example",
                "lastAccessed": 10
            }
        ]
    })
}

#[test]
fn close_resolves_selectors_and_deduplicates() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["close", "1", "3", "1"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("close-tabs");
    assert_eq!(request["tabIds"], json!([6, 9]));
    client.complete_command(
        &request,
        json!({
            "tabs": [
                { "tabId": 6, "ok": true },
                { "tabId": 9, "ok": true }
            ]
        }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Closed 2 tabs.\n");
}

#[test]
fn close_reports_partial_failures_and_exits_nonzero() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["close", "1", "3"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("close-tabs");
    assert_eq!(request["tabIds"], json!([6, 9]));
    client.fail_command(
        &request,
        "partial-failure",
        "1 of 2 tabs failed.",
        json!({
            "tabs": [
                { "tabId": 6, "ok": true },
                {
                    "tabId": 9,
                    "ok": false,
                    "error": {
                        "code": "tab-not-found",
                        "message": "No tab with id 9.",
                        "retryable": false
                    }
                }
            ]
        }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "Closed 1 tab.\n");
    assert!(
        stderr.contains("tab 9: No tab with id 9. (tab-not-found)"),
        "{stderr}"
    );
    assert!(stderr.contains("partial-failure"), "{stderr}");
}

#[test]
fn close_json_prints_the_command_result_even_on_failure() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["close", "1", "--json"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("close-tabs");
    client.fail_command(
        &request,
        "tab-not-found",
        "No tab with id 6.",
        json!({
            "tabs": [
                {
                    "tabId": 6,
                    "ok": false,
                    "error": {
                        "code": "tab-not-found",
                        "message": "No tab with id 6.",
                        "retryable": false
                    }
                }
            ]
        }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(parsed["ok"], false);
    assert_eq!(parsed["command"], "close-tabs");
    assert_eq!(parsed["result"]["tabs"][0]["tabId"], 6);
    assert!(
        stderr.contains("No tab with id 6. (tab-not-found)"),
        "{stderr}"
    );
}

#[test]
fn move_sends_the_destination_and_reports_observed_state() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["move", "1", "2", "--window", "2", "--index", "0"],
        &socket.path,
        &[],
    );
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("move-tabs");
    assert_eq!(request["tabIds"], json!([6, 5]));
    assert_eq!(request["destination"], json!({ "windowId": 2, "index": 0 }));
    client.complete_command(
        &request,
        json!({
            "tabs": [
                {
                    "tabId": 6,
                    "ok": true,
                    "observed": {
                        "windowId": 2,
                        "index": 0,
                        "groupId": null,
                        "pinned": true
                    }
                },
                {
                    "tabId": 5,
                    "ok": true,
                    "observed": {
                        "windowId": 2,
                        "index": 1,
                        "groupId": 4,
                        "pinned": false
                    }
                }
            ]
        }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Moved 2 tabs.\n");
}

#[test]
fn move_needs_a_destination() {
    let socket = TempSocket::new();
    let cli = start_cli(&["move", "1"], &socket.path, &[("NOSTOS_TIMEOUT_MS", "200")]);

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("needs --window"), "{stderr}");
}

#[test]
fn group_creates_one_group_per_window() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["group", "Work", "1", "2", "3", "--color", "blue"],
        &socket.path,
        &[],
    );
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("create-group");
    assert_eq!(request["tabIds"], json!([6, 5, 9]));
    assert_eq!(request["title"], "Work");
    assert_eq!(request["color"], "blue");
    assert_eq!(request["windowPolicy"], "per-window");
    client.complete_command(
        &request,
        json!({
            "groups": [
                { "groupId": 4, "windowId": 1, "tabIds": [6, 5], "ok": true },
                { "groupId": 8, "windowId": 2, "tabIds": [9], "ok": true }
            ]
        }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        "Created group 4 \"Work\" (blue, 2 tabs, window 1)\nCreated group 8 \"Work\" (blue, 1 tab, window 2)\n"
    );
}

#[test]
fn group_add_resolves_the_title_and_window() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["group", "--add", "Work", "1"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("add-to-group");
    assert_eq!(request["groupId"], 4);
    assert_eq!(request["expectedWindowId"], 1);
    assert_eq!(request["tabIds"], json!([6]));
    client.complete_command(
        &request,
        json!({
            "groupId": 4,
            "tabs": [
                { "tabId": 6, "ok": true, "changed": true, "groupId": 4 }
            ]
        }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Added 1 tab to group 4 (Work).\n");
}

#[test]
fn group_add_rejects_tabs_from_another_window() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["group", "--add", "Work", "1", "3"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("must be in that window"), "{stderr}");
}

#[test]
fn update_group_sends_the_requested_changes() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &[
            "update-group",
            "Work",
            "--title",
            "Deep Work",
            "--color",
            "red",
            "--collapsed",
        ],
        &socket.path,
        &[],
    );
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("update-group");
    assert_eq!(request["groupId"], 4);
    assert_eq!(request["expectedWindowId"], 1);
    assert_eq!(
        request["changes"],
        json!({ "title": "Deep Work", "color": "red", "collapsed": true })
    );
    client.complete_command(&request, json!({}));

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Updated group 4 (Work).\n");
}

#[test]
fn update_group_reports_ambiguous_titles() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["update-group", "Work", "--collapsed"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ambiguous_group_snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("matches 2 groups"), "{stderr}");
    assert!(stderr.contains("4  Work (window 1)"), "{stderr}");
    assert!(stderr.contains("5  Work (window 2)"), "{stderr}");
}

#[test]
fn pin_sends_an_update_tabs_change() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["pin", "2"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("update-tabs");
    assert_eq!(request["tabIds"], json!([5]));
    assert_eq!(request["changes"], json!({ "pinned": true }));
    client.complete_command(
        &request,
        json!({ "tabs": [{ "tabId": 5, "ok": true, "changed": true }] }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Pinned 1 tab.\n");
}

#[test]
fn unmute_sends_an_update_tabs_change() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["unmute", "3"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("update-tabs");
    assert_eq!(request["tabIds"], json!([9]));
    assert_eq!(request["changes"], json!({ "muted": false }));
    client.complete_command(
        &request,
        json!({ "tabs": [{ "tabId": 9, "ok": true, "changed": true }] }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Unmuted 1 tab.\n");
}

#[test]
fn ungroup_sends_ungroup_tabs() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["ungroup", "2"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("ungroup-tabs");
    assert_eq!(request["tabIds"], json!([5]));
    client.complete_command(
        &request,
        json!({
            "tabs": [
                { "tabId": 5, "ok": true, "changed": true, "groupId": null }
            ]
        }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Ungrouped 1 tab.\n");
}

#[test]
fn groups_lists_group_state() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["groups"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        "4  Work (blue, 1 tab, window 1)\n5  (untitled) (grey, 1 tab, window 2, collapsed)\n"
    );
}

#[test]
fn groups_json_includes_member_tab_ids() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["groups", "--json"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(
        parsed,
        json!([
            {
                "id": 4,
                "windowId": 1,
                "title": "Work",
                "color": "blue",
                "collapsed": false,
                "tabIds": [5]
            },
            {
                "id": 5,
                "windowId": 2,
                "title": "",
                "color": "grey",
                "collapsed": true,
                "tabIds": [9]
            }
        ])
    );
}

#[test]
fn groups_prints_nothing_when_there_are_none() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["groups"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "");
    assert_eq!(stderr, "");
}

#[test]
fn close_reports_an_unknown_selector_without_sending_a_command() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["close", "99"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("There is no tab 99."), "{stderr}");
    assert!(stderr.contains("nostos list"), "{stderr}");
}

#[test]
fn json_reports_ambiguous_selectors_with_a_code() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["close", "g", "--json"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stderr, "");
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(parsed["ok"], false);
    assert_eq!(parsed["error"]["code"], "ambiguous-match");
    assert!(
        parsed["error"]["message"]
            .as_str()
            .unwrap()
            .contains("matches 2 tabs"),
        "{stdout}"
    );
}

#[test]
fn json_reports_an_unreachable_app_with_a_code() {
    let socket = TempSocket::new();
    let cli = start_cli(
        &["list", "--json"],
        &socket.path,
        &[("NOSTOS_TIMEOUT_MS", "200")],
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stderr, "");
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(parsed["ok"], false);
    assert_eq!(parsed["error"]["code"], "app-not-running");
}

#[test]
fn id_forces_bulk_selectors_to_tab_ids() {
    // Without --id, "1" is the first list position, which is tab id 2.
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["pin", "1"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&colliding_snapshot());

    let request = client.expect_command("update-tabs");
    assert_eq!(
        request["tabIds"],
        json!([2]),
        "A valid list number must select by position."
    );
    client.complete_command(
        &request,
        json!({ "tabs": [{ "tabId": 2, "ok": true, "changed": true }] }),
    );
    let (code, _, _) = cli.wait();
    assert_eq!(code, 0);

    // With --id the same selector targets the tab whose id is 1.
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["pin", "1", "--id"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&colliding_snapshot());

    let request = client.expect_command("update-tabs");
    assert_eq!(
        request["tabIds"],
        json!([1]),
        "--id must select by tab id, not position."
    );
    client.complete_command(
        &request,
        json!({ "tabs": [{ "tabId": 1, "ok": true, "changed": true }] }),
    );
    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Pinned 1 tab.\n");
}

#[test]
fn id_applies_to_move_and_group_selectors() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["move", "1", "--id", "--index", "0"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&colliding_snapshot());

    let request = client.expect_command("move-tabs");
    assert_eq!(request["tabIds"], json!([1]));
    assert_eq!(request["destination"], json!({ "index": 0 }));
    client.complete_command(
        &request,
        json!({
            "tabs": [{
                "tabId": 1,
                "ok": true,
                "observed": {
                    "windowId": 1,
                    "index": 0,
                    "groupId": null,
                    "pinned": false
                }
            }]
        }),
    );
    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Moved 1 tab.\n");

    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["group", "Work", "2", "3", "--id"],
        &socket.path,
        &[],
    );
    let mut client = app.accept();
    client.expect_hello();
    client.send(&colliding_snapshot());

    let request = client.expect_command("create-group");
    assert_eq!(request["tabIds"], json!([2, 3]));
    client.complete_command(
        &request,
        json!({
            "groups": [{
                "groupId": 9,
                "windowId": 1,
                "tabIds": [2, 3],
                "ok": true
            }]
        }),
    );
    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(
        stdout,
        "Created group 9 \"Work\" (2 tabs, window 1)\n"
    );
}

#[test]
fn mutations_wait_for_a_newer_snapshot_before_exiting() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["mute", "1"],
        &socket.path,
        &[("NOSTOS_REFRESH_TIMEOUT_MS", "2000")],
    );
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let request = client.expect_command("update-tabs");
    client.complete_command(
        &request,
        json!({ "tabs": [{ "tabId": 5, "ok": true, "changed": true }] }),
    );

    let started = Instant::now();
    std::thread::sleep(Duration::from_millis(250));
    let mut newer = snapshot();
    newer["revision"] = json!(8);
    client.send(&newer);

    let (code, stdout, stderr) = cli.wait();
    let elapsed = started.elapsed();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Muted 1 tab.\n");
    assert!(
        elapsed >= Duration::from_millis(150),
        "The CLI must wait for the refreshed snapshot; waited {elapsed:?}"
    );
}

#[test]
fn mutations_do_not_fail_when_no_refresh_arrives() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["mute", "1"],
        &socket.path,
        &[("NOSTOS_REFRESH_TIMEOUT_MS", "200")],
    );
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let request = client.expect_command("update-tabs");
    client.complete_command(
        &request,
        json!({ "tabs": [{ "tabId": 5, "ok": true, "changed": true }] }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0, "A missing refresh must not fail the command");
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Muted 1 tab.\n");
}

#[test]
fn switch_does_not_wait_for_a_refresh() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(
        &["switch", "1"],
        &socket.path,
        &[("NOSTOS_REFRESH_TIMEOUT_MS", "2000")],
    );
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());
    client.complete_activation(5);

    let started = Instant::now();
    let (code, stdout, _) = cli.wait();
    let elapsed = started.elapsed();
    assert_eq!(code, 0);
    assert_eq!(stdout, "Switched to Gmail (mail.google.com)\n");
    assert!(
        elapsed < Duration::from_millis(1000),
        "Switching must not wait for a refresh; took {elapsed:?}"
    );
}

#[test]
fn status_reports_the_connected_source() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["status"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello_with(json!({
        "type": "hello-result",
        "ok": true,
        "version": 1,
        "hubVersion": "1.5",
        "limits": { "maxLineBytes": 8388608, "maxInFlightCommands": 64 },
        "source": {
            "sourceId": "source-1",
            "profileId": "profile-1",
            "extensionVersion": "4.6",
            "revision": 42,
            "commands": ["activate-tab", "close-tabs", "create-group"]
        }
    }));

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        format!(
            "nostos {} (protocol 1)\n\
             Nostos app: running (hub 1.5)\n\
             Chrome: connected\n\
             \x20 source: source-1\n\
             \x20 profile: profile-1\n\
             \x20 extension: 4.6\n\
             \x20 revision: 42\n\
             \x20 commands: activate-tab close-tabs create-group\n",
            env!("CARGO_PKG_VERSION")
        )
    );
}

#[test]
fn status_json_reports_the_source() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["status", "--json"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello_with(json!({
        "type": "hello-result",
        "ok": true,
        "version": 1,
        "hubVersion": "1.5",
        "limits": { "maxLineBytes": 8388608, "maxInFlightCommands": 64 },
        "source": {
            "sourceId": "source-1",
            "profileId": "profile-1",
            "extensionVersion": "4.6",
            "revision": 42,
            "commands": ["activate-tab", "close-tabs", "create-group"]
        }
    }));

    let (code, stdout, _) = cli.wait();
    assert_eq!(code, 0);
    let parsed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(parsed["cli"], env!("CARGO_PKG_VERSION"));
    assert_eq!(parsed["protocol"], 1);
    assert_eq!(parsed["app"]["running"], true);
    assert_eq!(parsed["app"]["hubVersion"], "1.5");
    assert_eq!(parsed["chrome"]["connected"], true);
    assert_eq!(parsed["chrome"]["sourceId"], "source-1");
    assert_eq!(parsed["chrome"]["profileId"], "profile-1");
    assert_eq!(parsed["chrome"]["extensionVersion"], "4.6");
    assert_eq!(parsed["chrome"]["revision"], 42);
    assert_eq!(
        parsed["chrome"]["commands"],
        json!(["activate-tab", "close-tabs", "create-group"])
    );
}

#[test]
fn status_reports_when_chrome_is_not_connected() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["status"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        format!(
            "nostos {} (protocol 1)\n\
             Nostos app: running (hub 4.6.0)\n\
             Chrome: not connected\n",
            env!("CARGO_PKG_VERSION")
        )
    );
}

#[test]
fn version_prints_without_a_connection() {
    let socket = TempSocket::new();
    let cli = start_cli(
        &["--version"],
        &socket.path,
        &[("NOSTOS_TIMEOUT_MS", "200")],
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(
        stdout,
        format!("nostos {} (protocol 1)\n", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn move_group_sends_the_resolved_group_and_index() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["move-group", "Work", "--index", "0"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&ordered_snapshot());

    let request = client.expect_command("move-group");
    assert_eq!(request["groupId"], 4);
    assert_eq!(request["expectedWindowId"], 1);
    assert_eq!(request["index"], 0);
    client.complete_command(
        &request,
        json!({ "groupId": 4, "windowId": 1, "index": 0, "changed": true }),
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Moved group 4 \"Work\" to position 0.\n");
}

#[test]
fn move_group_needs_an_index() {
    let socket = TempSocket::new();
    let cli = start_cli(
        &["move-group", "Work"],
        &socket.path,
        &[("NOSTOS_TIMEOUT_MS", "200")],
    );

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(stderr.contains("needs --index"), "{stderr}");
}

#[test]
fn switch_activates_in_place_without_raising_chrome() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "2"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let request = client.expect_activate_tab(9);
    assert_eq!(
        request["focusWindow"], false,
        "switch must not raise Chrome unless asked"
    );
    client.send(&json!({
        "type": "command-result",
        "requestId": request["requestId"],
        "command": "activate-tab",
        "sourceId": "source-1",
        "ok": true,
        "result": {}
    }));

    let (code, stdout, stderr) = cli.wait();
    assert_eq!(code, 0);
    assert_eq!(stderr, "");
    assert_eq!(stdout, "Switched to GitHub (github.com)\n");
}

#[test]
fn switch_focus_flag_raises_chrome() {
    let socket = TempSocket::new();
    let app = FakeApp::start(&socket.path);
    let cli = start_cli(&["switch", "2", "--focus"], &socket.path, &[]);
    let mut client = app.accept();
    client.expect_hello();
    client.send(&snapshot());

    let request = client.expect_activate_tab(9);
    assert_eq!(request["focusWindow"], true);
    client.send(&json!({
        "type": "command-result",
        "requestId": request["requestId"],
        "command": "activate-tab",
        "sourceId": "source-1",
        "ok": true,
        "result": {}
    }));

    let (code, _, _) = cli.wait();
    assert_eq!(code, 0);
}
