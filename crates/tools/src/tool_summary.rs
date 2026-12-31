//! Stable, display-only summaries for tool calls.
//!
//! Tool specs and handlers live in different crates, so summaries are centralized
//! here until each tool can own its display policy without introducing cycles.

use std::borrow::Cow;
use std::fmt::Write as _;
use std::path::Path;

use serde_json::Value;

fn make_relative<'a>(cwd: &Path, path: &'a str) -> Cow<'a, str> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Cow::Borrowed(path);
    }
    // Try Path::strip_prefix first (handles platform semantics correctly)
    if let Ok(rel) = p.strip_prefix(cwd) {
        if rel.as_os_str().is_empty() {
            Cow::Borrowed(".")
        } else if let Some(rel) = rel.to_str() {
            // Tool summaries are generated for every call; keep the common
            // UTF-8 path case borrowed and allocate only when normalizing.
            normalize_path_separators(Cow::Borrowed(rel))
        } else {
            Cow::Owned(normalize_path_separators(rel.to_string_lossy()).into_owned())
        }
    } else {
        // Fallback: string-level comparison with forward-slash normalization
        let cwd_str = normalize_path_separators(cwd.to_string_lossy());
        let path_str = normalize_path_separators(Cow::Borrowed(path));
        if path_str == cwd_str.as_ref() {
            Cow::Borrowed(".")
        } else if let Some(rel) = path_str
            .strip_prefix(cwd_str.as_ref())
            .and_then(|rest| rest.strip_prefix('/'))
        {
            Cow::Owned(rel.to_string())
        } else {
            Cow::Borrowed(path)
        }
    }
}

fn normalize_path_separators(text: Cow<'_, str>) -> Cow<'_, str> {
    if text.contains('\\') {
        Cow::Owned(text.replace('\\', "/"))
    } else {
        text
    }
}

fn string_arg<'a>(input: &'a Value, key: &str, default: &'a str) -> &'a str {
    input.get(key).and_then(Value::as_str).unwrap_or(default)
}

fn string_arg_any<'a>(input: &'a Value, keys: &[&str], default: &'a str) -> &'a str {
    keys.iter()
        .find_map(|key| input.get(*key).and_then(Value::as_str))
        .unwrap_or(default)
}

/// Compute a human-readable summary/title for a tool call, based on the tool
/// name and its input arguments. Paths are made relative to `cwd`.
pub fn tool_summary(name: &str, input: &serde_json::Value, cwd: &Path) -> String {
    match name {
        "bash" | "shell_command" => {
            let cmd = string_arg_any(input, &["command", "cmd"], "");
            format!("Shell: {cmd}")
        }
        "exec_command" => {
            let cmd = string_arg_any(input, &["cmd", "command"], "");
            format!("exec: {cmd}")
        }
        "read" => {
            let path = string_arg_any(input, &["filePath", "path"], "");
            let rel = make_relative(cwd, path);
            let mut s = String::with_capacity("read: ".len() + rel.len() + 32);
            s.push_str("read: ");
            s.push_str(&rel);
            let offset = input["offset"].as_u64();
            let limit = input["limit"].as_u64();
            match (offset, limit) {
                (Some(o), Some(l)) => {
                    write!(&mut s, " (offset:{o}, limit:{l})")
                        .expect("writing to a String cannot fail");
                }
                (Some(o), None) => {
                    write!(&mut s, " (offset:{o})").expect("writing to a String cannot fail");
                }
                (None, Some(l)) => {
                    write!(&mut s, " (limit:{l})").expect("writing to a String cannot fail");
                }
                (None, None) => {}
            }
            s
        }
        "write" => {
            let path = string_arg(input, "filePath", "");
            let rel = make_relative(cwd, path);
            format!("write: {rel}")
        }
        "edit" => {
            let path = string_arg(input, "filePath", "");
            let rel = make_relative(cwd, path);
            format!("edit: {rel}")
        }
        "grep" => {
            let pattern = string_arg(input, "pattern", "");
            let path = string_arg(input, "path", ".");
            let rel = make_relative(cwd, path);
            format!("grep: '{pattern}' in {rel}")
        }
        "find" | "glob" => {
            let pattern = string_arg(input, "pattern", "");
            let path = string_arg(input, "path", ".");
            let rel = make_relative(cwd, path);
            format!("{name}: {pattern} in {rel}")
        }
        "apply_patch" => "Patch".to_string(),
        "webfetch" | "web_fetch" | "web-fetch" | "fetch_url" | "fetch-url" => {
            let url = string_arg(input, "url", "");
            format!("web_fetch: {url}")
        }
        "web_search" | "websearch" | "web-search" => {
            let q = string_arg(input, "query", "");
            format!("web_search: {q}")
        }
        "skill" => {
            let name = string_arg(input, "name", "");
            format!("skill: {name}")
        }
        "spawn_agent" => {
            let message = string_arg(input, "message", "");
            if message.is_empty() {
                "spawn_agent".to_string()
            } else {
                format!("spawn_agent: {message}")
            }
        }
        "question" | "request_user_input" => "request_user_input".to_string(),
        "update_plan" => "update_plan".to_string(),
        "lsp" => {
            let path = string_arg(input, "filePath", "");
            let rel = make_relative(cwd, path);
            let mut summary = String::with_capacity("lsp: ".len() + rel.len() + 24);
            summary.push_str("lsp: ");
            summary.push_str(&rel);
            summary.push(':');
            if let Some(line) = input["line"].as_i64() {
                write!(&mut summary, "{line}:").expect("writing to a String cannot fail");
            } else {
                summary.push_str("?:");
            }
            if let Some(col) = input["character"].as_i64() {
                write!(&mut summary, "{col}").expect("writing to a String cannot fail");
            } else {
                summary.push('?');
            }
            summary
        }
        "invalid" => "invalid".to_string(),
        _ => name.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;
    use serde_json::json;
    use std::path::PathBuf;

    fn cwd() -> PathBuf {
        #[cfg(unix)]
        let path = "/project";
        #[cfg(windows)]
        let path = r"C:\project";
        PathBuf::from(path)
    }

    #[test]
    fn command_aliases_fall_back_to_each_other_but_prefer_the_canonical_key() {
        for (name, prefix, preferred) in [
            ("bash", "Shell", "long"),
            ("shell_command", "Shell", "long"),
            ("exec_command", "exec", "short"),
        ] {
            for (input, expected) in [
                (json!({"cmd": "echo hello"}), "echo hello"),
                (json!({"command": "npm run build"}), "npm run build"),
                (json!({"cmd": "make test"}), "make test"),
                (json!({"command": "long", "cmd": "short"}), preferred),
                (json!({"command": null, "cmd": "fallback"}), "fallback"),
            ] {
                assert_eq!(
                    tool_summary(name, &input, &cwd()),
                    format!("{prefix}: {expected}"),
                    "{name} {input}"
                );
            }
        }
    }

    #[test]
    fn apply_patch_summary() {
        let input = json!({});
        let s = tool_summary("apply_patch", &input, &cwd());
        assert_eq!(s, "Patch");
    }

    #[test]
    fn read_summaries_only_include_unsigned_bounds_for_either_path_key() {
        let cwd = cwd();
        let absolute = cwd.join("src").join("main.rs");
        for (mut input, suffix) in [
            (json!({"offset":10, "limit":50}), " (offset:10, limit:50)"),
            (json!({"offset":100}), " (offset:100)"),
            (json!({"limit":25}), " (limit:25)"),
            (json!({}), ""),
            (json!({"offset":0, "limit":0}), " (offset:0, limit:0)"),
            (json!({"offset":-1, "limit":null}), ""),
        ] {
            for key in ["filePath", "path"] {
                for path in ["src/main.rs", absolute.to_str().unwrap()] {
                    input[key] = json!(path);
                    assert_eq!(
                        tool_summary("read", &input, &cwd),
                        format!("read: src/main.rs{suffix}"),
                        "{input}"
                    );
                }
                input.as_object_mut().unwrap().remove(key);
            }
        }
    }

    #[test]
    fn write_summary() {
        let input = json!({"filePath": "src/lib.rs"});
        let s = tool_summary("write", &input, &cwd());
        assert_eq!(s, "write: src/lib.rs");
    }

    #[test]
    fn grep_summary() {
        let input = json!({"pattern": "TODO", "path": "src/"});
        let s = tool_summary("grep", &input, &cwd());
        assert_eq!(s, "grep: 'TODO' in src/");
    }

    #[test]
    fn find_and_glob_keep_the_requested_name() {
        for name in ["find", "glob"] {
            for (input, path) in [
                (json!({"pattern":"**/*.rs", "path":"src"}), "src"),
                (json!({"pattern":"**/*.rs"}), "."),
            ] {
                assert_eq!(
                    tool_summary(name, &input, &cwd()),
                    format!("{name}: **/*.rs in {path}")
                );
            }
        }
    }

    #[test]
    fn lsp_summary() {
        let input = json!({"filePath": "src/lib.rs", "line": 10, "character": 5});
        let s = tool_summary("lsp", &input, &cwd());
        assert_eq!(s, "lsp: src/lib.rs:10:5");
    }

    #[test]
    fn read_shortens_only_paths_inside_the_working_directory() {
        let cwd = cwd();
        let outside = cwd.with_file_name("tmp").join("foo.txt");
        let sibling = cwd
            .with_file_name("project-backup")
            .join("src")
            .join("main.rs");
        assert_eq!(make_relative(&cwd, cwd.to_str().unwrap()), ".");
        for path in [outside, sibling] {
            let input = json!({"filePath": path});
            assert_eq!(
                tool_summary("read", &input, &cwd),
                format!("read: {}", path.display())
            );
        }
    }
}
