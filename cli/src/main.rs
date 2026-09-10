mod bridge;
mod protocol;

use std::env;
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use bridge::{Bridge, ConnectedSnapshot};
use protocol::TabSummary;

const DEFAULT_TIMEOUT_MS: u64 = 3000;

const HELP: &str = r#"Nostos tab switcher

Usage:
  nostos list [--json]
  nostos switch <selector> [--id]

Commands:
  list                 List open tabs, most recently used first
  switch <selector>    Activate a tab

Selectors:
  2                    Tab numbered 2 in "nostos list" output
  47                   A tab id when it is not a valid list number
  gmail                A tab whose title or URL contains "gmail"

Options:
  --json               Print the full snapshot as JSON (list only)
  --id                 Treat the selector as a tab id
  -h, --help           Show this help
"#;

#[derive(Debug)]
pub struct CliError(String);

impl CliError {
    pub fn new(message: impl Into<String>) -> Self {
        CliError(message.into())
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for CliError {}

pub type Result<T> = std::result::Result<T, CliError>;

enum Command {
    Help,
    List { json: bool },
    Switch { selector: String, force_id: bool },
}

fn main() {
    if let Err(error) = run() {
        let _ = writeln!(std::io::stderr(), "nostos: {error}");
        std::process::exit(1);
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

fn run() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match parse_args(&args)? {
        Command::Help => {
            write_stdout(HELP)
        }
        Command::List { json } => run_list(json),
        Command::Switch { selector, force_id } => run_switch(&selector, force_id),
    }
}

fn parse_args(args: &[String]) -> Result<Command> {
    let Some(first) = args.first() else {
        return Ok(Command::List { json: false });
    };

    if first == "help" || first == "-h" || first == "--help" {
        return Ok(Command::Help);
    }

    if first == "list" {
        let mut json = false;
        for arg in &args[1..] {
            match arg.as_str() {
                "--json" => json = true,
                "-h" | "--help" => return Ok(Command::Help),
                _ => {
                    return Err(CliError::new(format!(
                        "Unknown option for \"list\": {arg}"
                    )));
                }
            }
        }
        return Ok(Command::List { json });
    }

    if first == "switch" {
        let mut force_id = false;
        let mut selectors: Vec<&String> = Vec::new();
        for arg in &args[1..] {
            match arg.as_str() {
                "--id" => force_id = true,
                "-h" | "--help" => return Ok(Command::Help),
                _ if arg.starts_with('-') => {
                    return Err(CliError::new(format!(
                        "Unknown option for \"switch\": {arg}"
                    )));
                }
                _ => selectors.push(arg),
            }
        }
        if selectors.len() != 1 {
            return Err(CliError::new(
                "\"switch\" needs exactly one tab selector. Run \"nostos --help\" for usage.",
            ));
        }
        return Ok(Command::Switch {
            selector: selectors[0].clone(),
            force_id,
        });
    }

    Err(CliError::new(format!(
        "Unknown command: {first}. Run \"nostos --help\" for usage."
    )))
}

fn run_list(json: bool) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let snapshot = bridge.wait_for_snapshot(timeout)?;
    if json {
        let output = serde_json::to_string_pretty(&snapshot.raw)
            .map_err(|error| CliError::new(format!("Could not encode the snapshot: {error}")))?;
        write_stdout(&format!("{output}\n"))?;
    } else {
        print_tabs(snapshot)?;
    }
    Ok(())
}

fn run_switch(selector: &str, force_id: bool) -> Result<()> {
    let timeout = command_timeout();
    let mut bridge = Bridge::connect(&socket_path()?, timeout)?;
    let resolved = {
        let snapshot = bridge.wait_for_snapshot(timeout)?;
        let tab = resolve_tab(snapshot, selector, force_id)?;
        ResolvedTab {
            id: tab.id,
            title: tab_title(tab),
            host: display_host(&tab.url),
        }
    };
    bridge.activate(resolved.id, timeout)?;
    write_stdout(&format!(
        "Switched to {} ({})\n",
        resolved.title, resolved.host
    ))?;
    Ok(())
}

struct ResolvedTab {
    id: i64,
    title: String,
    host: String,
}

fn resolve_tab<'a>(
    snapshot: &'a ConnectedSnapshot,
    selector: &str,
    force_id: bool,
) -> Result<&'a TabSummary> {
    let tabs = &snapshot.parsed.tabs;
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err(CliError::new("\"switch\" needs a non-empty tab selector."));
    }

    let numeric = trimmed.bytes().all(|byte| byte.is_ascii_digit());
    if force_id {
        if !numeric {
            return Err(CliError::new(format!("\"{selector}\" is not a tab id.")));
        }
        let Ok(id) = trimmed.parse::<i64>() else {
            return Err(CliError::new(format!("No open tab has id {trimmed}.")));
        };
        return tabs
            .iter()
            .find(|tab| tab.id == id)
            .ok_or_else(|| CliError::new(format!("No open tab has id {id}.")));
    }

    if numeric {
        if let Ok(number) = trimmed.parse::<i64>() {
            if number >= 1 && (number as usize) <= tabs.len() {
                return Ok(&tabs[number as usize - 1]);
            }
            if let Some(tab) = tabs.iter().find(|tab| tab.id == number) {
                return Ok(tab);
            }
            return Err(CliError::new(format!(
                "There is no tab {number}. Run \"nostos list\" to see the current tabs."
            )));
        }
        return Err(CliError::new(format!(
            "There is no tab {trimmed}. Run \"nostos list\" to see the current tabs."
        )));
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
        .map(|(index, tab)| (tab, index))
        .collect();
    if matches.is_empty() {
        return Err(CliError::new(format!(
            "No open tab matches \"{selector}\"."
        )));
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
        return Err(CliError::new(message));
    }
    Ok(matches[0].0)
}

fn print_tabs(snapshot: &ConnectedSnapshot) -> Result<()> {
    let tabs = &snapshot.parsed.tabs;
    let width = tabs.len().to_string().len();
    let mut output = String::new();
    for (index, tab) in tabs.iter().enumerate() {
        let marker = if snapshot.parsed.active_tab_id == Some(tab.id) {
            '*'
        } else {
            ' '
        };
        output.push_str(&format!(
            "{marker} {:>width$}  {} ({})\n",
            index + 1,
            tab_title(tab),
            display_host(&tab.url),
            width = width
        ));
    }
    write_stdout(&output)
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
