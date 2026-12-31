//! Deactivation uses Native session/delete and must only examine devo journals.
use super::*;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn deactivation_ignores_protocol_traces_in_another_agents_tmp_directory() -> Result<()> {
    let home = TempDir::new()?;
    let runtime = build_runtime(home.path(), Arc::new(ScriptedProvider::for_agent_tasks([])))?;
    let (connection, _notifications) = initialize_connection(&runtime).await?;
    let target = start_parent_session(&runtime, connection, home.path()).await?;
    let sandbox = expected_child_dir(home.path(), SessionId::new(), SessionId::new())
        .join("tmp")
        .join("isolated-home");
    std::fs::create_dir_all(&sandbox)?;
    let trace = sandbox.join("trace.jsonl");
    let bytes = b"{\"kind\":\"request\",\"method\":\"initialize\"}\n";
    std::fs::write(&trace, bytes)?;

    delete_session(&runtime, connection, target).await?;
    assert!(!root_journal(home.path(), target).exists());
    assert_eq!(std::fs::read(&trace)?, bytes);
    let db = Database::open(home.path().join(DB_FILE))?;
    assert!(db.get_session_index(&target)?.is_none());
    runtime.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn discovery_does_not_import_an_isolated_devo_home_as_agent_lineage() -> Result<()> {
    let home = TempDir::new()?;
    let sandbox = expected_child_dir(home.path(), SessionId::new(), SessionId::new())
        .join("tmp")
        .join("isolated-home");
    std::fs::create_dir_all(&sandbox)?;
    let nested = build_runtime(&sandbox, Arc::new(ScriptedProvider::for_agent_tasks([])))?;
    let (connection, _notifications) = initialize_connection(&nested).await?;
    let other = start_parent_session(&nested, connection, &sandbox).await?;
    nested.shutdown().await;
    let journal = root_journal(&sandbox, other);
    let original = std::fs::read(&journal)?;

    let outer = build_runtime(home.path(), Arc::new(ScriptedProvider::for_agent_tasks([])))?;
    outer.refresh_session_index()?;
    let db = Database::open(home.path().join(DB_FILE))?;
    assert!(
        db.get_session_index(&other)?.is_none(),
        "nested session leaked into the outer index"
    );
    let (connection, _notifications) = initialize_connection(&outer).await?;
    let response = rpc(
        &outer,
        connection,
        113,
        "session/delete",
        json!({"sessionId":other}),
    )
    .await?;
    ensure_success(&response)?;
    assert_eq!(std::fs::read(&journal)?, original);
    outer.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn previously_indexed_nested_home_is_invisible_and_cannot_be_deleted_from_outer_home()
-> Result<()> {
    let home = TempDir::new()?;
    let sandbox = expected_child_dir(home.path(), SessionId::new(), SessionId::new())
        .join("tmp")
        .join("isolated-home");
    std::fs::create_dir_all(&sandbox)?;
    let nested = build_runtime(&sandbox, Arc::new(ScriptedProvider::for_agent_tasks([])))?;
    let (connection, _notifications) = initialize_connection(&nested).await?;
    let other = start_parent_session(&nested, connection, &sandbox).await?;
    nested.shutdown().await;
    let journal = root_journal(&sandbox, other);
    let original = std::fs::read(&journal)?;
    // Simulate a pre-fix discovery pass. Preserve the index row and every
    // nested file, even if the outer client already knows the imported ID.
    let row = Database::open(sandbox.join(DB_FILE))?
        .get_session(&other)?
        .context("nested index")?;
    let db = Database::open(home.path().join(DB_FILE))?;
    db.upsert_rollout_index_session(row.clone(), Some(&journal))?;
    // A nested home's older children may have independent journals outside
    // its sessions/ directory. Losing the root must not turn them into
    // deletion-retry candidates.
    let child_id = SessionId::new();
    let legacy = sandbox
        .join("session-artifacts")
        .join(other.as_str())
        .join("sub-nested")
        .join(format!("{child_id}.jsonl"));
    let child = SessionIndexRow {
        session_id: child_id,
        parent_session_id: Some(other),
        agent_path: Some("root/nested".into()),
        ..row
    };
    db.upsert_rollout_index_session(child, Some(&legacy))?;
    assert!(
        db.get_session_index(&child_id)?.is_none(),
        "nested child escaped its isolated home"
    );
    let outer = build_runtime(home.path(), Arc::new(ScriptedProvider::for_agent_tasks([])))?;
    let (connection, _notifications) = initialize_connection(&outer).await?;
    delete_session(&outer, connection, other).await?;
    assert!(
        journal.is_file(),
        "outer deletion unlinked the nested journal"
    );
    assert_eq!(std::fs::read(&journal)?, original);
    assert!(db.get_session_index(&other)?.is_none());
    assert!(db.list_root_sessions()?.is_empty());
    assert!(db.list_sessions()?.is_empty());
    assert!(db.list_rollout_paths()?.is_empty());
    let sqlite = rusqlite::Connection::open(home.path().join(DB_FILE))?;
    for (id, original_path) in [(other, journal), (child_id, legacy)] {
        let stored: String = sqlite.query_row(
            "SELECT rollout_path FROM sessions WHERE id=?1",
            [id.as_str()],
            |row| row.get(0),
        )?;
        assert_eq!(PathBuf::from(stored), original_path);
    }
    outer.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn damaged_legacy_grandchild_blocks_deletion_before_any_tombstone() -> Result<()> {
    let home = TempDir::new()?;
    let runtime = build_runtime(home.path(), Arc::new(ScriptedProvider::for_agent_tasks([])))?;
    let (connection, _notifications) = initialize_connection(&runtime).await?;
    let root = start_parent_session(&runtime, connection, home.path()).await?;
    let journal = root_journal(home.path(), root);
    let before = std::fs::read(&journal)?;
    let legacy = home
        .path()
        .join("session-artifacts")
        .join(root.as_str())
        .join("sub-first")
        .join("sub-second");
    std::fs::create_dir_all(&legacy)?;
    let child = legacy.join("a5edd9a5-3faf-4550-9c88-d6c62a17b3aa.jsonl");
    let damaged = b"{invalid journal}\n";
    std::fs::write(&child, damaged)?;

    let response = rpc(
        &runtime,
        connection,
        114,
        "session/delete",
        json!({"sessionId":root}),
    )
    .await?;
    let error = response["error"]["message"]
        .as_str()
        .context("expected a storage error")?;
    assert!(error.contains("is damaged at line 1"), "{error}");
    assert_eq!(std::fs::read(&journal)?, before);
    assert_eq!(std::fs::read(&child)?, damaged);
    runtime.shutdown().await;
    Ok(())
}
