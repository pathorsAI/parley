//! An extension's `manifest.json`: what it is called, which permissions
//! (scopes) it asks for, which events it wants, which buttons it adds, and how
//! Parley starts it on this computer. Parsing and validation are pure, so
//! every rule here is unit-tested without Tauri.
//!
//! The format is shared with the cloud host (`hosts.cloud`), which this
//! desktop app ignores beyond checking that the object is well formed.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The file every extension package and development folder carries at its root.
pub const MANIFEST_FILE: &str = "manifest.json";

/// Permissions an extension can ask for. Each JSON-RPC method and each event
/// is gated on one of them (see `rpc::required_scope` and [`Manifest::receives`]).
pub const SCOPES: &[&str] = &[
    "recordings:import",
    "live:source",
    "drafts:read",
    "events:subscribe",
];

/// Events Parley sends to extensions.
pub const EVENTS: &[&str] = &[
    "meeting.started",
    "meeting.stopped",
    "recording.saved",
    "recording.analyzed",
    "draft.upcoming",
    "action.invoked",
];

/// Where a manifest-declared action button appears.
pub const ACTION_PLACES: &[&str] = &["draft", "recording", "live"];

/// One action on its own: id length, where it appears, its label.
fn validate_action(action: &Action) -> Result<(), String> {
    if action.id.is_empty() || action.id.len() > 64 {
        return Err("every action needs an id of at most 64 characters".into());
    }
    if !ACTION_PLACES.contains(&action.on.as_str()) {
        return Err(format!(
            "action \"{}\": \"on\" must be one of draft, recording, live",
            action.id
        ));
    }
    check_text(&format!("action \"{}\" label", action.id), &action.label, 40)
}

/// Platform names used in `hosts.desktop.platforms`.
pub fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

/// A user-facing string in both languages the app ships. Both are required:
/// the Traditional Chinese entry is first-class, not a fallback.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalizedText {
    #[serde(rename = "zh-TW")]
    pub zh_tw: String,
    pub en: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub id: String,
    /// "draft" | "recording" | "live".
    pub on: String,
    pub label: LocalizedText,
    /// Fields of the context object that must be present and non-empty for the
    /// button to be enabled, e.g. `["meetingUrl"]` on a draft.
    #[serde(default)]
    pub requires: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHost {
    /// The executable, relative to the extension's root folder.
    pub command: String,
    /// Extra arguments passed to `command`.
    #[serde(default)]
    pub args: Vec<String>,
    /// Platforms the command runs on ("macos", "windows", "linux").
    pub platforms: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hosts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop: Option<DesktopHost>,
    /// The cloud host's settings. Not used by the desktop app; kept so the
    /// manifest round-trips unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub name: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub actions: Vec<Action>,
    pub hosts: Hosts,
}

/// Whether `id` is a valid extension id: 2–63 characters of lowercase ASCII
/// letters, digits and `-`, starting with a letter or digit. It becomes a
/// directory name and part of a transcript source label (`ext:<id>`), so the
/// alphabet is kept narrow.
pub fn valid_id(id: &str) -> bool {
    let len_ok = (2..=63).contains(&id.len());
    let first_ok = id
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    len_ok
        && first_ok
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// A relative path that stays inside the extension's folder: no absolute
/// path, no drive prefix, no `..` component.
pub fn safe_relative_path(path: &str) -> bool {
    use std::path::Component;
    let p = std::path::Path::new(path);
    !path.is_empty()
        && !path.contains('\0')
        && p.components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

impl Manifest {
    /// Parse and validate a manifest's bytes.
    pub fn parse(bytes: &[u8]) -> Result<Manifest, String> {
        let manifest: Manifest =
            serde_json::from_slice(bytes).map_err(|e| format!("manifest.json is not valid: {e}"))?;
        manifest.validate()?;
        Ok(manifest)
    }

    /// Every rule a manifest must meet to be installed on this desktop. The
    /// first violation is returned as a message for the install sheet.
    pub fn validate(&self) -> Result<(), String> {
        if !valid_id(&self.id) {
            return Err(format!(
                "id \"{}\" must be 2–63 lowercase letters, digits or '-'",
                self.id
            ));
        }
        check_text("name", &self.name, 80)?;
        if let Some(d) = &self.description {
            check_text("description", d, 400)?;
        }
        self.validate_scopes_and_events()?;
        self.validate_actions()?;
        self.validate_desktop_host()
    }

    fn validate_scopes_and_events(&self) -> Result<(), String> {
        if let Some(scope) = self.scopes.iter().find(|s| !SCOPES.contains(&s.as_str())) {
            return Err(format!("unknown scope \"{scope}\""));
        }
        if let Some(event) = self.events.iter().find(|e| !EVENTS.contains(&e.as_str())) {
            return Err(format!("unknown event \"{event}\""));
        }
        if !self.events.is_empty() && !self.has_scope("events:subscribe") {
            return Err("declaring events requires the \"events:subscribe\" scope".into());
        }
        if self.subscribes("draft.upcoming") && !self.has_scope("drafts:read") {
            return Err("the \"draft.upcoming\" event requires the \"drafts:read\" scope".into());
        }
        Ok(())
    }

    fn validate_actions(&self) -> Result<(), String> {
        let mut seen = Vec::new();
        for action in &self.actions {
            validate_action(action)?;
            if seen.contains(&action.id.as_str()) {
                return Err(format!("action id \"{}\" is declared twice", action.id));
            }
            seen.push(action.id.as_str());
        }
        if !self.actions.is_empty() && !self.subscribes("action.invoked") {
            return Err("declaring actions requires the \"action.invoked\" event".into());
        }
        Ok(())
    }

    fn validate_desktop_host(&self) -> Result<(), String> {
        let desktop = self
            .hosts
            .desktop
            .as_ref()
            .ok_or("this extension has no desktop host (hosts.desktop)")?;
        if !safe_relative_path(&desktop.command) {
            return Err(
                "hosts.desktop.command must be a path inside the extension's folder".into(),
            );
        }
        if let Some(platform) = desktop
            .platforms
            .iter()
            .find(|p| !["macos", "windows", "linux"].contains(&p.as_str()))
        {
            return Err(format!("unknown platform \"{platform}\""));
        }
        if !desktop.platforms.iter().any(|p| p == current_platform()) {
            return Err(format!("this extension does not run on {}", current_platform()));
        }
        Ok(())
    }

    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope)
    }

    pub fn subscribes(&self, event: &str) -> bool {
        self.events.iter().any(|e| e == event)
    }

    /// Whether Parley delivers `event` to this extension: it must be declared
    /// and the extension must hold `events:subscribe`. (Draft-carrying events
    /// additionally need `drafts:read`, enforced at validation for
    /// `draft.upcoming` and by trimming the payload for `action.invoked`.)
    pub fn receives(&self, event: &str) -> bool {
        self.has_scope("events:subscribe") && self.subscribes(event)
    }

    /// The action with `id`, if declared.
    pub fn action(&self, id: &str) -> Option<&Action> {
        self.actions.iter().find(|a| a.id == id)
    }

    /// The transcript source label an extension's live stream carries.
    pub fn source_label(&self) -> String {
        source_label(&self.id)
    }
}

/// `ext:<id>`: the transcript source of an extension's live stream, next to
/// the built-in "me" / "them" / "mix".
pub fn source_label(id: &str) -> String {
    format!("ext:{id}")
}

fn check_text(what: &str, text: &LocalizedText, max_chars: usize) -> Result<(), String> {
    let pairs: BTreeMap<&str, &str> = [("zh-TW", text.zh_tw.as_str()), ("en", text.en.as_str())]
        .into_iter()
        .collect();
    for (lang, value) in pairs {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return Err(format!("{what} needs a non-empty \"{lang}\" entry"));
        }
        if trimmed.chars().count() > max_chars {
            return Err(format!("{what} (\"{lang}\") is longer than {max_chars} characters"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> serde_json::Value {
        json!({
            "id": "recall-meet",
            "name": { "zh-TW": "Google Meet 錄音機器人", "en": "Google Meet bot" },
            "publisher": "Example Inc.",
            "scopes": ["recordings:import", "live:source", "drafts:read", "events:subscribe"],
            "events": ["meeting.started", "meeting.stopped", "draft.upcoming",
                       "action.invoked", "recording.analyzed"],
            "actions": [{ "id": "send-bot", "on": "draft",
                          "label": { "zh-TW": "派 bot 進這場會", "en": "Send a bot" },
                          "requires": ["meetingUrl"] }],
            "hosts": {
                "desktop": { "command": "bin/recall-meet", "platforms": ["macos", "windows", "linux"] },
                "cloud": { "eventsUrl": "https://recall-meet.example.com/parley/events",
                           "setupUrl": "https://recall-meet.example.com/setup" }
            }
        })
    }

    fn parse(v: serde_json::Value) -> Result<Manifest, String> {
        Manifest::parse(v.to_string().as_bytes())
    }

    #[test]
    fn the_spec_example_is_valid() {
        let m = parse(base()).unwrap();
        assert_eq!(m.id, "recall-meet");
        assert!(m.receives("draft.upcoming"));
        assert!(!m.receives("recording.saved"));
        assert_eq!(m.action("send-bot").unwrap().requires, vec!["meetingUrl"]);
        assert_eq!(m.source_label(), "ext:recall-meet");
        assert!(m.hosts.cloud.is_some());
    }

    #[test]
    fn ids_are_kept_to_a_narrow_alphabet() {
        for ok in ["ab", "recall-meet", "x9", "0abc"] {
            assert!(valid_id(ok), "{ok}");
        }
        for bad in ["a", "-ab", "Recall", "a_b", "a/b", "../x", "ext:a", &"a".repeat(64)] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn unknown_scopes_events_and_places_are_refused() {
        let mut v = base();
        v["scopes"] = json!(["recordings:delete"]);
        assert!(parse(v).unwrap_err().contains("unknown scope"));

        let mut v = base();
        v["events"] = json!(["meeting.paused"]);
        assert!(parse(v).unwrap_err().contains("unknown event"));

        let mut v = base();
        v["actions"][0]["on"] = json!("sidebar");
        assert!(parse(v).unwrap_err().contains("\"on\""));
    }

    #[test]
    fn both_languages_are_required() {
        let mut v = base();
        v["name"] = json!({ "zh-TW": "", "en": "Bot" });
        assert!(parse(v).unwrap_err().contains("zh-TW"));
        let mut v = base();
        v["actions"][0]["label"] = json!({ "zh-TW": "派", "en": " " });
        assert!(parse(v).unwrap_err().contains("\"en\""));
        let mut v = base();
        v["name"] = json!({ "en": "Bot" });
        assert!(parse(v).is_err());
    }

    #[test]
    fn events_need_the_subscribe_scope_and_drafts_need_drafts_read() {
        let mut v = base();
        v["scopes"] = json!(["recordings:import", "drafts:read"]);
        assert!(parse(v).unwrap_err().contains("events:subscribe"));

        let mut v = base();
        v["scopes"] = json!(["events:subscribe"]);
        assert!(parse(v).unwrap_err().contains("drafts:read"));
    }

    #[test]
    fn actions_need_the_action_event_and_unique_ids() {
        let mut v = base();
        v["events"] = json!(["meeting.started"]);
        assert!(parse(v).unwrap_err().contains("action.invoked"));

        let mut v = base();
        let a = v["actions"][0].clone();
        v["actions"] = json!([a.clone(), a]);
        assert!(parse(v).unwrap_err().contains("twice"));
    }

    #[test]
    fn the_command_must_stay_inside_the_folder() {
        for bad in ["/usr/bin/curl", "../evil", "bin/../../x", ""] {
            let mut v = base();
            v["hosts"]["desktop"]["command"] = json!(bad);
            assert!(parse(v).is_err(), "{bad}");
        }
        let mut v = base();
        v["hosts"]["desktop"]["command"] = json!("./run.sh");
        assert!(parse(v).is_ok());
    }

    #[test]
    fn a_cloud_only_or_other_platform_extension_does_not_install_here() {
        let mut v = base();
        v["hosts"] = json!({ "cloud": { "eventsUrl": "https://x" } });
        assert!(parse(v).unwrap_err().contains("desktop host"));

        let other = if current_platform() == "windows" { "macos" } else { "windows" };
        let mut v = base();
        v["hosts"]["desktop"]["platforms"] = json!([other]);
        assert!(parse(v).unwrap_err().contains("does not run on"));
    }
}
