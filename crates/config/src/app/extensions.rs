//! MCP and skill ownership across user and project configuration.

use std::fs;
use std::path::{Path, PathBuf};
use toml::Value;

use super::{AppConfigError, AppConfigStore, ensure_toml_table};
use crate::{read_provider_config_document, write_atomic};

impl AppConfigStore {
    /// Load both layers but target MCP and skill mutations at this workspace.
    /// Other settings and the ordinary load constructor remain user-owned.
    pub fn for_project_extensions(
        home: PathBuf,
        workspace_root: &Path,
    ) -> Result<Self, AppConfigError> {
        let mut store = Self::load(home, Some(workspace_root))?;
        store.extension_config_file = store.loader.project_config_path(workspace_root);
        Ok(store)
    }

    pub fn extension_config_file(&self) -> &Path {
        &self.extension_config_file
    }

    /// Persists a path-based skill enablement override in the selected config.
    pub fn set_skill_enabled(&mut self, path: PathBuf, enabled: bool) -> anyhow::Result<()> {
        self.edit_skill_override(&path, Some(enabled))
    }

    /// Clear the path override when uninstalling a local skill.
    pub fn clear_skill_override(&mut self, path: &Path) -> anyhow::Result<()> {
        self.edit_skill_override(path, /*enabled*/ None)
    }

    fn edit_skill_override(&mut self, path: &Path, enabled: Option<bool>) -> anyhow::Result<()> {
        if path.as_os_str().is_empty() {
            anyhow::bail!("skill path must not be empty");
        }

        let target_config_file = self.extension_config_file();
        if let Some(parent) = target_config_file.parent() {
            fs::create_dir_all(parent)?;
        }
        if enabled.is_none() && !target_config_file.exists() {
            return Ok(());
        }
        let mut document = read_provider_config_document(target_config_file)?;
        let document = ensure_toml_table(&mut document);
        let skills = document
            .entry("skills".to_string())
            .or_insert_with(|| toml::Value::Table(Default::default()));
        let skills = ensure_toml_table(skills);
        let config = skills
            .entry("config".to_string())
            .or_insert_with(|| toml::Value::Array(Vec::new()));
        if !config.is_array() {
            *config = toml::Value::Array(Vec::new());
        }

        let path_text = path.display().to_string();
        let entries = config
            .as_array_mut()
            .expect("skills.config should be an array after normalization");
        let previous = entries.len();
        entries.retain(|entry| {
            entry
                .as_table()
                .and_then(|table| table.get("path"))
                .and_then(toml::Value::as_str)
                != Some(path_text.as_str())
        });

        if let Some(enabled) = enabled {
            let mut entry = toml::map::Map::new();
            entry.insert("path".to_string(), toml::Value::String(path_text));
            entry.insert("enabled".to_string(), toml::Value::Boolean(enabled));
            entries.push(toml::Value::Table(entry));
        } else if entries.len() == previous {
            return Ok(());
        }

        let data = toml::to_string_pretty(&document)?;
        write_atomic(target_config_file, data.as_bytes())?;

        self.reload()?;
        Ok(())
    }
}

/// Project transports own their entire record, including credentials. Preserve
/// partial overlays such as an enabled-only override of a global server.
pub(super) fn prepare_project_overlay(base: &mut Value, project: &mut Value, workspace: &Path) {
    if let Some(global) = base.get_mut("mcp_servers").and_then(Value::as_table_mut)
        && let Some(servers) = project.get_mut("mcp_servers").and_then(Value::as_table_mut)
    {
        servers.retain(|id, record| {
            if record.get("command").is_some() || record.get("url").is_some() {
                global.remove(id);
            }
            // A hand-written enablement override becomes dormant when its
            // global server is removed. Keep it on disk for future reinstallation.
            global.contains_key(id)
                || !record.as_table().is_some_and(|fields| {
                    fields.len() == 1 && fields.get("enabled").is_some_and(Value::is_bool)
                })
        });
    }

    // Apply path/name rules in layer order. A new project rule must not
    // implicitly re-enable every skill disabled by the user.
    if let Some(rules) = project
        .get_mut("skills")
        .and_then(|s| s.get_mut("config"))
        .and_then(Value::as_array_mut)
    {
        for rule in rules.iter_mut() {
            if let Some(Value::String(path)) = rule.get_mut("path")
                && Path::new(path).is_relative()
            {
                *path = workspace.join(&*path).display().to_string();
            }
        }
        if let Some(global) = base
            .get("skills")
            .and_then(|s| s.get("config"))
            .and_then(Value::as_array)
        {
            rules.splice(..0, global.iter().cloned());
        }
    }
}
