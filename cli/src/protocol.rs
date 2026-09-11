use serde::Deserialize;
use serde_json::Value;

/// The protocol version this CLI implements: the version 1 hello protocol.
pub const PROTOCOL_VERSION: u32 = 1;

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSummary {
    pub id: i64,
    pub window_id: i64,
    pub index: i64,
    pub active: bool,
    pub pinned: bool,
    pub group_id: Option<i64>,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub audible: bool,
    #[serde(default)]
    pub discarded: bool,
    pub title: String,
    pub url: String,
    pub fav_icon_url: Option<String>,
    pub preview_captured_at: Option<f64>,
    pub last_accessed: f64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabGroup {
    pub id: i64,
    pub window_id: i64,
    pub title: String,
    pub color: String,
    pub collapsed: bool,
}

/// A tab snapshot. Version 1 snapshots always carry the identity fields.
/// `sourceId` is parsed into an `Option` so a snapshot that lacks it can be
/// reported as such instead of being discarded; every command needs it.
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub generated_at: f64,
    pub active_tab_id: Option<i64>,
    #[serde(default)]
    pub groups: Vec<TabGroup>,
    pub tabs: Vec<TabSummary>,
    pub source_id: Option<String>,
    pub profile_id: String,
    pub revision: i64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloResult {
    pub ok: bool,
    pub version: Option<u32>,
    pub hub_version: Option<String>,
    pub source: Option<SourceStatus>,
    pub error: Option<ProtocolError>,
}

/// The connected producer's identity, as reported with `hello-result`.
/// Phase 1 additions are optional; an older app omits them.
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceStatus {
    pub source_id: Option<String>,
    pub profile_id: Option<String>,
    pub extension_version: Option<String>,
    pub revision: Option<i64>,
    pub commands: Option<Vec<String>>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    pub request_id: String,
    pub command: String,
    pub source_id: Option<String>,
    pub ok: bool,
    pub error: Option<ProtocolError>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ProtocolError {
    pub code: String,
    pub message: String,
}

pub fn parse_snapshot(value: &Value) -> Option<Snapshot> {
    if message_type(value) != Some("tabs-snapshot") {
        return None;
    }
    serde_json::from_value(value.clone()).ok()
}

pub fn parse_hello_result(value: &Value) -> Option<HelloResult> {
    if message_type(value) != Some("hello-result") {
        return None;
    }
    serde_json::from_value(value.clone()).ok()
}

pub fn parse_command_result(value: &Value) -> Option<CommandResult> {
    if message_type(value) != Some("command-result") {
        return None;
    }
    serde_json::from_value(value.clone()).ok()
}

/// A per-process client instance id, for example `nostos-1f6c...`.
pub fn instance_id() -> String {
    format!("nostos-{}", hex(&random_bytes()))
}

/// A client-generated ULID for correlating commands on one connection.
pub fn request_id() -> String {
    let mut bytes = random_bytes();
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    bytes[..6].copy_from_slice(&millis.to_be_bytes()[2..]);
    encode_ulid(bytes)
}

fn message_type(value: &Value) -> Option<&str> {
    value.get("type")?.as_str()
}

fn random_bytes() -> [u8; 16] {
    let mut bytes = [0u8; 16];
    if std::fs::File::open("/dev/urandom")
        .and_then(|mut file| std::io::Read::read_exact(&mut file, &mut bytes))
        .is_ok()
    {
        return bytes;
    }
    // /dev/urandom is always present on macOS; this only keeps the id unique
    // if it cannot be opened.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let seed = nanos ^ ((std::process::id() as u128) << 64) ^ (bytes.as_ptr() as usize as u128);
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = (seed >> ((index * 8) % 128)) as u8;
    }
    bytes
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(DIGITS[(byte >> 4) as usize] as char);
        output.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    output
}

/// Encodes 16 bytes as 26 Crockford base32 characters, the ULID form.
fn encode_ulid(bytes: [u8; 16]) -> String {
    const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut value = u128::from_be_bytes(bytes);
    let mut output = [0u8; 26];
    for slot in output.iter_mut().rev() {
        *slot = ALPHABET[(value & 0x1f) as usize];
        value >>= 5;
    }
    String::from_utf8(output.to_vec()).expect("the ULID alphabet is ASCII")
}
