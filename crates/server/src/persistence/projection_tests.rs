use super::{append_basic_session_lines, test_deps};
use crate::persistence::{RolloutStore, journal_stamp};
use devo_core::durable_execution::{ExecutionRecord, ExecutionReplay};
use devo_core::{InternalRecord, RolloutLine, read_canonical_history_for_session};
use devo_protocol::native::page::PageParams;
use pretty_assertions::assert_eq;
use std::io::Write;

#[test]
fn projection_restarts_from_a_valid_boundary_and_rejects_incomplete_updates() -> anyhow::Result<()>
{
    let tmp = tempfile::tempdir()?;
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    let record = append_basic_session_lines(&store, tmp.path());
    let id = record.id;
    let path = store.allocate_rollout_path(&id);
    let original = std::fs::read(&path)?;
    store.ensure_projection(&path)?;
    assert_eq!(std::fs::read(&path)?, original);
    let first = journal_stamp(&path);
    let title = devo_core::title_line(
        chrono::Utc::now(),
        id,
        "after restart".to_string(),
        /*previous_title*/ None,
    );
    let bytes = serde_json::to_vec(&title)?;
    let mut writer = std::fs::OpenOptions::new().append(true).open(&path)?;
    writer.write_all(&bytes[..10])?;
    assert!(store.ensure_projection(&path).is_err());
    assert!(store.projected_header(&path, id).is_none());
    let cache = rusqlite::Connection::open(store.index_path(&path)?)?;
    let saved: Vec<u8> = cache.query_row("SELECT version FROM head", [], |r| r.get(0))?;
    assert_eq!(
        serde_json::from_slice::<crate::persistence::JournalStamp>(&saved)?,
        first
    );
    writer.write_all(&bytes[10..])?;
    writer.write_all(b"\n\n")?;
    drop(writer);
    let reopened = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    reopened.ensure_projection(&path)?;
    assert_eq!(
        reopened.projected_header(&path, id),
        read_canonical_history_for_session(&path, &id)?.session
    );
    let state = reopened
        .projected_writer(&path)
        .expect("valid writer snapshot");
    assert_eq!(state.next_line_index, 5);
    reopened.append_session_deleted_at(&path, id, chrono::Utc::now())?;
    reopened.ensure_projection(&path)?;
    assert!(reopened.projected_header(&path, id).is_none());
    assert_eq!(
        reopened.journal_session_membership(&path, &id)?,
        (true, true)
    );
    std::fs::write(&path, &original)?;
    reopened.ensure_projection(&path)?;
    assert_eq!(
        reopened.projected_header(&path, id),
        read_canonical_history_for_session(&path, &id)?.session
    );
    Ok(())
}

#[tokio::test]
async fn indexed_pages_keep_the_original_order_across_revisions() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    let record = append_basic_session_lines(&store, tmp.path());
    let id = record.id;
    let path = store.allocate_rollout_path(&id);
    let original = read_canonical_history_for_session(&path, &id)?
        .items
        .remove(0);
    let mut extra = Vec::new();
    for seq in [3, 2, 4, 1] {
        let mut item = original.clone();
        item.seq = seq;
        if seq == 1 {
            item.revision += 1;
        } else {
            item.id = devo_core::ItemId::new();
        }
        extra.push(RolloutLine::Item {
            delivery: None,
            v: 2,
            timestamp: chrono::Utc::now(),
            item,
        });
    }
    store.append_rollout_lines(&path, extra)?;
    store.ensure_projection(&path)?;
    let deps = test_deps(tmp.path());
    let (_, history) = store
        .projected_runtime(&path, id, &deps)
        .await?
        .expect("indexed history");
    assert_eq!(history, read_canonical_history_for_session(&path, &id)?);
    let expected = devo_core::active_path_items(&history).unwrap_or(history.items);
    for cursor in [None, Some(String::from("tail"))] {
        let backwards = cursor.is_some();
        let mut page = PageParams {
            limit: Some(1),
            cursor,
        };
        let mut items = Vec::new();
        for _ in 0..=expected.len() {
            let data = store
                .projected_items(&path, id, /*turn*/ None, &page)
                .expect("indexed page");
            items.extend(data.data);
            page.cursor = data.next_cursor;
            if page.cursor.is_none() {
                break;
            }
        }
        assert!(page.cursor.is_none());
        if backwards {
            items.reverse();
        }
        assert_eq!(items, expected);
    }
    Ok(())
}

#[test]
fn indexed_execution_applies_only_new_deltas_and_invalidates_after_replacement()
-> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    let record = append_basic_session_lines(&store, tmp.path());
    let id = record.id;
    let path = store.allocate_rollout_path(&id);
    let turn = read_canonical_history_for_session(&path, &id)?.turns[0].id;
    let call = devo_core::ResponseItem::ToolCall {
        id: "tool".into(),
        name: "test".into(),
        input: serde_json::json!({}),
    };
    let mut expected = ExecutionReplay::default();
    for record in [
        ExecutionRecord::PromptCheckpoint {
            items: vec![call],
            incorporated_input_ids: Vec::new(),
            turn_input_indices: vec![],
            counters: None,
        },
        ExecutionRecord::LegCheckpoint {
            from: 1,
            items: vec![devo_core::ResponseItem::ToolCallOutput {
                tool_use_id: "tool".into(),
                content: "answer".into(),
                is_error: false,
            }],
            incorporated_input_ids: Vec::new(),
            turn_input_indices: vec![],
            counters: None,
        },
    ] {
        expected.apply(&record)?;
        store.append_rollout_lines(
            &path,
            vec![RolloutLine::Internal {
                v: 2,
                timestamp: chrono::Utc::now(),
                session_id: id,
                turn_id: Some(turn),
                seq: 0,
                entry: InternalRecord::Execution { record },
            }],
        )?;
        store.ensure_projection(&path)?;
        assert_eq!(
            store.projected_execution(&path, id, turn),
            Some(expected.clone())
        );
    }
    std::fs::write(&path, b"bad row\n")?;
    assert!(store.ensure_projection(&path).is_err());
    assert!(store.projected_execution(&path, id, turn).is_none());
    Ok(())
}

#[tokio::test]
async fn deferred_actor_installs_the_same_history_once_for_concurrent_readers() -> anyhow::Result<()>
{
    let tmp = tempfile::tempdir()?;
    let runtime = crate::test_support::TestRuntime::noop().runtime(tmp.path());
    let store = runtime.rollout_store();
    let record = append_basic_session_lines(&store, tmp.path());
    let id = record.id;
    let path = &record.rollout_path;
    store.ensure_projection(path)?;
    let full = runtime.hydrate_runtime_session(id, path).await?;
    assert!(!full.deferred_history);
    assert!(!full.history_items.is_empty());
    let idle = runtime.hydrate_runtime_session(id, path).await?;
    assert!(idle.deferred_history);
    assert!(idle.history_items.is_empty());
    let handle = runtime.get_or_load_parent_session(id).await?;
    let (first, second) = tokio::join!(handle.resume_snapshot(), handle.resume_snapshot());
    for snapshot in [first, second] {
        assert_eq!(
            snapshot.expect("restored actor").history_items,
            full.history_items
        );
    }
    runtime.shutdown().await;
    Ok(())
}

#[test]
fn paging_after_an_append_refreshes_the_active_path() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    let record = append_basic_session_lines(&store, tmp.path());
    let id = record.id;
    let path = &record.rollout_path;
    store.ensure_projection(path)?;
    store.prepare_journal_histories(path, &tokio_util::sync::CancellationToken::new());
    let mut next = read_canonical_history_for_session(path, &id)?
        .items
        .remove(0);
    next.id = devo_core::ItemId::new();
    next.seq += 1;
    store.append_rollout_lines(
        path,
        vec![RolloutLine::Item {
            delivery: None,
            v: 2,
            timestamp: chrono::Utc::now(),
            item: next,
        }],
    )?;
    store.ensure_projection(path)?;
    let page = PageParams {
        limit: Some(50),
        cursor: Some("tail".to_string()),
    };
    let expected = read_canonical_history_for_session(path, &id)?;
    assert_eq!(
        store
            .projected_items(path, id, /*turn*/ None, &page)
            .expect("new page")
            .data,
        expected.items
    );
    assert_eq!(
        store.projected_occupancy(path, id),
        Some(expected.latest_context_occupancy)
    );
    Ok(())
}

#[test]
fn deletion_reuses_validated_lineage_including_tombstones_from_older_projections()
-> anyhow::Result<()> {
    use devo_protocol::native::session::SessionParent;
    let tmp = tempfile::tempdir()?;
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    let parent = append_basic_session_lines(&store, tmp.path()).id;
    let path = store.allocate_rollout_path(&parent);
    let mut session = read_canonical_history_for_session(&path, &parent)?
        .session
        .unwrap();
    let child = devo_core::SessionId::new();
    session.id = child;
    session.parent = Some(SessionParent::Agent {
        session_id: parent,
        role: None,
    });
    store.append_rollout_lines(
        &path,
        vec![devo_core::session_line(
            *session,
            /*extras*/ None,
            chrono::Utc::now(),
        )],
    )?;
    store.append_session_deleted_at(&path, child, chrono::Utc::now())?;
    store.ensure_projection(&path)?;

    // Simulate a previous version's complete projection without lineage.
    let cache = rusqlite::Connection::open(store.index_path(&path)?)?;
    let bytes: Vec<u8> = cache.query_row("SELECT state FROM head", [], |row| row.get(0))?;
    let mut state: serde_json::Value = serde_json::from_slice(&bytes)?;
    state["membership"]["index"]
        .as_object_mut()
        .unwrap()
        .remove("lineage");
    cache.execute("UPDATE head SET state=?1", [serde_json::to_vec(&state)?])?;
    drop(cache);
    drop(store);
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    assert_eq!(store.persisted_agent_edges()?, vec![(child, parent)]);
    assert_eq!(store.raw_session_parent(&path, &child)?, Some(Some(parent)));
    let journal = store.shared_journal(&path)?;
    let cached = journal
        .membership
        .lock()
        .unwrap()
        .clone()
        .expect("first pass must populate validated membership");
    assert_eq!(store.persisted_agent_edges()?, vec![(child, parent)]);
    assert!(std::sync::Arc::ptr_eq(
        &cached.1,
        &store.journal_membership_index(&path)?
    ));
    // A changed journal must revalidate before deletion can proceed.
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)?
        .write_all(b"{broken journal}\n")?;
    assert!(store.persisted_agent_edges().is_err());
    Ok(())
}

#[test]
fn empty_output_cleanup_never_opens_an_unrelated_journal() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    let other = append_basic_session_lines(&store, tmp.path());
    let unrelated = store.allocate_rollout_path(&other.id);
    // A parser tripwire for the GC pass only. Lineage validation must
    // independently reject this journal before any delete can begin.
    std::fs::write(&unrelated, b"{damaged}\n")?;
    assert!(store.persisted_agent_edges().is_err());
    store.collect_unreferenced_outputs(&[])?;
    Ok(())
}

#[test]
fn output_cleanup_upgrades_legacy_execution_facts_and_preserves_shared_files() -> anyhow::Result<()>
{
    use devo_core::tools::output_store::OutputStore;
    use std::sync::Arc;

    let tmp = tempfile::tempdir()?;
    let store = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    let source = append_basic_session_lines(&store, tmp.path()).id;
    let fork = append_basic_session_lines(&store, tmp.path()).id;
    let outputs = Arc::new(OutputStore::new(
        tmp.path().join("source.outputs"),
        source.to_string(),
    ));
    let shared = outputs.save("shared", b"shared data")?;
    let private = outputs.save("private", b"private data")?;
    for (id, artifacts) in [
        (source, vec![private.clone(), shared.clone()]),
        (fork, vec![shared.clone()]),
    ] {
        let path = store.allocate_rollout_path(&id);
        let rows = [
            ExecutionRecord::IntentBatch { calls: Vec::new() },
            ExecutionRecord::OutputArtifacts { artifacts },
        ]
        .into_iter()
        .map(|record| RolloutLine::Internal {
            v: 2,
            timestamp: chrono::Utc::now(),
            session_id: id,
            turn_id: None,
            seq: 0,
            entry: InternalRecord::Execution { record },
        })
        .collect();
        store.append_rollout_lines(&path, rows)?;
        store.ensure_projection(&path)?;
    }
    let fork_path = store.allocate_rollout_path(&fork);
    let index = rusqlite::Connection::open(store.index_path(&fork_path)?)?;
    let bytes: Vec<u8> = index.query_row("SELECT state FROM head", [], |row| row.get(0))?;
    let mut state: serde_json::Value = serde_json::from_slice(&bytes)?;
    state.as_object_mut().unwrap().remove("output_records");
    index.execute("UPDATE head SET state=?1", [serde_json::to_vec(&state)?])?;
    index.execute("UPDATE facts SET ordinal=NULL WHERE kind='execution'", [])?;
    assert!(store.delete_session_journal(
        &source,
        Some(&store.allocate_rollout_path(&source)),
        /*session_dir*/ None,
        /*delete_root_tree*/ true,
    )?);
    assert!(!private.path.exists());
    assert_eq!(std::fs::read(&shared.path)?, b"shared data");
    let missing: u64 = index.query_row(
        "SELECT COUNT(*) FROM facts WHERE kind='execution' AND ordinal IS NULL",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(missing, 0);
    assert_eq!(
        store.journal_output_references(&fork_path)?,
        vec![shared.clone()]
    );
    // Byte coverage alone would miss a corrupted output classification.
    assert_eq!(
        index.execute(
            "UPDATE facts SET ordinal=0 WHERE kind='execution' AND ordinal=2",
            [],
        )?,
        1
    );
    assert_eq!(
        store.journal_output_references(&fork_path)?,
        vec![shared.clone()]
    );
    // A missing fact in an otherwise current projection must not make a
    // surviving fork appear to have released its output.
    assert_eq!(
        index.execute(
            "DELETE FROM facts WHERE pos=(SELECT MAX(pos) FROM facts WHERE kind='execution')",
            [],
        )?,
        1
    );
    drop(index);
    store.collect_unreferenced_outputs(std::slice::from_ref(&shared))?;
    assert_eq!(std::fs::read(&shared.path)?, b"shared data");
    let reopened = RolloutStore::new(tmp.path().to_owned(), /*event_log*/ None);
    assert!(reopened.delete_session_journal(
        &fork,
        Some(&fork_path),
        /*session_dir*/ None,
        /*delete_root_tree*/ true,
    )?);
    assert!(!shared.path.exists());
    Ok(())
}
