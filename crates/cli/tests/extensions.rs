//! Public CLI contract across fresh processes and runtime configuration reloads.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use devo_core::{AppConfigStore, McpTransportConfig, mcp_server_record_for_cli};
use pretty_assertions::assert_eq;
use tempfile::TempDir;

struct Workspace(TempDir);

impl Workspace {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        for dir in ["home", "project"] {
            fs::create_dir(temp.path().join(dir)).unwrap();
        }
        Self(temp)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_devo"))
            .current_dir(self.0.path().join("project"))
            .env("DEVO_HOME", self.0.path().join("home"))
            .args(args)
            .output()
            .unwrap()
    }

    fn success(&self, args: &[&str]) -> String {
        let output = self.run(args);
        assert!(output.status.success(), "{args:?}: {output:?}");
        String::from_utf8(output.stdout).unwrap()
    }

    fn load(&self) -> AppConfigStore {
        AppConfigStore::load(
            self.0.path().join("home"),
            Some(&self.0.path().join("project")),
        )
        .unwrap()
    }
}

#[test]
fn project_transport_replaces_global_without_inheriting_secrets_or_disabled_state() {
    let ws = Workspace::new();
    ws.success(&[
        "mcp",
        "add",
        "docs",
        "--transport",
        "http",
        "--bearer-token",
        "test-secret",
        "https://global.example",
    ]);
    ws.success(&["mcp", "disable", "docs"]);
    let global = ws.0.path().join("home/config.toml");
    let before = fs::read(&global).unwrap();
    assert!(
        !ws.run(&["mcp", "remove", "docs", "--local"])
            .status
            .success()
    );
    ws.success(&[
        "mcp",
        "add",
        "docs",
        "--transport",
        "sse",
        "https://project.example",
        "--local",
    ]);
    assert_eq!(
        ws.load().mcp_servers(),
        &[mcp_server_record_for_cli(
            "docs",
            McpTransportConfig::Sse {
                url: "https://project.example".into(),
                auth: None,
                http_headers: Default::default(),
                env_http_headers: Default::default(),
            }
        )]
    );
    ws.success(&[
        "mcp", "--local", "add", "docs", "--", "example", "--scope", "server",
    ]);
    ws.success(&["mcp", "disable", "--local", "docs"]);
    assert!(
        ws.success(&["mcp", "list", "--local"])
            .contains("docs\tenabled=no\ttransport=stdio\ttarget=example --scope server")
    );
    ws.success(&["mcp", "enable", "--local", "docs"]);
    assert!(ws.load().mcp_servers()[0].enabled);
    ws.success(&["mcp", "remove", "--local", "docs"]);
    assert_eq!(fs::read(global).unwrap(), before);
    assert!(
        ws.success(&["mcp", "list", "--local"])
            .contains("No MCP servers")
    );
    assert!(
        ws.success(&["mcp", "list"])
            .contains("docs\tenabled=no\ttransport=streamable_http")
    );
    assert!(!ws.load().mcp_servers()[0].enabled);
}

#[test]
fn invalid_mcp_inputs_leave_configuration_untouched() {
    let ws = Workspace::new();
    for arguments in [
        &["--transport", "http", "invalid"][..],
        &["--transport", "http", "https:bad"],
        &[
            "--transport",
            "http",
            "--header",
            "X=a\u{1}b",
            "https://example.org",
        ],
        &["--transport", "sse", "file:///tmp"],
        &["--transport", "sse", "--env", "X=1", "https://example.org"],
        &["--transport", "http", "--cwd", ".", "https://example.org"],
        &[
            "--transport",
            "http",
            "--bearer-token",
            "secret",
            "--header",
            "authorization=other",
            "https://example.org",
        ],
        &[
            "--transport",
            "http",
            "--header",
            "bad name=1",
            "https://example.org",
        ],
        &["--header", "X=1", "--", "cmd"],
        &["--bearer-token", "secret", "--", "cmd"],
        &["--env", "broken", "--", "cmd"],
        &["--trasport", "http", "https://example.org"],
        &["--scope", "typo", "--", "cmd"],
        &["--", ""],
    ] {
        let mut args = vec!["mcp", "add", "test"];
        args.extend_from_slice(arguments);
        assert!(!ws.run(&args).status.success(), "{args:?}");
    }
    assert!(
        !ws.run(&["mcp", "add", " spaced ", "--", "demo"])
            .status
            .success()
    );
    for path in ["home/config.toml", "project/.devo/config.toml"] {
        assert!(!ws.0.path().join(path).exists());
    }
}

fn make_skill(root: &Path) {
    let source = root.join("project/source");
    fs::create_dir_all(source.join("references")).unwrap();
    fs::write(
        source.join("SKILL.md"),
        "---\nname: demo\ndescription: Test\n---\nInstructions",
    )
    .unwrap();
    fs::write(source.join("references/data"), [0, 255]).unwrap();
}

#[test]
fn local_and_global_flags_select_mcp_and_skill_scopes() {
    let ws = Workspace::new();
    let mcp_help = ws.success(&["mcp", "--help"]);
    assert!(mcp_help.contains("--local"));
    assert!(mcp_help.contains("--global"));
    assert!(!mcp_help.contains("--scope"));
    let skill_help = ws.success(&["skill", "--help"]);
    assert!(skill_help.contains("--local"));
    assert!(skill_help.contains("--global"));
    assert!(!skill_help.contains("--scope"));

    ws.success(&[
        "mcp",
        "add",
        "--local",
        "local-docs",
        "--transport",
        "http",
        "https://local.example/mcp",
    ]);
    ws.success(&[
        "mcp",
        "add",
        "global-docs",
        "--global",
        "--transport",
        "http",
        "https://global.example/mcp",
    ]);
    assert!(
        ws.success(&["mcp", "list", "--local"])
            .contains("local-docs")
    );
    assert!(
        ws.success(&["mcp", "list", "--global"])
            .contains("global-docs")
    );

    for args in [
        &["mcp", "list", "--local", "--global"][..],
        &["mcp", "--global", "list", "--local"][..],
        &["skill", "list", "--local", "--global"][..],
        &["skill", "--global", "list", "--local"][..],
    ] {
        let output = ws.run(args);
        assert_eq!(output.status.code(), Some(2), "{args:?}: {output:?}");
    }
    assert_eq!(
        ws.run(&["mcp", "list", "--scope", "project"]).status.code(),
        Some(2)
    );
    assert_eq!(
        ws.run(&["skill", "list", "--scope", "project"])
            .status
            .code(),
        Some(2)
    );

    make_skill(ws.0.path());
    ws.success(&["skill", "add", "--local", "source"]);
    ws.success(&["skill", "--global", "add", "source/SKILL.md"]);
    assert!(
        ws.success(&["skill", "list", "--local"])
            .contains("demo\tenabled=yes")
    );
    assert!(
        ws.success(&["skill", "list", "--global"])
            .contains("demo\tenabled=yes")
    );
    assert!(
        ws.0.path()
            .join("project/.devo/skills/demo/SKILL.md")
            .is_file()
    );
    assert!(ws.0.path().join("home/skills/demo/SKILL.md").is_file());
}

#[test]
fn skill_files_and_rules_follow_scope_across_reloads() {
    let ws = Workspace::new();
    make_skill(ws.0.path());
    ws.success(&["skill", "add", "source"]);
    ws.success(&["skill", "disable", "demo"]);
    let global = ws.0.path().join("home/config.toml");
    let before = fs::read(&global).unwrap();
    assert!(
        !ws.run(&["skill", "remove", "demo", "--local"])
            .status
            .success()
    );
    ws.success(&["skill", "--local", "add", "source/SKILL.md"]);
    let installed = ws.0.path().join("project/.devo/skills/demo");
    assert_eq!(
        fs::read(installed.join("references/data")).unwrap(),
        [0, 255]
    );
    assert!(
        !ws.run(&["skill", "add", "source", "--local"])
            .status
            .success()
    );
    assert!(
        ws.success(&["skill", "list", "--local"])
            .contains("demo\tenabled=yes")
    );
    ws.success(&["skill", "disable", "demo", "--local"]);
    assert!(
        ws.success(&["skill", "list", "--local"])
            .contains("demo\tenabled=no")
    );
    let config = ws.load();
    let rules = &config.effective_config().skills.config;
    assert_eq!(rules.len(), 2);
    assert!(rules.iter().all(|rule| !rule.enabled));
    assert_eq!(rules[1].path, Some(installed.join("SKILL.md")));
    ws.success(&["skill", "enable", "demo", "--local"]);
    assert!(
        ws.success(&["skill", "list", "--local"])
            .contains("demo\tenabled=yes")
    );
    ws.success(&["skill", "remove", "demo", "--local"]);
    assert!(!installed.exists());
    assert_eq!(fs::read(global).unwrap(), before);
    assert_eq!(ws.load().effective_config().skills.config, rules[..1]);
    assert!(ws.success(&["skill", "list"]).contains("demo\tenabled=no"));
    assert!(ws.0.path().join("project/source/SKILL.md").is_file());
}

#[test]
fn skill_add_rejects_unsafe_or_invalid_metadata() {
    let ws = Workspace::new();
    make_skill(ws.0.path());
    for contents in ["---\nname: ../escape\n---\n", "---\nname: broken"] {
        fs::write(ws.0.path().join("project/source/SKILL.md"), contents).unwrap();
        assert!(!ws.run(&["skill", "add", "source"]).status.success());
    }
    assert!(!ws.0.path().join("home/escape").exists());
}

#[cfg(unix)]
#[test]
fn skill_copy_rejects_symlinks_without_leaving_a_partial_install() {
    let ws = Workspace::new();
    make_skill(ws.0.path());
    std::os::unix::fs::symlink("../", ws.0.path().join("project/source/link")).unwrap();
    assert!(!ws.run(&["skill", "add", "source"]).status.success());
    assert!(!ws.0.path().join("home/skills/demo").exists());
}

#[test]
fn duplicate_skill_name_in_a_different_directory_is_rejected() {
    let ws = Workspace::new();
    make_skill(ws.0.path());
    let manual = ws.0.path().join("home/skills/custom");
    fs::create_dir_all(&manual).unwrap();
    fs::copy(
        ws.0.path().join("project/source/SKILL.md"),
        manual.join("SKILL.md"),
    )
    .unwrap();
    assert!(!ws.run(&["skill", "add", "source"]).status.success());
    ws.success(&["skill", "disable", "demo"]);
    assert!(!ws.0.path().join("home/skills/demo").exists());
}

#[test]
fn orphaned_project_toggle_can_be_removed_after_uninstalling_the_global_server() {
    let ws = Workspace::new();
    ws.success(&["mcp", "add", "printer", "--", "example"]);
    let project = ws.0.path().join("project/.devo");
    fs::create_dir_all(&project).unwrap();
    fs::write(
        project.join("config.toml"),
        "[mcp_servers.printer]\nenabled = false\n",
    )
    .unwrap();
    assert!(!ws.load().mcp_servers()[0].enabled);
    ws.success(&["mcp", "remove", "printer"]);
    assert!(ws.load().mcp_servers().is_empty());
    ws.success(&["mcp", "remove", "printer", "--local"]);
    assert!(ws.load().workspace_mcp_server_ids().unwrap().is_empty());
}

#[test]
fn plain_skills_preserve_the_directory_name() {
    let ws = Workspace::new();
    let source = ws.0.path().join("project/ReviewHelper");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("SKILL.md"), "Review changes").unwrap();
    ws.success(&["skill", "add", "ReviewHelper"]);
    ws.success(&["skill", "disable", "ReviewHelper"]);
    assert!(
        ws.success(&["skill", "list"])
            .contains("ReviewHelper\tenabled=no")
    );
    ws.success(&["skill", "remove", "ReviewHelper"]);
}
