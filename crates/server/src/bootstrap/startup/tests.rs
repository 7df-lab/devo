use super::*;
use crate::ProtocolSet;
use crate::test_support::TestRuntime;
use chrono::Utc;
use devo_core::SessionRecord;
use pretty_assertions::assert_eq;
use tempfile::TempDir;

fn write_root(store: &RolloutStore, root: &Path, title: &str) -> Result<SessionRecord> {
    let record = store.create_session_record(
        SessionId::new(),
        Utc::now(),
        root.to_owned(),
        Vec::new(),
        Some(title.to_owned()),
        Some("test-model".into()),
        /*model_binding_id*/ None,
        /*reasoning_effort_selection*/ None,
        "test-provider".into(),
        /*parent_session_id*/ None,
    );
    store.append_session_meta(&record)?;
    Ok(record)
}

#[tokio::test]
async fn explicit_resume_indexes_only_the_target_before_serving_and_migrates_others() -> Result<()>
{
    let home = TempDir::new()?;
    let root = home.path();
    let db = Arc::new(Database::open(root.join("devo.db"))?);
    let legacy = RolloutStore::new(root.to_owned(), /*event_log*/ None);
    let target = write_root(&legacy, root, "resume")?;
    let other = write_root(&legacy, root, "unrelated")?;
    let store = RolloutStore::new(root.to_owned(), Some(Arc::clone(&db)));
    let target_bytes = std::fs::read(&target.rollout_path)?;
    let other_bytes = std::fs::read(&other.rollout_path)?;

    let discovery = Discovery::prepare(&store, &db, Some(target.id))?;
    assert!(matches!(discovery, Discovery::Targeted(_)));
    assert_eq!(
        db.list_rollout_paths()?,
        [(target.id, target.rollout_path.clone())].into()
    );
    assert!(
        store
            .projected_header(&target.rollout_path, target.id)
            .is_some()
    );
    assert!(
        store
            .projected_header(&other.rollout_path, other.id)
            .is_none()
    );
    assert!(db.cached_rollout_metadata(&other.rollout_path)?.is_none());

    let runtime = ServerRuntime::with_rollout_store(
        root.to_owned(),
        TestRuntime::noop().database(Arc::clone(&db)).deps(root),
        ProtocolSet::default(),
        store.clone(),
    );
    assert!(!runtime.session_index_ready.is_cancelled());
    let task = discovery.start_background(Arc::clone(&runtime), CancellationToken::new());
    let listed = runtime.list_native_sessions().await;
    assert_eq!(listed.len(), 2);
    task.await?;
    assert!(
        store
            .projected_header(&other.rollout_path, other.id)
            .is_some()
    );
    assert!(db.cached_rollout_metadata(&other.rollout_path)?.is_some());
    assert_eq!(std::fs::read(target.rollout_path)?, target_bytes);
    assert_eq!(std::fs::read(other.rollout_path)?, other_bytes);
    runtime.shutdown().await;
    Ok(())
}

#[test]
fn restart_catches_up_appended_title_and_tombstone_without_reviving_a_duplicate() -> Result<()> {
    let home = TempDir::new()?;
    let root = home.path();
    let db_path = root.join("devo.db");
    let store = RolloutStore::new(root.to_owned(), /*event_log*/ None);
    let target = write_root(&store, root, "before")?;
    let duplicate = root.join("sessions").join("legacy.jsonl");
    std::fs::copy(&target.rollout_path, &duplicate)?;
    let db = Database::open(db_path.clone())?;
    store.index_rollout_metadata(&db)?;
    drop(db);
    store.append_title_update_at(
        &target.rollout_path,
        target.id,
        "after".into(),
        target.title,
    )?;
    let db = Database::open(db_path)?;
    store.index_rollout_metadata(&db)?;
    assert_eq!(
        db.get_session(&target.id)?.unwrap().title,
        Some("after".to_owned())
    );
    assert_eq!(
        db.get_session_index(&target.id)?.unwrap().rollout_path,
        Some(target.rollout_path.clone())
    );

    store.append_session_deleted_at(&duplicate, target.id, Utc::now())?;
    store.index_rollout_metadata(&db)?;
    assert_eq!(db.get_session(&target.id)?, None);
    // A conflicting cached header cannot override a cross-file tombstone.
    assert!(matches!(
        Discovery::prepare(&store, &db, Some(target.id))?,
        Discovery::Complete(_)
    ));
    assert_eq!(db.get_session(&target.id)?, None);
    Ok(())
}

#[test]
fn corrupt_tail_and_malformed_cache_fall_back_without_rewriting_the_journal() -> Result<()> {
    use std::io::Write;

    let home = TempDir::new()?;
    let root = home.path();
    let db = Database::open(root.join("devo.db"))?;
    let store = RolloutStore::new(root.to_owned(), /*event_log*/ None);
    let target = write_root(&store, root, "intact")?;
    let path = &target.rollout_path;
    std::fs::OpenOptions::new()
        .append(true)
        .open(path)?
        .write_all(b"{not json\n")?;
    let before = std::fs::read(path)?;
    db.cache_rollout_metadata(path, crate::persistence::journal_stamp(path), b"bad cache")?;
    assert!(matches!(
        Discovery::prepare(&store, &db, Some(target.id))?,
        Discovery::Targeted(_)
    ));
    assert_eq!(db.get_session(&target.id)?.unwrap().title, target.title);
    assert!(store.projected_header(path, target.id).is_none());
    assert_eq!(std::fs::read(path)?, before);
    Ok(())
}

#[test]
fn stale_resume_hint_never_becomes_a_path_outside_the_sessions_directory() -> Result<()> {
    let home = TempDir::new()?;
    let root = home.path();
    let db = Database::open(root.join("devo.db"))?;
    let store = RolloutStore::new(root.to_owned(), /*event_log*/ None);
    let target = write_root(&store, root, "legitimate")?;
    let invalid = SessionId::from_string("../untrusted".into());
    assert!(matches!(
        Discovery::prepare(&store, &db, Some(invalid))?,
        Discovery::Complete(_)
    ));
    assert_eq!(
        db.list_rollout_paths()?,
        [(target.id, target.rollout_path)].into()
    );
    Ok(())
}

#[test]
fn explicit_rebuild_repairs_cached_values_and_deletion_evicts_metadata() -> Result<()> {
    let home = TempDir::new()?;
    let root = home.path();
    let db = Arc::new(Database::open(root.join("devo.db"))?);
    let store = RolloutStore::new(root.to_owned(), Some(Arc::clone(&db)));
    let target = write_root(&store, root, "canonical")?;
    let path = &target.rollout_path;
    store.index_rollout_metadata(&db)?;
    let original = db.get_session(&target.id)?.unwrap();
    let mut stale = original.clone();
    stale.title = Some("stale".to_owned());
    db.upsert_session(stale, Some(path))?;
    store.index_rollout_metadata(&db)?;
    assert_eq!(db.get_session(&target.id)?, Some(original));
    assert!(db.cached_rollout_metadata(path)?.is_some());
    store.append_session_deleted_at(path, target.id, Utc::now())?;
    assert!(db.cached_rollout_metadata(path)?.is_none());
    store.index_rollout_metadata(&db)?;
    assert_eq!(db.get_session(&target.id)?, None);
    assert!(db.cached_rollout_metadata(path)?.is_some());
    store.delete_session_journal(
        &target.id,
        Some(path),
        /*session_dir*/ None,
        /*delete_root_tree*/ true,
    )?;
    assert!(db.cached_rollout_metadata(path)?.is_none());
    Ok(())
}
