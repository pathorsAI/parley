//! to-do templates: CRUD on `templates.json`, the same file the app's template
//! editor reads and writes.
//!
//! Files written by older versions may still carry an `evalTemplates` array
//! (evaluation templates were retired). serde skips the unknown key on read, so
//! the to-do templates load as before, and the key is dropped the next time the
//! file is written.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::mcp::context::{new_id, required_str};
use crate::mcp::registry::{tool, Domain, Handler};

pub(super) const DOMAIN: Domain = Domain {
    schemas,
    handlers: &[
        (
            "list_todo_templates",
            Handler::Local(|state, _| Ok(json!(list_todo_templates(&state.templates_path)?))),
        ),
        (
            "get_todo_template",
            Handler::Local(|state, args| {
                Ok(json!(get_todo_template(
                    &state.templates_path,
                    required_str(&args, "id")?
                )?))
            }),
        ),
        (
            "upsert_todo_template",
            Handler::Local(|state, args| {
                Ok(json!(upsert_todo_template(&state.templates_path, args)?))
            }),
        ),
        (
            "delete_todo_template",
            Handler::Local(|state, args| {
                Ok(json!(delete_todo_template(
                    &state.templates_path,
                    required_str(&args, "id")?
                )?))
            }),
        ),
    ],
};

fn schemas() -> Vec<Value> {
    vec![
        tool(
            "list_todo_templates",
            "List TODO templates",
            "List all Parley TODO/checklist templates as { id, name, builtin, itemCount }.",
            json!({ "type": "object", "properties": {} }),
        ),
        tool(
            "get_todo_template",
            "Get TODO template",
            "Get a full Parley TODO template by id.",
            json!({ "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }),
        ),
        tool(
            "upsert_todo_template",
            "Create or update TODO template",
            "Create or update a TODO template. Returns the saved template.",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "items": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["name", "items"]
            }),
        ),
        tool(
            "delete_todo_template",
            "Delete TODO template",
            "Delete a TODO template by id.",
            json!({ "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }),
        ),
    ]
}

#[derive(Serialize, Deserialize, Clone)]
struct TodoTemplate {
    id: String,
    name: String,
    #[serde(default)]
    builtin: bool,
    #[serde(default)]
    items: Vec<String>,
}

/// The on-disk shape. Unknown keys (e.g. a retired `evalTemplates`) are
/// ignored on read — keep it that way: no `deny_unknown_fields`.
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct TemplatesFile {
    #[serde(default)]
    todo_templates: Vec<TodoTemplate>,
}

fn read_templates(path: &PathBuf) -> anyhow::Result<TemplatesFile> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TemplatesFile::default())
        }
        Err(err) => return Err(err.into()),
    };
    if raw.trim().is_empty() {
        return Ok(TemplatesFile::default());
    }
    Ok(serde_json::from_str(&raw).unwrap_or_default())
}

fn write_templates(path: &PathBuf, file: &TemplatesFile) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, format!("{}\n", serde_json::to_string_pretty(file)?))?;
    Ok(())
}

fn list_todo_templates(path: &PathBuf) -> anyhow::Result<Vec<Value>> {
    let file = read_templates(path)?;
    Ok(file
        .todo_templates
        .iter()
        .map(|t| json!({ "id": t.id, "name": t.name, "builtin": t.builtin, "itemCount": t.items.len() }))
        .collect())
}

fn get_todo_template(path: &PathBuf, id: &str) -> anyhow::Result<TodoTemplate> {
    read_templates(path)?
        .todo_templates
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| anyhow::anyhow!("todo template not found: {id}"))
}

#[derive(Deserialize)]
struct UpsertTodoInput {
    id: Option<String>,
    name: String,
    items: Vec<String>,
}

fn upsert_todo_template(path: &PathBuf, args: Value) -> anyhow::Result<TodoTemplate> {
    let input: UpsertTodoInput = serde_json::from_value(args)?;
    let mut file = read_templates(path)?;
    let saved = TodoTemplate {
        id: input.id.clone().unwrap_or_else(new_id),
        name: input.name,
        builtin: false,
        items: input.items,
    };

    if let Some(index) = input
        .id
        .as_ref()
        .and_then(|id| file.todo_templates.iter().position(|t| &t.id == id))
    {
        let builtin = file.todo_templates[index].builtin;
        file.todo_templates[index] = TodoTemplate {
            builtin,
            ..saved.clone()
        };
    } else {
        file.todo_templates.push(saved.clone());
    }
    write_templates(path, &file)?;
    Ok(saved)
}

fn delete_todo_template(path: &PathBuf, id: &str) -> anyhow::Result<Value> {
    let mut file = read_templates(path)?;
    let before = file.todo_templates.len();
    file.todo_templates.retain(|t| t.id != id);
    let deleted = file.todo_templates.len() < before;
    if deleted {
        write_templates(path, &file)?;
    }
    Ok(json!({ "deleted": deleted, "id": id }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A templates.json written before eval templates were retired.
    const LEGACY: &str = r#"{
      "evalTemplates": [
        { "id": "tpl-sales", "name": "Sales", "builtin": true,
          "evals": [{ "id": "e1", "name": "E", "description": "", "prompt": "p" }] }
      ],
      "todoTemplates": [
        { "id": "todo-1", "name": "Kickoff", "builtin": true, "items": ["a", "b"] },
        { "id": "todo-2", "name": "Mine", "items": ["c"] }
      ]
    }"#;

    fn legacy_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("parley-templates-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("templates.json");
        std::fs::write(&path, LEGACY).unwrap();
        path
    }

    #[test]
    fn legacy_file_with_eval_templates_keeps_its_todo_templates() {
        let path = legacy_file("read");
        let file = read_templates(&path).unwrap();
        let ids: Vec<_> = file.todo_templates.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["todo-1", "todo-2"]);
        assert!(file.todo_templates[0].builtin);
        assert_eq!(file.todo_templates[1].items, ["c"]);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn rewriting_a_legacy_file_drops_eval_templates() {
        let path = legacy_file("write");
        upsert_todo_template(&path, json!({ "name": "New", "items": ["x"] })).unwrap();
        let written: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(written.get("evalTemplates").is_none());
        let names: Vec<_> = written["todoTemplates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(names, ["Kickoff", "Mine", "New"]);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }
}
