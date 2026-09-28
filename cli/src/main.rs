mod bridge;
mod protocol;
mod trace;

use std::collections::HashMap;
use std::env;
use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use bridge::{Bridge, CommandOutcome, ConnectedSnapshot};
use protocol::{ProtocolError, TabGroup, TabSummary};

const DEFAULT_TIMEOUT_MS: u64 = 3000;

const GROUP_COLORS: [&str; 9] = [
    "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange",
];

const HELP: &str = r#"Nostos tab switcher

Usage:
  nostos list [--mru] [--json]
  nostos switch <selector> [--mru] [--id] [--focus]
  nostos close <selector>...
  nostos move <selector>... [--window <id>] [--index <n>]
  nostos move-group <name|id> --index <n>
  nostos group <name> <selector>... [--color <color>]
  nostos group --add <name|id> <selector>...
  nostos update-group <name|id> [--title <t>] [--color <c>] [--collapsed]
  nostos ungroup <selector>...
  nostos pin <selector>...
  nostos unpin <selector>...
  nostos mute <selector>...
  nostos unmute <selector>...
  nostos groups [--json]
  nostos status [--json]
  nostos --version

Commands:
  list                 List open tabs grouped by window in sidebar order
  switch <selector>    Activate a tab without raising Chrome
  close                Close tabs
  move                 Move tabs within or across windows
  move-group           Move a whole group to a position in the tab strip
  group <name>         Create a group from the selected tabs
  group --add          Add tabs to an existing group
  update-group         Change a group's title, color, or collapsed state
  ungroup              Remove tabs from their groups
  pin / unpin          Pin or unpin tabs
  mute / unmute        Mute or unmute tabs
  groups               List open tab groups
  status               Show app, Chrome, and extension connection state
  version, --version   Show the CLI and protocol versions

Selectors:
  2                    Tab numbered 2 in "nostos list" output
  47                   A tab id when it is not a valid list number
  gmail                A tab whose title or URL contains "gmail"

Options:
  --mru                Use most-recently-used order instead of sidebar order
  --json               Print the command result as JSON
  --id                 Treat every selector as a tab id. Always use --id
                       when passing ids read from "list --json", since a
                       number that is a valid list number selects by position
  --focus              Bring Chrome to the front when switching; by default
                       the tab is activated in place without raising Chrome
  --window <id>        Destination window for "move"
  --index <n>          Destination position for "move" or "move-group"
  --color <color>      Group color: grey, blue, red, yellow, green, pink,
                       purple, cyan, orange
  --add                Add to an existing group instead of creating one
  --title <title>      New group title for "update-group"
  --collapsed          Collapse the group with "update-group"
  -h, --help           Show this help
"#;

#[derive(Debug)]
pub struct CliError {
    message: String,
    code: Option<String>,
    reported: bool,
}

impl CliError {
    pub fn new(message: impl Into<String>) -> Self {
        CliError {
            message: message.into(),
            code: None,
            reported: false,
        }
    }

    /// A failure with a machine-readable code, printed as JSON when the
    /// command was asked for `--json` output.
    pub fn coded(code: impl Into<String>, message: impl Into<String>) -> Self {
        CliError {
            message: message.into(),
            code: Some(code.into()),
            reported: false,
        }
    }

    /// A failure whose machine-readable document was already printed, so the
    /// top level must only set the exit code.
    pub fn reported(code: impl Into<String>, message: impl Into<String>) -> Self {
        CliError {
            message: message.into(),
            code: Some(code.into()),
            reported: true,
        }
    }

    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }

    pub fn was_reported(&self) -> bool {
        self.reported
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for CliError {}

pub type Result<T> = std::result::Result<T, CliError>;

enum TabChange {
    Pin,
    Unpin,
    Mute,
    Unmute,
}

enum Command {
    Help,
    Version,
    Status {
        json: bool,
    },
    List {
        json: bool,
        mru: bool,
    },
    Switch {
        selector: String,
        force_id: bool,
        mru: bool,
        focus: bool,
    },
    Close {
        selectors: Vec<String>,
        force_id: bool,
        json: bool,
    },
    Move {
        selectors: Vec<String>,
        window: Option<i64>,
        index: Option<i64>,
        force_id: bool,
        json: bool,
    },
    MoveGroup {
        group: String,
        index: i64,
        json: bool,
    },
    Group {
        title: String,
        selectors: Vec<String>,
        color: Option<String>,
        force_id: bool,
        json: bool,
    },
    GroupAdd {
        group: String,
        selectors: Vec<String>,
        force_id: bool,
        json: bool,
    },
    Ungroup {
        selectors: Vec<String>,
        force_id: bool,
        json: bool,
    },
    UpdateGroup {
        group: String,
        title: Option<String>,
        color: Option<String>,
        collapsed: bool,
        json: bool,
    },
    UpdateTabs {
        selectors: Vec<String>,
        change: TabChange,
        force_id: bool,
        json: bool,
    },
    Groups {
        json: bool,
    },
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let json_errors = args.iter().any(|arg| arg == "--json");
    if let Err(error) = run(&args) {
        if error.was_reported() {
            // The machine-readable document is already on stdout.
            let _ = writeln!(std::io::stderr(), "nostos: {error}");
        } else if json_errors {
            print_error_json(&error);
        } else {
            let _ = writeln!(std::io::stderr(), "nostos: {error}");
        }
        std::process::exit(1);
    }
}

/// `--json` means stdout is always machine-readable, including failures that
/// never reach Chrome. Without it, errors stay on stderr.
fn print_error_json(error: &CliError) {
    let document = json!({
        "ok": false,
        "error": {
            "code": error.code().unwrap_or("command-failed"),
            "message": error.to_string(),
            "retryable": false,
        }
    });
    if let Ok(output) = serde_json::to_string_pretty(&document) {
        let _ = writeln!(std::io::stdout(), "{output}");
    }
}

fn write_stdout(output: &str) -> Result<()> {
    let mut stdout = std::io::stdout().lock();
    match stdout.write_all(output.as_bytes()) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => {
            std::process::exit(0);
        }
        Err(error) => Err(CliError::new(format!(
            "Could not write output: {error}"
        ))),
    }
}

fn write_stderr(output: &str) -> Result<()> {
    let mut stderr = std::io::stderr().lock();
    stderr.write_all(output.as_bytes()).map_err(|error| {
        CliError::new(format!("Could not write output: {error}"))
    })
}

fn run(args: &[String]) -> Result<()> {
    let started = Instant::now();
    let result = dispatch(args);
    if trace::enabled() {
        trace::line(&format!(
            "{:<16}{:>8.2} ms",
            "total",
            started.elapsed().as_secs_f64() * 1000.0
        ));
    }
    result
}

fn dispatch(args: &[String]) -> Result<()> {
    match parse_args(args)? {
        Command::Help => write_stdout(HELP),
        Command::Version => run_version(),
        Command::Status { json } => run_status(json),
        Command::List { json, mru } => run_list(json, mru),
        Command::Switch {
            selector,
            force_id,
            mru,
            focus,
        } => run_switch(&selector, force_id, mru, focus),
        Command::Close {
            selectors,
            force_id,
            json,
        } => run_close(&selectors, force_id, json),
        Command::Move {
            selectors,
            window,
            index,
            force_id,
            json,
        } => run_move(&selectors, window, index, force_id, json),
        Command::MoveGroup { group, index, json } => {
            run_move_group(&group, index, json)
        }
        Command::Group {
            title,
            selectors,
            color,
            force_id,
            json,
        } => run_group(&title, &selectors, color.as_deref(), force_id, json),
        Command::GroupAdd {
            group,
            selectors,
            force_id,
            json,
        } => run_group_add(&group, &selectors, force_id, json),
        Command::Ungroup {
            selectors,
            force_id,
            json,
        } => run_ungroup(&selectors, force_id, json),
        Command::UpdateGroup {
            group,
            title,
            color,
            collapsed,
            json,
        } => run_update_group(&group, title.as_deref(), color.as_deref(), collapsed, json),
        Command::UpdateTabs {
            selectors,
            change,
            force_id,
            json,
        } => run_update_tabs(&selectors, change, force_id, json),
        Command::Groups { json } => run_groups(json),
    }
}

fn parse_args(args: &[String]) -> Result<Command> {
    let Some(first) = args.first() else {
        return Ok(Command::List {
            json: false,
            mru: false,
        });
    };

    if first == "help"
        || first == "-h"
        || first == "--help"
        || args[1..].iter().any(|arg| arg == "-h" || arg == "--help")
    {
        return Ok(Command::Help);
    }

    if first == "version" || first == "--version" || first == "-V" {
        return Ok(Command::Version);
    }

    let rest = &args[1..];
    let parsed = match first.as_str() {
        "list" => parse_list(rest),
        "status" => parse_status(rest),
        "switch" => parse_switch(rest),
        "close" => parse_tab_command("close", rest, |selectors, force_id, json| {
            Command::Close {
                selectors,
                force_id,
                json,
            }
        }),
        "ungroup" => parse_tab_command("ungroup", rest, |selectors, force_id, json| {
            Command::Ungroup {
                selectors,
                force_id,
                json,
            }
        }),
        "pin" => parse_tab_command("pin", rest, |selectors, force_id, json| {
            Command::UpdateTabs {
                selectors,
                change: TabChange::Pin,
                force_id,
                json,
            }
        }),
        "unpin" => parse_tab_command("unpin", rest, |selectors, force_id, json| {
            Command::UpdateTabs {
                selectors,
                change: TabChange::Unpin,
                force_id,
                json,
            }
        }),
        "mute" => parse_tab_command("mute", rest, |selectors, force_id, json| {
            Command::UpdateTabs {
                selectors,
                change: TabChange::Mute,
                force_id,
                json,
            }
        }),
        "unmute" => parse_tab_command("unmute", rest, |selectors, force_id, json| {
            Command::UpdateTabs {
                selectors,
                change: TabChange::Unmute,
                force_id,
                json,
            }
        }),
        "move" => parse_move(rest),
        "move-group" => parse_move_group(rest),
        "group" => parse_group(rest),
        "update-group" => parse_update_group(rest),
        "groups" => parse_groups(rest),
        _ => Err(CliError::new(format!(
            "Unknown command: {first}. Run \"nostos --help\" for usage."
        ))),
    };
    // Bad arguments are a malformed request, distinct from runtime failures.
    parsed.map_err(|error| CliError::coded("invalid-message", error.to_string()))
}

fn parse_list(args: &[String]) -> Result<Command> {
    let mut json = false;
    let mut mru = false;
    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            "--mru" => mru = true,
            _ => {
                return Err(CliError::new(format!(
                    "Unknown option for \"list\": {arg}"
                )));
            }
        }
    }
    Ok(Command::List { json, mru })
}

fn parse_status(args: &[String]) -> Result<Command> {
    let mut json = false;
    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            _ => {
                return Err(CliError::new(format!(
                    "Unknown option for \"status\": {arg}"
                )));
            }
        }
    }
    Ok(Command::Status { json })
}

fn parse_switch(args: &[String]) -> Result<Command> {
    let mut force_id = false;
    let mut mru = false;
    let mut focus = false;
    let mut selectors: Vec<String> = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--id" => force_id = true,
            "--mru" => mru = true,
            "--focus" => focus = true,
            _ if arg.starts_with('-') => {
                return Err(CliError::new(format!(
                    "Unknown option for \"switch\": {arg}"
                )));
            }
            _ => selectors.push(arg.clone()),
        }
    }
    if selectors.len() != 1 {
        return Err(CliError::new(
            "\"switch\" needs exactly one tab selector. Run \"nostos --help\" for usage.",
        ));
    }
    Ok(Command::Switch {
        selector: selectors.remove(0),
        force_id,
        mru,
        focus,
    })
}

fn parse_tab_command(
    name: &str,
    args: &[String],
    make: impl FnOnce(Vec<String>, bool, bool) -> Command,
) -> Result<Command> {
    let mut json = false;
    let mut force_id = false;
    let mut selectors: Vec<String> = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            "--id" => force_id = true,
            _ if arg.starts_with('-') => {
                return Err(CliError::new(format!(
                    "Unknown option for \"{name}\": {arg}"
                )));
            }
            _ => selectors.push(arg.clone()),
        }
    }
    if selectors.is_empty() {
        return Err(CliError::new(format!(
            "\"{name}\" needs at least one tab selector."
        )));
    }
    Ok(make(selectors, force_id, json))
}

fn parse_move(args: &[String]) -> Result<Command> {
    let mut json = false;
    let mut force_id = false;
    let mut window = None;
    let mut index = None;
    let mut selectors: Vec<String> = Vec::new();
    let mut position = 0;
    while position < args.len() {
        match args[position].as_str() {
            "--json" => json = true,
            "--id" => force_id = true,
            "--window" => {
                let value = flag_value(args, &mut position, "--window")?;
                window = Some(parse_number(&value, "--window")?);
            }
            "--index" => {
                let value = flag_value(args, &mut position, "--index")?;
                let parsed = parse_number(&value, "--index")?;
                if parsed < -1 {
                    return Err(CliError::new(
                        "\"--index\" must be -1 or greater.",
                    ));
                }
                index = Some(parsed);
            }
            arg if arg.starts_with('-') => {
                return Err(CliError::new(format!(
                    "Unknown option for \"move\": {arg}"
                )));
            }
            arg => selectors.push(arg.to_string()),
        }
        position += 1;
    }
    if selectors.is_empty() {
        return Err(CliError::new(
            "\"move\" needs at least one tab selector.",
        ));
    }
    if window.is_none() && index.is_none() {
        return Err(CliError::new(
            "\"move\" needs --window, --index, or both.",
        ));
    }
    Ok(Command::Move {
        selectors,
        window,
        index,
        force_id,
        json,
    })
}

fn parse_move_group(args: &[String]) -> Result<Command> {
    let mut json = false;
    let mut index = None;
    let mut group = None;
    let mut position = 0;
    while position < args.len() {
        match args[position].as_str() {
            "--json" => json = true,
            "--index" => {
                let value = flag_value(args, &mut position, "--index")?;
                let parsed = parse_number(&value, "--index")?;
                if parsed < -1 {
                    return Err(CliError::new(
                        "\"--index\" must be -1 or greater.",
                    ));
                }
                index = Some(parsed);
            }
            arg if arg.starts_with('-') => {
                return Err(CliError::new(format!(
                    "Unknown option for \"move-group\": {arg}"
                )));
            }
            arg => {
                if group.is_some() {
                    return Err(CliError::new(format!(
                        "Unexpected argument for \"move-group\": {arg}"
                    )));
                }
                group = Some(arg.to_string());
            }
        }
        position += 1;
    }

    let Some(group) = group else {
        return Err(CliError::new("\"move-group\" needs a group name or id."));
    };
    let Some(index) = index else {
        return Err(CliError::new("\"move-group\" needs --index."));
    };
    Ok(Command::MoveGroup { group, index, json })
}

fn parse_group(args: &[String]) -> Result<Command> {
    let mut json = false;
    let mut add = false;
    let mut force_id = false;
    let mut color = None;
    let mut positionals: Vec<String> = Vec::new();
    let mut position = 0;
    while position < args.len() {
        match args[position].as_str() {
            "--json" => json = true,
            "--add" => add = true,
            "--id" => force_id = true,
            "--color" => {
                let value = flag_value(args, &mut position, "--color")?;
                validate_color(&value)?;
                color = Some(value);
            }
            arg if arg.starts_with('-') => {
                return Err(CliError::new(format!(
                    "Unknown option for \"group\": {arg}"
                )));
            }
            arg => positionals.push(arg.to_string()),
        }
        position += 1;
    }

    if add {
        if color.is_some() {
            return Err(CliError::new(
                "\"--color\" is only used when creating a group.",
            ));
        }
        if positionals.len() < 2 {
            return Err(CliError::new(
                "\"group --add\" needs a group name or id and at least one tab selector.",
            ));
        }
        let group = positionals.remove(0);
        return Ok(Command::GroupAdd {
            group,
            selectors: positionals,
            force_id,
            json,
        });
    }

    if positionals.len() < 2 {
        return Err(CliError::new(
            "\"group\" needs a group name and at least one tab selector.",
        ));
    }
    let title = positionals.remove(0);
    Ok(Command::Group {
        title,
        selectors: positionals,
        color,
        force_id,
        json,
    })
}

fn parse_update_group(args: &[String]) -> Result<Command> {
    let mut json = false;
    let mut collapsed = false;
    let mut title = None;
    let mut color = None;
    let mut group = None;
    let mut position = 0;
    while position < args.len() {
        match args[position].as_str() {
            "--json" => json = true,
            "--collapsed" => collapsed = true,
            "--title" => {
                title = Some(flag_value(args, &mut position, "--title")?);
            }
            "--color" => {
                let value = flag_value(args, &mut position, "--color")?;
                validate_color(&value)?;
                color = Some(value);
            }
            arg if arg.starts_with('-') => {
                return Err(CliError::new(format!(
                    "Unknown option for \"update-group\": {arg}"
                )));
            }
            arg => {
                if group.is_some() {
                    return Err(CliError::new(format!(
                        "Unexpected argument for \"update-group\": {arg}"
                    )));
                }
                group = Some(arg.to_string());
            }
        }
        position += 1;
    }

    let Some(group) = group else {
        return Err(CliError::new(
            "\"update-group\" needs a group name or id.",
        ));
    };
    if title.is_none() && color.is_none() && !collapsed {
        return Err(CliError::new(
            "\"update-group\" needs --title, --color, --collapsed, or a combination.",
        ));
    }
    Ok(Command::UpdateGroup {
        group,
        title,
        color,
        collapsed,
        json,
    })
}

fn parse_groups(args: &[String]) -> Result<Command> {
    let mut json = false;
    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            _ => {
                return Err(CliError::new(format!(
                    "Unknown option for \"groups\": {arg}"
                )));
            }
        }
    }
    Ok(Command::Groups { json })
}

fn flag_value(args: &[String], position: &mut usize, flag: &str) -> Result<String> {
    *position += 1;
    args.get(*position)
        .cloned()
        .ok_or_else(|| CliError::new(format!("\"{flag}\" needs a value.")))
}

fn parse_number(value: &str, flag: &str) -> Result<i64> {
    value.parse::<i64>().map_err(|_| {
        CliError::new(format!("\"{value}\" is not a valid number for {flag}."))
    })
}

fn validate_color(color: &str) -> Result<()> {
    if GROUP_COLORS.contains(&color) {
        return Ok(());
    }
    Err(CliError::new(format!(
        "Unknown group color \"{color}\". Valid colors: {}.",
        GROUP_COLORS.join(", ")
    )))
}

fn run_version() -> Result<()> {
    write_stdout(&format!(
        "nostos {} (protocol {})\n",
        env!("CARGO_PKG_VERSION"),
        protocol::PROTOCOL_VERSION
    ))
}

/// Reports what the app knows about itself and its producer without touching
/// Chrome. This is the first command to run when a script hits a version skew
/// or a missing connection.
fn run_status(json: bool) -> Result<()> {
    let timeout = command_timeout();
    let bridge = Bridge::connect(&socket_path()?, timeout)?;
    let hub_version = bridge
        .hello()
        .and_then(|hello| hello.hub_version.clone());
    let source = bridge.hello().and_then(|hello| hello.source.as_ref());

    if json {
        let mut chrome = serde_json::Map::new();
        chrome.insert("connected".to_string(), json!(source.is_some()));
        if let Some(source) = source {
            if let Some(source_id) = &source.source_id {
                chrome.insert("sourceId".to_string(), json!(source_id));
            }
            if let Some(profile_id) = &source.profile_id {
                chrome.insert("profileId".to_string(), json!(profile_id));
            }
            if let Some(extension_version) = &source.extension_version {
                chrome.insert("extensionVersion".to_string(), json!(extension_version));
            }
            if let Some(revision) = source.revision {
                chrome.insert("revision".to_string(), json!(revision));
            }
            if let Some(commands) = &source.commands {
                chrome.insert("commands".to_string(), json!(commands));
            }
        }
        let document = json!({
            "cli": env!("CARGO_PKG_VERSION"),
            "protocol": protocol::PROTOCOL_VERSION,
            "app": {
                "running": true,
                "hubVersion": hub_version,
            },
            "chrome": Value::Object(chrome),
        });
        let output = serde_json::to_string_pretty(&document)
            .map_err(|error| CliError::new(format!("Could not encode status: {error}")))?;
        write_stdout(&format!("{output}\n"))?;
        return Ok(());
    }

    let mut output = format!(
        "nostos {} (protocol {})\n",
        env!("CARGO_PKG_VERSION"),
        protocol::PROTOCOL_VERSION
    );
    output.push_str(&format!(
        "Nostos app: running{}\n",
        hub_version
            .as_deref()
            .map(|version| format!(" (hub {version})"))
            .unwrap_or_default()
    ));
    match source {
        Some(source) => {
            output.push_str("Chrome: connected\n");
            if let Some(source_id) = &source.source_id {
                output.push_str(&format!("  source: {source_id}\n"));
            }
            if let Some(profile_id) = &source.profile_id {
                output.push_str(&format!("  profile: {profile_id}\n"));
            }
            if let Some(extension_version) = &source.extension_version {
                output.push_str(&format!("  extension: {extension_version}\n"));
            }
            if let Some(revision) = source.revision {
                output.push_str(&format!("  revision: {revision}\n"));
            }
            if let Some(commands) = &source.commands {
                output.push_str(&format!("  commands: {}\n", commands.join(" ")));
            }
        }
        None => output.push_str("Chrome: not connected\n"),
    }
    write_stdout(&output)
}

fn run_list(json: bool, mru: bool) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let mut mark;
    let snapshot = bridge.take_snapshot(timeout)?;
    mark = Instant::now();
    trace::line(&format!(
        "snapshot: {} tabs, {} bytes",
        snapshot.parsed.tabs.len(),
        snapshot.line.len()
    ));
    if json {
        let raw = snapshot_with_positions(snapshot)?;
        trace::phase(&mut mark, "positions");
        let output = serde_json::to_string_pretty(&raw)
            .map_err(|error| CliError::new(format!("Could not encode the snapshot: {error}")))?;
        trace::phase(&mut mark, "pretty");
        write_stdout(&format!("{output}\n"))?;
        trace::phase(&mut mark, "write");
    } else {
        print_tabs(&snapshot, mru)?;
        trace::phase(&mut mark, "render+write");
    }
    Ok(())
}

/// Adds the 1-based sidebar position to every tab. Positions are the numbers
/// selectors accept; the array order stays as received (most recently used).
/// The snapshot's JSON line is parsed back into a value here, so the common
/// commands never pay for a generic value tree.
fn snapshot_with_positions(snapshot: ConnectedSnapshot) -> Result<Value> {
    let ConnectedSnapshot { line, parsed } = snapshot;
    let mut raw: Value = serde_json::from_str(&line)
        .map_err(|error| CliError::new(format!("Could not re-read the snapshot: {error}")))?;
    let mut ordered: Vec<&TabSummary> = parsed.tabs.iter().collect();
    ordered.sort_by_key(|tab| (tab.window_id, tab.index));
    let positions: HashMap<i64, usize> = ordered
        .iter()
        .enumerate()
        .map(|(position, tab)| (tab.id, position + 1))
        .collect();

    if let Some(tabs) = raw.get_mut("tabs").and_then(|tabs| tabs.as_array_mut()) {
        for tab in tabs {
            let Some(id) = tab.get("id").and_then(|id| id.as_i64()) else {
                continue;
            };
            let Some(position) = positions.get(&id) else {
                continue;
            };
            if let Some(object) = tab.as_object_mut() {
                object.insert("position".to_string(), json!(position));
            }
        }
    }
    Ok(raw)
}

fn run_switch(selector: &str, force_id: bool, mru: bool, focus: bool) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let mut mark;
    let resolved = {
        let snapshot = bridge.wait_for_snapshot(timeout)?;
        mark = Instant::now();
        let tab = resolve_tab(snapshot, selector, force_id, mru)?;
        trace::phase(&mut mark, "resolve");
        ResolvedTab {
            id: tab.id,
            window_id: tab.window_id,
            title: tab_title(tab),
            host: display_host(&tab.url),
        }
    };
    // Scripts usually call switch precisely because they do not want Chrome to
    // interrupt whatever the user is doing; --focus restores the raise.
    let outcome = bridge.run_command(
        "activate-tab",
        json!({
            "tabId": resolved.id,
            "windowId": resolved.window_id,
            "focusWindow": focus,
        }),
        timeout,
    )?;
    ensure_command_ok(&outcome)?;
    write_stdout(&format!(
        "Switched to {} ({})\n",
        resolved.title, resolved.host
    ))?;
    trace::phase(&mut mark, "output");
    Ok(())
}

/// Connects, waits for a snapshot, and resolves every selector against
/// sidebar order, the default output of `nostos list`. Repeated selectors for
/// the same tab collapse into one. `force_id` treats every selector as a tab
/// id, the only unambiguous form when tab ids can coincide with list numbers.
fn connect_and_resolve(
    selectors: &[String],
    force_id: bool,
) -> Result<(Bridge, Vec<SelectedTab>, Duration)> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let mut mark;
    let selected = {
        let snapshot = bridge.wait_for_snapshot(timeout)?;
        mark = Instant::now();
        resolve_selectors(snapshot, selectors, force_id)?
    };
    trace::phase(&mut mark, "resolve");
    Ok((bridge, selected, timeout))
}

fn resolve_selectors(
    snapshot: &ConnectedSnapshot,
    selectors: &[String],
    force_id: bool,
) -> Result<Vec<SelectedTab>> {
    let mut selected: Vec<SelectedTab> = Vec::new();
    for selector in selectors {
        let tab = resolve_tab(snapshot, selector, force_id, false)?;
        if !selected.iter().any(|existing| existing.id == tab.id) {
            selected.push(SelectedTab {
                id: tab.id,
                window_id: tab.window_id,
            });
        }
    }
    Ok(selected)
}

fn selected_ids(selected: &[SelectedTab]) -> Vec<i64> {
    selected.iter().map(|tab| tab.id).collect()
}

fn run_close(selectors: &[String], force_id: bool, json: bool) -> Result<()> {
    let (mut bridge, selected, timeout) = connect_and_resolve(selectors, force_id)?;
    let outcome = bridge.run_command(
        "close-tabs",
        json!({ "tabIds": selected_ids(&selected) }),
        timeout,
    )?;
    print_tab_summary(&outcome, json, "Closed")?;
    finish_command(&outcome, json)
}

fn run_ungroup(selectors: &[String], force_id: bool, json: bool) -> Result<()> {
    let (mut bridge, selected, timeout) = connect_and_resolve(selectors, force_id)?;
    let outcome = bridge.run_command(
        "ungroup-tabs",
        json!({ "tabIds": selected_ids(&selected) }),
        timeout,
    )?;
    print_tab_summary(&outcome, json, "Ungrouped")?;
    finish_command(&outcome, json)
}

fn run_move(
    selectors: &[String],
    window: Option<i64>,
    index: Option<i64>,
    force_id: bool,
    json: bool,
) -> Result<()> {
    let (mut bridge, selected, timeout) = connect_and_resolve(selectors, force_id)?;
    let mut destination = serde_json::Map::new();
    if let Some(window) = window {
        destination.insert("windowId".to_string(), json!(window));
    }
    if let Some(index) = index {
        destination.insert("index".to_string(), json!(index));
    }
    let outcome = bridge.run_command(
        "move-tabs",
        json!({
            "tabIds": selected_ids(&selected),
            "destination": Value::Object(destination),
        }),
        timeout,
    )?;
    print_tab_summary(&outcome, json, "Moved")?;
    finish_command(&outcome, json)
}

fn run_group(
    title: &str,
    selectors: &[String],
    color: Option<&str>,
    force_id: bool,
    json: bool,
) -> Result<()> {
    let (mut bridge, selected, timeout) = connect_and_resolve(selectors, force_id)?;
    let mut fields = json!({
        "tabIds": selected_ids(&selected),
        "title": title,
        "windowPolicy": "per-window",
    });
    if let Some(color) = color {
        fields["color"] = json!(color);
    }
    let outcome = bridge.run_command("create-group", fields, timeout)?;
    if !json {
        write_created_groups(&outcome, title, color)?;
        write_group_failures(&outcome)?;
    }
    finish_command(&outcome, json)
}

fn run_move_group(group: &str, index: i64, json: bool) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let resolved = {
        let snapshot = bridge.wait_for_snapshot(timeout)?;
        resolve_group(snapshot, group, None)?
    };
    let outcome = bridge.run_command(
        "move-group",
        json!({
            "groupId": resolved.id,
            "expectedWindowId": resolved.window_id,
            "index": index,
        }),
        timeout,
    )?;
    if !json && outcome.parsed.ok {
        let observed = outcome.raw["result"]["index"]
            .as_i64()
            .unwrap_or(index);
        write_stdout(&format!(
            "Moved group {} \"{}\" to position {observed}.\n",
            resolved.id, resolved.title
        ))?;
    }
    finish_command(&outcome, json)
}

fn run_group_add(
    group: &str,
    selectors: &[String],
    force_id: bool,
    json: bool,
) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let (selected, resolved) = {
        let snapshot = bridge.wait_for_snapshot(timeout)?;
        let selected = resolve_selectors(snapshot, selectors, force_id)?;
        let window_id = selected.first().map(|tab| tab.window_id);
        let resolved = resolve_group(snapshot, group, window_id)?;
        (selected, resolved)
    };
    if selected
        .iter()
        .any(|tab| tab.window_id != resolved.window_id)
    {
        return Err(CliError::new(format!(
            "Group {} is in window {}; every selected tab must be in that window.",
            resolved.id, resolved.window_id
        )));
    }
    let outcome = bridge.run_command(
        "add-to-group",
        json!({
            "groupId": resolved.id,
            "expectedWindowId": resolved.window_id,
            "tabIds": selected_ids(&selected),
        }),
        timeout,
    )?;
    if !json && outcome.parsed.ok {
        write_stdout(&format!(
            "Added {} to group {} ({}).\n",
            count_phrase(selected.len(), "tab"),
            resolved.id,
            resolved.title
        ))?;
    } else if !json {
        print_tab_summary(&outcome, json, "Added")?;
    }
    finish_command(&outcome, json)
}

fn run_update_group(
    group: &str,
    title: Option<&str>,
    color: Option<&str>,
    collapsed: bool,
    json: bool,
) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let resolved = {
        let snapshot = bridge.wait_for_snapshot(timeout)?;
        resolve_group(snapshot, group, None)?
    };
    let mut changes = serde_json::Map::new();
    if let Some(title) = title {
        changes.insert("title".to_string(), json!(title));
    }
    if let Some(color) = color {
        changes.insert("color".to_string(), json!(color));
    }
    if collapsed {
        changes.insert("collapsed".to_string(), json!(true));
    }
    let outcome = bridge.run_command(
        "update-group",
        json!({
            "groupId": resolved.id,
            "expectedWindowId": resolved.window_id,
            "changes": Value::Object(changes),
        }),
        timeout,
    )?;
    if !json && outcome.parsed.ok {
        write_stdout(&format!(
            "Updated group {} ({}).\n",
            resolved.id, resolved.title
        ))?;
    }
    finish_command(&outcome, json)
}

fn run_update_tabs(
    selectors: &[String],
    change: TabChange,
    force_id: bool,
    json: bool,
) -> Result<()> {
    let (mut bridge, selected, timeout) = connect_and_resolve(selectors, force_id)?;
    let (field, value, verb) = match change {
        TabChange::Pin => ("pinned", true, "Pinned"),
        TabChange::Unpin => ("pinned", false, "Unpinned"),
        TabChange::Mute => ("muted", true, "Muted"),
        TabChange::Unmute => ("muted", false, "Unmuted"),
    };
    let mut changes = serde_json::Map::new();
    changes.insert(field.to_string(), json!(value));
    let outcome = bridge.run_command(
        "update-tabs",
        json!({
            "tabIds": selected_ids(&selected),
            "changes": Value::Object(changes),
        }),
        timeout,
    )?;
    print_tab_summary(&outcome, json, verb)?;
    finish_command(&outcome, json)
}

fn run_groups(json: bool) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let snapshot = bridge.wait_for_snapshot(timeout)?;
    if json {
        let entries = group_entries(snapshot);
        let output = serde_json::to_string_pretty(&entries)
            .map_err(|error| CliError::new(format!("Could not encode groups: {error}")))?;
        write_stdout(&format!("{output}\n"))?;
        return Ok(());
    }

    let mut output = String::new();
    for group in &snapshot.parsed.groups {
        let members = group_member_ids(snapshot, group.id);
        let collapsed = if group.collapsed { ", collapsed" } else { "" };
        output.push_str(&format!(
            "{}  {} ({}, {}, window {}{})\n",
            group.id,
            group_display_title(group),
            group.color,
            count_phrase(members.len(), "tab"),
            group.window_id,
            collapsed
        ));
    }
    write_stdout(&output)
}

fn print_tab_summary(outcome: &CommandOutcome, json: bool, verb: &str) -> Result<()> {
    if json {
        return Ok(());
    }
    let succeeded = successful_tab_count(outcome);
    if succeeded > 0 {
        write_stdout(&count_message(verb, succeeded, "tab"))?;
    }
    write_item_failures(outcome)
}

fn finish_command(outcome: &CommandOutcome, json: bool) -> Result<()> {
    if json {
        let output = serde_json::to_string_pretty(&outcome.raw).map_err(|error| {
            CliError::new(format!("Could not encode the command result: {error}"))
        })?;
        write_stdout(&format!("{output}\n"))?;
        if outcome.parsed.ok {
            return Ok(());
        }
        let message = match &outcome.parsed.error {
            Some(error) => describe_protocol_error(error),
            None => "The command failed without a detailed error.".to_string(),
        };
        let code = outcome
            .parsed
            .error
            .as_ref()
            .map(|error| error.code.clone())
            .unwrap_or_else(|| "command-failed".to_string());
        return Err(CliError::reported(code, message));
    }
    ensure_command_ok(outcome)
}

fn ensure_command_ok(outcome: &CommandOutcome) -> Result<()> {
    if outcome.parsed.ok {
        return Ok(());
    }
    Err(CliError::new(match &outcome.parsed.error {
        Some(error) => describe_protocol_error(error),
        None => "The command failed without a detailed error.".to_string(),
    }))
}

fn describe_protocol_error(error: &ProtocolError) -> String {
    if error.code.is_empty() || error.message.contains(&error.code) {
        error.message.clone()
    } else {
        format!("{} ({})", error.message, error.code)
    }
}

fn result_items<'a>(outcome: &'a CommandOutcome, key: &str) -> &'a [Value] {
    outcome
        .raw
        .get("result")
        .and_then(|result| result.get(key))
        .and_then(|items| items.as_array())
        .map(|items| items.as_slice())
        .unwrap_or(&[])
}

fn successful_tab_count(outcome: &CommandOutcome) -> usize {
    result_items(outcome, "tabs")
        .iter()
        .filter(|item| item["ok"] == true)
        .count()
}

/// Reports each created group with its id, in request order, so callers do
/// not need another snapshot to learn what was made.
fn write_created_groups(
    outcome: &CommandOutcome,
    title: &str,
    color: Option<&str>,
) -> Result<()> {
    for item in result_items(outcome, "groups") {
        if item["ok"] != true {
            continue;
        }
        let group_id = item["groupId"].as_i64().unwrap_or_default();
        let window_id = item["windowId"].as_i64().unwrap_or_default();
        let tab_count = item["tabIds"]
            .as_array()
            .map(|tab_ids| tab_ids.len())
            .unwrap_or(0);
        let color = color
            .map(|color| format!("{color}, "))
            .unwrap_or_default();
        write_stdout(&format!(
            "Created group {group_id} \"{title}\" ({color}{}, window {window_id})\n",
            count_phrase(tab_count, "tab")
        ))?;
    }
    Ok(())
}

fn item_error(item: &Value) -> String {
    let error = &item["error"];
    let message = error["message"].as_str().unwrap_or("The command failed.");
    let code = error["code"].as_str().unwrap_or("command-failed");
    format!("{message} ({code})")
}

fn write_item_failures(outcome: &CommandOutcome) -> Result<()> {
    for item in result_items(outcome, "tabs") {
        if item["ok"] == true {
            continue;
        }
        let tab_id = item["tabId"]
            .as_i64()
            .map(|id| id.to_string())
            .unwrap_or_else(|| "?".to_string());
        write_stderr(&format!("nostos: tab {tab_id}: {}\n", item_error(item)))?;
    }
    Ok(())
}

fn write_group_failures(outcome: &CommandOutcome) -> Result<()> {
    for item in result_items(outcome, "groups") {
        if item["ok"] == true {
            continue;
        }
        let window_id = item["windowId"]
            .as_i64()
            .map(|id| id.to_string())
            .unwrap_or_else(|| "?".to_string());
        write_stderr(&format!(
            "nostos: window {window_id}: {}\n",
            item_error(item)
        ))?;
    }
    Ok(())
}

fn count_message(verb: &str, count: usize, noun: &str) -> String {
    if count == 1 {
        format!("{verb} 1 {noun}.\n")
    } else {
        format!("{verb} {count} {noun}s.\n")
    }
}

fn count_phrase(count: usize, noun: &str) -> String {
    if count == 1 {
        format!("1 {noun}")
    } else {
        format!("{count} {noun}s")
    }
}

struct ResolvedTab {
    id: i64,
    window_id: i64,
    title: String,
    host: String,
}

struct SelectedTab {
    id: i64,
    window_id: i64,
}

struct ResolvedGroup {
    id: i64,
    window_id: i64,
    title: String,
}

/// Resolves a group by numeric id first, then by a case-insensitive title
/// substring. `window_id` scopes title matches for commands that act on tabs.
fn resolve_group(
    snapshot: &ConnectedSnapshot,
    selector: &str,
    window_id: Option<i64>,
) -> Result<ResolvedGroup> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err(CliError::coded(
            "invalid-message",
            "A group selector cannot be empty.",
        ));
    }

    let in_window =
        |group: &TabGroup| window_id.map_or(true, |window| group.window_id == window);

    if let Ok(id) = trimmed.parse::<i64>() {
        if let Some(group) = snapshot.parsed.groups.iter().find(|group| group.id == id) {
            if !in_window(group) {
                return Err(CliError::coded(
                    "stale-window",
                    format!(
                        "Group {id} is in window {}, not window {}.",
                        group.window_id,
                        window_id.unwrap_or_default()
                    ),
                ));
            }
            return Ok(resolved_group(group));
        }
    }

    let needle = trimmed.to_lowercase();
    let matches: Vec<&TabGroup> = snapshot
        .parsed
        .groups
        .iter()
        .filter(|group| in_window(group))
        .filter(|group| group.title.to_lowercase().contains(&needle))
        .collect();
    if matches.is_empty() {
        return Err(CliError::coded(
            "group-not-found",
            format!("No open group matches \"{selector}\"."),
        ));
    }
    if matches.len() > 1 {
        let mut message = format!("\"{selector}\" matches {} groups:", matches.len());
        for group in &matches {
            message.push_str(&format!(
                "\n  {}  {} (window {})",
                group.id,
                group_display_title(group),
                group.window_id
            ));
        }
        message.push_str("\nUse a group id or a narrower name.");
        return Err(CliError::coded("ambiguous-match", message));
    }
    Ok(resolved_group(matches[0]))
}

fn resolved_group(group: &TabGroup) -> ResolvedGroup {
    ResolvedGroup {
        id: group.id,
        window_id: group.window_id,
        title: group_display_title(group),
    }
}

fn group_display_title(group: &TabGroup) -> String {
    let title = clean_text(&group.title);
    let title = title.trim();
    if title.is_empty() {
        "(untitled)".to_string()
    } else {
        title.to_string()
    }
}

fn group_member_ids(snapshot: &ConnectedSnapshot, group_id: i64) -> Vec<i64> {
    let mut members: Vec<&TabSummary> = snapshot
        .parsed
        .tabs
        .iter()
        .filter(|tab| tab.group_id == Some(group_id))
        .collect();
    members.sort_by_key(|tab| (tab.window_id, tab.index));
    members.iter().map(|tab| tab.id).collect()
}

fn group_entries(snapshot: &ConnectedSnapshot) -> Vec<Value> {
    let mut groups: Vec<&TabGroup> = snapshot.parsed.groups.iter().collect();
    groups.sort_by_key(|group| (group.window_id, group.id));
    groups
        .iter()
        .map(|group| {
            json!({
                "id": group.id,
                "windowId": group.window_id,
                "title": group.title,
                "color": group.color,
                "collapsed": group.collapsed,
                "tabIds": group_member_ids(snapshot, group.id),
            })
        })
        .collect()
}

/// The tabs in the requested order. Sidebar order is Chrome's tab strip
/// order: windows ascending by id, tabs by index within each window. The
/// snapshot itself arrives in most-recently-used order.
fn ordered_tabs(snapshot: &ConnectedSnapshot, mru: bool) -> Vec<&TabSummary> {
    let mut tabs: Vec<&TabSummary> = snapshot.parsed.tabs.iter().collect();
    if !mru {
        tabs.sort_by_key(|tab| (tab.window_id, tab.index));
    }
    tabs
}

fn resolve_tab<'a>(
    snapshot: &'a ConnectedSnapshot,
    selector: &str,
    force_id: bool,
    mru: bool,
) -> Result<&'a TabSummary> {
    let tabs = ordered_tabs(snapshot, mru);
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err(CliError::coded(
            "invalid-message",
            "\"switch\" needs a non-empty tab selector.",
        ));
    }

    let numeric = trimmed.bytes().all(|byte| byte.is_ascii_digit());
    if force_id {
        if !numeric {
            return Err(CliError::coded(
                "invalid-message",
                format!("\"{selector}\" is not a tab id."),
            ));
        }
        let Ok(id) = trimmed.parse::<i64>() else {
            return Err(CliError::coded(
                "tab-not-found",
                format!("No open tab has id {trimmed}."),
            ));
        };
        return tabs
            .iter()
            .find(|tab| tab.id == id)
            .copied()
            .ok_or_else(|| {
                CliError::coded("tab-not-found", format!("No open tab has id {id}."))
            });
    }

    if numeric {
        if let Ok(number) = trimmed.parse::<i64>() {
            if number >= 1 && (number as usize) <= tabs.len() {
                return Ok(tabs[number as usize - 1]);
            }
            if let Some(tab) = tabs.iter().find(|tab| tab.id == number).copied() {
                return Ok(tab);
            }
            return Err(CliError::coded(
                "tab-not-found",
                format!(
                    "There is no tab {number}. Run \"nostos list\" to see the current tabs."
                ),
            ));
        }
        return Err(CliError::coded(
            "tab-not-found",
            format!(
                "There is no tab {trimmed}. Run \"nostos list\" to see the current tabs."
            ),
        ));
    }

    let needle = trimmed.to_lowercase();
    let matches: Vec<(&TabSummary, usize)> = tabs
        .iter()
        .enumerate()
        .filter(|(_, tab)| {
            format!("{}\n{}", tab.title, tab.url)
                .to_lowercase()
                .contains(&needle)
        })
        .map(|(index, tab)| (*tab, index))
        .collect();
    if matches.is_empty() {
        return Err(CliError::coded(
            "tab-not-found",
            format!("No open tab matches \"{selector}\"."),
        ));
    }
    if matches.len() > 1 {
        let mut message = format!("\"{selector}\" matches {} tabs:", matches.len());
        for (tab, index) in &matches {
            message.push_str(&format!(
                "\n  {}  {} ({})",
                index + 1,
                tab_title(tab),
                display_host(&tab.url)
            ));
        }
        message.push_str("\nUse a number from the list or narrow the text.");
        return Err(CliError::coded("ambiguous-match", message));
    }
    Ok(matches[0].0)
}

fn print_tabs(snapshot: &ConnectedSnapshot, mru: bool) -> Result<()> {
    let tabs = &snapshot.parsed.tabs;
    let width = tabs.len().to_string().len();
    let groups: HashMap<i64, &TabGroup> = snapshot
        .parsed
        .groups
        .iter()
        .map(|group| (group.id, group))
        .collect();
    let mut output = String::new();

    if mru {
        for (index, tab) in tabs.iter().enumerate() {
            let group = tab.group_id.and_then(|id| groups.get(&id).copied());
            output.push_str(&tab_line(
                index + 1,
                width,
                tab,
                snapshot.parsed.active_tab_id == Some(tab.id),
                group,
            ));
        }
    } else {
        let mut current_window = None;
        for (index, tab) in ordered_tabs(snapshot, false).iter().enumerate() {
            if current_window != Some(tab.window_id) {
                output.push_str(&format!("Window {}\n", tab.window_id));
                current_window = Some(tab.window_id);
            }
            let group = tab.group_id.and_then(|id| groups.get(&id).copied());
            output.push_str(&tab_line(
                index + 1,
                width,
                tab,
                snapshot.parsed.active_tab_id == Some(tab.id),
                group,
            ));
        }
    }

    write_stdout(&output)
}

fn tab_line(
    number: usize,
    width: usize,
    tab: &TabSummary,
    active: bool,
    group: Option<&TabGroup>,
) -> String {
    let marker = if active { '*' } else { ' ' };
    let mut label = String::new();
    if let Some(group) = group {
        label.push_str(&group_label(group));
        label.push(' ');
    }
    label.push_str(&tab_title(tab));

    let states = tab_states(tab);
    let annotations = if states.is_empty() {
        String::new()
    } else {
        format!(" [{}]", states.join(", "))
    };

    format!(
        "{marker} {number:>width$}  {label} ({}){annotations}\n",
        display_host(&tab.url)
    )
}

fn group_label(group: &TabGroup) -> String {
    let title = clean_text(&group.title);
    let title = title.trim();
    if title.is_empty() {
        format!("[group {}]", group.id)
    } else {
        format!("[{title}]")
    }
}

fn tab_states(tab: &TabSummary) -> Vec<&'static str> {
    let mut states = Vec::new();
    if tab.pinned {
        states.push("pinned");
    }
    if tab.muted {
        states.push("muted");
    }
    if tab.audible {
        states.push("audible");
    }
    if tab.discarded {
        states.push("discarded");
    }
    states
}

fn tab_title(tab: &TabSummary) -> String {
    let title = clean_text(&tab.title);
    let title = title.trim();
    if title.is_empty() {
        "(untitled)".to_string()
    } else {
        title.to_string()
    }
}

fn clean_text(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect()
}

fn display_host(url: &str) -> String {
    let cleaned = clean_text(url);
    if let Some((scheme, rest)) = split_scheme(&cleaned) {
        if let Some(after_slashes) = rest.strip_prefix("//") {
            let authority = after_slashes
                .split(['/', '?', '#'])
                .next()
                .unwrap_or_default();
            let host = authority.rsplit('@').next().unwrap_or(authority);
            if !host.is_empty() {
                return host.to_string();
            }
        }
        return format!("{scheme}:");
    }
    cleaned
}

fn split_scheme(value: &str) -> Option<(&str, &str)> {
    let colon = value.find(':')?;
    let scheme = &value[..colon];
    let mut characters = scheme.chars();
    match characters.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return None,
    }
    if !characters.all(|character| {
        character.is_ascii_alphanumeric() || matches!(character, '+' | '-' | '.')
    }) {
        return None;
    }
    Some((scheme, &value[colon + 1..]))
}

fn socket_path() -> Result<PathBuf> {
    if let Some(path) = env::var_os("NOSTOS_SOCKET_PATH") {
        return Ok(PathBuf::from(path));
    }
    let home = env::var_os("HOME").ok_or_else(|| {
        CliError::new("HOME is not set; set NOSTOS_SOCKET_PATH instead.")
    })?;
    Ok(PathBuf::from(home).join(".nostos-switcher-swift.sock"))
}

fn command_timeout() -> Duration {
    env::var("NOSTOS_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|milliseconds| Duration::from_secs_f64(milliseconds / 1000.0))
        .unwrap_or(Duration::from_millis(DEFAULT_TIMEOUT_MS))
}
