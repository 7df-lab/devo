use devo_core::{SkillCatalog, SkillSelector};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
struct ReadSkillParams {
    name: String,
    path: Option<PathBuf>,
}

/// Dispatch the read-only Python skill catalog requests for either kernel host.
pub fn dispatch_skill_catalog_request(
    catalog: &mut dyn SkillCatalog,
    cwd: &Path,
    action: &str,
    params: Value,
) -> Value {
    let result = match action {
        "skill.list" => catalog
            .discover(Some(cwd), /*force_reload*/ true)
            .map(|skills| {
                let skills: Vec<_> = skills
                    .into_iter()
                    .map(crate::session_context::core_skill_record_to_protocol)
                    .collect();
                json!({ "skills": skills })
            })
            .map_err(|error| error.to_string()),
        "skill.read" => read_skill(catalog, cwd, params),
        _ => Err(format!("unsupported skill request: {action}")),
    };
    match result {
        Ok(result) => json!({ "status": "ok", "result": result }),
        Err(error) => json!({ "status": "error", "error": error }),
    }
}

fn read_skill(catalog: &mut dyn SkillCatalog, cwd: &Path, params: Value) -> Result<Value, String> {
    let params: ReadSkillParams = serde_json::from_value(params)
        .map_err(|_| "skill.read requires a name and accepts a catalog path".to_string())?;
    catalog
        .discover(Some(cwd), /*force_reload*/ true)
        .map_err(|error| error.to_string())?;
    let selector = SkillSelector {
        name: params.name,
        path: params.path,
    };
    catalog
        .load(&selector, Some(cwd))
        .map(|skill| {
            json!({
                "name": skill.record.name,
                "path": skill.record.path,
                "content": skill.content,
            })
        })
        .map_err(|error| error.to_string())
}
