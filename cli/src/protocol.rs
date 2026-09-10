use serde::Deserialize;
use serde_json::Value;

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSummary {
    pub id: i64,
    pub window_id: i64,
    pub index: i64,
    pub active: bool,
    pub pinned: bool,
    pub title: String,
    pub url: String,
    pub fav_icon_url: Option<String>,
    pub preview_captured_at: Option<f64>,
    pub last_accessed: f64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub generated_at: f64,
    pub active_tab_id: Option<i64>,
    pub tabs: Vec<TabSummary>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivationResult {
    pub tab_id: i64,
    pub ok: bool,
    pub error: Option<String>,
}

pub fn parse_snapshot(value: &Value) -> Option<Snapshot> {
    if message_type(value) != Some("tabs-snapshot") {
        return None;
    }
    serde_json::from_value(value.clone()).ok()
}

pub fn parse_activation_result(value: &Value) -> Option<ActivationResult> {
    if message_type(value) != Some("activation-result") {
        return None;
    }
    serde_json::from_value(value.clone()).ok()
}

fn message_type(value: &Value) -> Option<&str> {
    value.get("type")?.as_str()
}
