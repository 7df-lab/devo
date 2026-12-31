use std::path::{Component, Path, PathBuf};

use devo_protocol::ApprovalScopeValue;

use devo_safety::RuntimePermissionProfile;

use crate::execution::ApprovalGrantCache;
use crate::execution::PendingApproval;

/// Applies an approval scope into session/turn grant caches.
pub(crate) fn apply_approval_scope_to_state(
    session_cache: &mut ApprovalGrantCache,
    turn_cache: &mut ApprovalGrantCache,
    scope: &ApprovalScopeValue,
    pending: &PendingApproval,
) {
    match scope {
        ApprovalScopeValue::Once => {}
        ApprovalScopeValue::Turn => {
            turn_cache.tools.insert(pending.tool_name.clone());
        }
        ApprovalScopeValue::Session => {
            // Prefer exact command + cwd. Fall back to a
            // generalized pattern only when the exact command is unavailable,
            // then to a whole-tool grant for non-shell tools.
            if let Some(command) = pending.command.as_ref() {
                session_cache
                    .exact_commands
                    .insert((command.clone(), pending.cwd.clone()));
            } else if let Some(pattern) = pending.command_pattern.clone() {
                session_cache.command_patterns.insert(pattern);
            } else if let Some(path) = pending.path.as_ref() {
                insert_exact_file_path_grant(session_cache, pending.resource.as_ref(), path);
            } else {
                session_cache.tools.insert(pending.tool_name.clone());
            }
        }
        ApprovalScopeValue::PathPrefix | ApprovalScopeValue::PathPrefixPersist => {
            if let Some(path) = pending.path.as_ref() {
                // Session-scoped so "don't ask again for these files" lasts for
                // the rest of the conversation (session-scoped file approval).
                // The Persist variant additionally writes a durable rule at
                // resolution time (see persist_path_prefix_rule).
                insert_path_prefix_grant(session_cache, pending.resource.as_ref(), path);
            }
        }
        ApprovalScopeValue::HostPersist => {
            if let Some(host) = pending.host.clone() {
                session_cache.hosts.insert(host);
            }
        }
        ApprovalScopeValue::Host => {
            if let Some(host) = pending.host.clone() {
                session_cache.hosts.insert(host);
            }
        }
        ApprovalScopeValue::Tool => {
            turn_cache.tools.insert(pending.tool_name.clone());
        }
        ApprovalScopeValue::CommandPrefix => {
            if let Some(command_prefix) = pending.command_prefix.clone() {
                session_cache.command_prefixes.insert(command_prefix);
            }
        }
        ApprovalScopeValue::CommandPrefixPersist => {
            if let Some(command_prefix) = pending.command_prefix.clone() {
                session_cache.command_prefixes.insert(command_prefix);
            }
        }
    }
    if pending.requests_escalation
        && matches!(scope, ApprovalScopeValue::Session)
        && let Some(key) = crate::execution::sandbox_bypass_key_from_pending(pending)
    {
        session_cache.sandbox_bypass_commands.insert(key);
    }
}

/// Grants PathPrefix folder roots onto a runtime permission profile.
pub(crate) fn apply_path_scope_to_permission_profile(
    profile: &mut RuntimePermissionProfile,
    scope: &ApprovalScopeValue,
    pending: &PendingApproval,
) {
    if !matches!(
        scope,
        ApprovalScopeValue::PathPrefix | ApprovalScopeValue::PathPrefixPersist
    ) {
        return;
    }
    let Some(path) = pending.path.as_ref() else {
        return;
    };
    let grant = path_prefix_grant_root(path);
    match pending.resource.as_ref() {
        Some(devo_safety::ResourceKind::FileWrite) => {
            profile.grant_writable_root(grant);
        }
        Some(devo_safety::ResourceKind::FileRead) | Some(_) | None => {
            // Read (and unknown) approvals must not elevate write roots.
            profile.grant_readable_root(grant);
        }
    }
}

pub(crate) fn normalize_permission_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(component.as_os_str());
                }
            }
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component.as_os_str());
            }
        }
    }
    normalized
}

fn insert_exact_file_path_grant(
    cache: &mut ApprovalGrantCache,
    resource: Option<&devo_safety::ResourceKind>,
    path: &Path,
) {
    let grant = normalize_permission_path(path);
    match resource {
        Some(devo_safety::ResourceKind::FileWrite) => {
            cache.write_exact_paths.insert(grant);
        }
        Some(devo_safety::ResourceKind::FileRead) => {
            cache.read_exact_paths.insert(grant);
        }
        Some(_) | None => {
            cache.read_exact_paths.insert(grant);
        }
    }
}

fn insert_path_prefix_grant(
    cache: &mut ApprovalGrantCache,
    resource: Option<&devo_safety::ResourceKind>,
    path: &Path,
) {
    let grant = path_prefix_grant_root(path);
    match resource {
        Some(devo_safety::ResourceKind::FileWrite) => {
            cache.write_path_prefixes.insert(grant);
        }
        Some(devo_safety::ResourceKind::FileRead) => {
            cache.read_path_prefixes.insert(grant);
        }
        // Unknown / non-file resources: do not elevate write rights.
        Some(_) | None => {
            cache.read_path_prefixes.insert(grant);
        }
    }
}

pub(crate) fn path_prefix_grant_root(path: &Path) -> PathBuf {
    if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent().unwrap_or(path).to_path_buf()
    }
}

/// Temporary Windows limitation: elevated sandbox tokens need both the
/// sandbox account's normal access pass and the per-session restricting SID
/// pass. A single SID ACE cannot deliver a native directory capability.
/// Reject all Windows PathPrefix approvals BEFORE recording an Approved
/// decision or updating any cache/profile. Recovered requests can lack the
/// original resource/path metadata, so metadata cannot gate this rejection.
/// Once and Session mediated file reads remain valid.
pub(crate) fn windows_path_prefix_unsupported(
    is_windows: bool,
    approved: bool,
    scope: &ApprovalScopeValue,
    _resource: &devo_safety::ResourceKind,
    _path: Option<&Path>,
) -> Option<&'static str> {
    (is_windows
        && approved
        && matches!(
            scope,
            ApprovalScopeValue::PathPrefix | ApprovalScopeValue::PathPrefixPersist
        ))
    .then_some(
        "Windows native file PathPrefix approvals are unsupported: the elevated sandbox \
         cannot safely deliver the required directory credential; choose Once or Session \
         for mediated file access instead",
    )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use devo_protocol::ApprovalScopeValue;
    use pretty_assertions::assert_eq;

    use super::apply_approval_scope_to_state;
    use super::apply_path_scope_to_permission_profile;
    use super::path_prefix_grant_root;
    use super::windows_path_prefix_unsupported;
    use crate::execution::{ApprovalGrantCache, PendingApproval};
    use devo_safety::PermissionPreset;
    use devo_safety::ResourceKind;
    use devo_safety::RuntimePermissionProfile;

    #[test]
    fn windows_native_path_prefix_is_rejected_before_grant_but_mediated_is_available() {
        let path = std::path::Path::new("approved.txt");
        for scope in [
            ApprovalScopeValue::PathPrefix,
            ApprovalScopeValue::PathPrefixPersist,
        ] {
            assert!(
                windows_path_prefix_unsupported(
                    true,
                    true,
                    &scope,
                    &ResourceKind::FileRead,
                    Some(path),
                )
                .unwrap()
                .contains("unsupported")
            );
            assert!(
                windows_path_prefix_unsupported(
                    true,
                    true,
                    &scope,
                    &ResourceKind::FileWrite,
                    Some(path),
                )
                .is_some()
            );
            assert!(
                windows_path_prefix_unsupported(true, true, &scope, &ResourceKind::Network, None,)
                    .is_some(),
                "missing recovered metadata must not bypass PathPrefix rejection"
            );
            assert!(
                windows_path_prefix_unsupported(
                    false,
                    true,
                    &scope,
                    &ResourceKind::FileRead,
                    Some(path),
                )
                .is_none()
            );
            assert!(
                windows_path_prefix_unsupported(
                    true,
                    false,
                    &scope,
                    &ResourceKind::FileRead,
                    Some(path),
                )
                .is_none()
            );
        }
        for scope in [ApprovalScopeValue::Once, ApprovalScopeValue::Session] {
            assert!(
                windows_path_prefix_unsupported(
                    true,
                    true,
                    &scope,
                    &ResourceKind::FileRead,
                    Some(path),
                )
                .is_none()
            );
        }
    }

    #[test]
    fn command_prefix_persist_scope_stores_prefix_in_session_cache() {
        let mut session_cache = ApprovalGrantCache::default();
        let mut turn_cache = ApprovalGrantCache::default();
        let mut pending = pending_approval(/*command_pattern*/ None);
        pending.command_prefix = Some(vec!["git".to_string(), "pull".to_string()]);

        apply_approval_scope_to_state(
            &mut session_cache,
            &mut turn_cache,
            &ApprovalScopeValue::CommandPrefixPersist,
            &pending,
        );

        let mut expected_session_cache = ApprovalGrantCache::default();
        expected_session_cache
            .command_prefixes
            .insert(vec!["git".to_string(), "pull".to_string()]);
        assert_eq!(session_cache, expected_session_cache);
        assert_eq!(turn_cache, ApprovalGrantCache::default());
    }

    #[test]
    fn host_scope_stores_host_in_session_cache() {
        let mut session_cache = ApprovalGrantCache::default();
        let mut turn_cache = ApprovalGrantCache::default();
        let pending = PendingApproval {
            tool_name: "fetch".to_string(),
            resource: Some(devo_safety::ResourceKind::Network),
            path: None,
            host: Some("api.example.com".to_string()),
            command_prefix: None,
            command_pattern: None,
            requests_escalation: false,
            command: None,
            cwd: abs_path(&["workspace"]),
            sandbox_permissions: String::new(),
        };

        apply_approval_scope_to_state(
            &mut session_cache,
            &mut turn_cache,
            &ApprovalScopeValue::Host,
            &pending,
        );

        let mut expected_session_cache = ApprovalGrantCache::default();
        expected_session_cache
            .hosts
            .insert("api.example.com".to_string());
        assert_eq!(session_cache, expected_session_cache);
        assert_eq!(turn_cache, ApprovalGrantCache::default());
    }

    fn pending_approval(command_pattern: Option<Vec<String>>) -> PendingApproval {
        pending_approval_with_escalation(
            command_pattern,
            /*requests_escalation*/ false,
            /*command*/ None,
        )
    }

    fn pending_approval_with_escalation(
        command_pattern: Option<Vec<String>>,
        requests_escalation: bool,
        command: Option<String>,
    ) -> PendingApproval {
        PendingApproval {
            tool_name: "shell_command".to_string(),
            resource: Some(devo_safety::ResourceKind::ShellExec),
            path: None,
            host: None,
            command_prefix: None,
            command_pattern,
            requests_escalation,
            command,
            cwd: abs_path(&["workspace"]),
            sandbox_permissions: if requests_escalation {
                "require_escalated".to_string()
            } else {
                String::new()
            },
        }
    }

    #[test]
    fn session_scope_stores_sandbox_bypass_for_escalation() {
        let mut session_cache = ApprovalGrantCache::default();
        let mut turn_cache = ApprovalGrantCache::default();
        let pending = pending_approval_with_escalation(
            /*command_pattern*/ None,
            /*requests_escalation*/ true,
            Some("npm install".to_string()),
        );

        apply_approval_scope_to_state(
            &mut session_cache,
            &mut turn_cache,
            &ApprovalScopeValue::Session,
            &pending,
        );

        let mut expected_session_cache = ApprovalGrantCache::default();
        expected_session_cache
            .exact_commands
            .insert(("npm install".to_string(), abs_path(&["workspace"])));
        expected_session_cache
            .sandbox_bypass_commands
            .insert(crate::execution::SandboxBypassKey {
                command: "npm install".to_string(),
                cwd: abs_path(&["workspace"]),
                sandbox_permissions: "require_escalated".to_string(),
            });
        assert_eq!(session_cache, expected_session_cache);
        assert_eq!(turn_cache, ApprovalGrantCache::default());
    }

    #[test]
    fn session_scope_with_exact_command_prefers_exact_over_pattern() {
        let mut session_cache = ApprovalGrantCache::default();
        let mut turn_cache = ApprovalGrantCache::default();
        let mut pending = pending_approval(Some(vec![
            "git".to_string(),
            "add".to_string(),
            "*".to_string(),
        ]));
        pending.command = Some("git add file.txt".to_string());

        apply_approval_scope_to_state(
            &mut session_cache,
            &mut turn_cache,
            &ApprovalScopeValue::Session,
            &pending,
        );

        let mut expected_session_cache = ApprovalGrantCache::default();
        expected_session_cache
            .exact_commands
            .insert(("git add file.txt".to_string(), abs_path(&["workspace"])));
        assert_eq!(session_cache, expected_session_cache);
        assert_eq!(turn_cache, ApprovalGrantCache::default());
    }

    #[test]
    fn session_scope_with_pattern_stores_pattern_not_tool_name() {
        let mut session_cache = ApprovalGrantCache::default();
        let mut turn_cache = ApprovalGrantCache::default();
        let pending = pending_approval(Some(vec![
            "git".to_string(),
            "add".to_string(),
            "*".to_string(),
        ]));

        apply_approval_scope_to_state(
            &mut session_cache,
            &mut turn_cache,
            &ApprovalScopeValue::Session,
            &pending,
        );

        let mut expected_session_cache = ApprovalGrantCache::default();
        expected_session_cache.command_patterns.insert(vec![
            "git".to_string(),
            "add".to_string(),
            "*".to_string(),
        ]);
        assert_eq!(session_cache, expected_session_cache);
        assert_eq!(turn_cache, ApprovalGrantCache::default());
    }

    #[test]
    fn session_scope_without_pattern_keeps_tool_grant() {
        let mut session_cache = ApprovalGrantCache::default();
        let mut turn_cache = ApprovalGrantCache::default();
        let pending = pending_approval(/*command_pattern*/ None);

        apply_approval_scope_to_state(
            &mut session_cache,
            &mut turn_cache,
            &ApprovalScopeValue::Session,
            &pending,
        );

        let mut expected_session_cache = ApprovalGrantCache::default();
        expected_session_cache
            .tools
            .insert("shell_command".to_string());
        assert_eq!(session_cache, expected_session_cache);
        assert_eq!(turn_cache, ApprovalGrantCache::default());
    }

    fn abs_path(parts: &[&str]) -> PathBuf {
        #[cfg(windows)]
        let mut path = PathBuf::from(r"C:\");
        #[cfg(unix)]
        let mut path = PathBuf::from("/");

        for part in parts {
            path.push(part);
        }
        path
    }

    const FILE_TOOLS: [(&str, ResourceKind); 3] = [
        ("read", ResourceKind::FileRead),
        ("write", ResourceKind::FileWrite),
        ("edit", ResourceKind::FileWrite),
    ];

    fn file_pending_approval(tool: &str, resource: ResourceKind, path: PathBuf) -> PendingApproval {
        PendingApproval {
            tool_name: tool.into(),
            resource: Some(resource),
            path: Some(path),
            host: None,
            command_prefix: None,
            command_pattern: None,
            requests_escalation: false,
            command: None,
            cwd: abs_path(&["workspace"]),
            sandbox_permissions: String::new(),
        }
    }

    #[test]
    fn once_and_session_file_scopes_never_widen_profile_roots() {
        let file = abs_path(&["workspace", "src", "main.rs"]);
        let original = RuntimePermissionProfile::from_preset(
            PermissionPreset::Default,
            abs_path(&["workspace"]),
        );
        for (tool, resource) in FILE_TOOLS {
            let pending = file_pending_approval(tool, resource, file.clone());
            let mut exact = ApprovalGrantCache::default();
            if tool == "read" {
                exact.read_exact_paths.insert(file.clone());
            } else {
                exact.write_exact_paths.insert(file.clone());
            }
            for (scope, expected) in [
                (ApprovalScopeValue::Once, ApprovalGrantCache::default()),
                (ApprovalScopeValue::Session, exact),
            ] {
                let mut session = ApprovalGrantCache::default();
                let mut turn = ApprovalGrantCache::default();
                let mut profile = original.clone();
                apply_approval_scope_to_state(&mut session, &mut turn, &scope, &pending);
                apply_path_scope_to_permission_profile(&mut profile, &scope, &pending);
                assert_eq!(session, expected, "{tool} {scope:?}");
                assert_eq!(turn, ApprovalGrantCache::default());
                assert_eq!(profile, original);
            }
        }
    }

    #[test]
    fn prefix_scopes_grant_only_the_selected_directory_and_resource() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("src");
        std::fs::create_dir(&dir).unwrap();
        let original = RuntimePermissionProfile::from_preset(
            PermissionPreset::Default,
            temp.path().to_owned(),
        );
        for (tool, resource) in FILE_TOOLS {
            let mut expected = ApprovalGrantCache::default();
            let mut expected_profile = original.clone();
            expected_profile.readable_roots.insert(dir.clone());
            if tool == "read" {
                expected.read_path_prefixes.insert(dir.clone());
            } else {
                expected.write_path_prefixes.insert(dir.clone());
                expected_profile.writable_roots.insert(dir.clone());
            }
            for path in [dir.clone(), dir.join("main.rs")] {
                assert_eq!(path_prefix_grant_root(&path), dir);
                let mut pending = file_pending_approval(tool, resource.clone(), path);
                pending.cwd = temp.path().to_owned();
                for scope in [
                    ApprovalScopeValue::PathPrefix,
                    ApprovalScopeValue::PathPrefixPersist,
                ] {
                    let mut session = ApprovalGrantCache::default();
                    let mut turn = ApprovalGrantCache::default();
                    let mut profile = original.clone();
                    apply_approval_scope_to_state(&mut session, &mut turn, &scope, &pending);
                    apply_path_scope_to_permission_profile(&mut profile, &scope, &pending);
                    assert_eq!(session, expected, "{tool} {scope:?}");
                    assert_eq!(turn, ApprovalGrantCache::default());
                    assert_eq!(profile, expected_profile);
                }
            }
        }
    }
}
