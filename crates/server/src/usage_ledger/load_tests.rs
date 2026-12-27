use super::*;
use pretty_assertions::assert_eq;
use tempfile::TempDir;

#[test]
fn load_nested_agent_skips_unrelated_corrupt_rows_and_user_forks() -> Result<()> {
    let home = TempDir::new()?;
    let db_path = home.path().join("devo.db");
    let db = Arc::new(Database::open(db_path.clone())?);
    let store = RolloutStore::new(home.path().to_owned(), /*event_log*/ None);
    let root = store.create_session_record(
        SessionId::new(),
        Utc::now(),
        home.path().to_owned(),
        Vec::new(),
        /*title*/ None,
        Some("test".to_owned()),
        /*model_binding_id*/ None,
        /*reasoning_effort_selection*/ None,
        "test-provider".into(),
        /*parent_session_id*/ None,
    );
    store.append_session_meta(&root)?;
    let mut child = root.clone();
    child.id = SessionId::new();
    child.parent_session_id = Some(root.id);
    child.agent_path = Some("root/child".into());
    store.append_session_meta_at(
        &root.rollout_path,
        &devo_core::native_session_from_record(&child)?,
        Some(devo_core::session_persistence_extras_from_record(&child)),
    )?;
    let mut nested = child.clone();
    nested.id = SessionId::new();
    nested.parent_session_id = Some(child.id);
    nested.agent_path = Some("root/child/nested".into());
    store.append_session_meta_at(
        &root.rollout_path,
        &devo_core::native_session_from_record(&nested)?,
        Some(devo_core::session_persistence_extras_from_record(&nested)),
    )?;
    let mut legacy = child.clone();
    legacy.id = SessionId::new();
    legacy.rollout_path = store.allocate_rollout_path(&legacy.id);
    legacy.agent_path = Some("root/legacy".into());
    store.append_session_meta(&legacy)?;
    store.index_rollout_metadata(&db)?;

    // Older user forks used parent_session_id without an agent path. The
    // missing journal must never be opened when resolving the agent family.
    let mut fork = crate::persistence::session_index_row_from_record(&root, root.created_at);
    fork.session_id = SessionId::new();
    fork.parent_session_id = Some(root.id);
    db.upsert_session(&fork, Some(&store.allocate_rollout_path(&fork.session_id)))?;
    rusqlite::Connection::open(db_path)?.execute(
        "INSERT INTO sessions(id,cwd,created_at,updated_at,additional_directories)
         VALUES (?1,?2,0,0,'broken JSON')",
        rusqlite::params![SessionId::new().as_str(), home.path().to_string_lossy()],
    )?;
    assert!(db.list_sessions().is_err());
    let ledger = UsageLedger::new(store, db);
    ledger.load_session(nested.id)?;
    assert_eq!(
        ledger.affected_sessions(nested.id),
        vec![nested.id, child.id, root.id]
    );
    assert_eq!(
        ledger.affected_sessions(legacy.id),
        vec![legacy.id, root.id]
    );
    assert_eq!(ledger.session_usage(fork.session_id), None);
    let loaded = ledger
        .state
        .lock()
        .unwrap()
        .loaded_paths
        .keys()
        .cloned()
        .collect::<std::collections::HashSet<_>>();
    assert_eq!(loaded, [root.rollout_path, legacy.rollout_path].into());
    Ok(())
}
