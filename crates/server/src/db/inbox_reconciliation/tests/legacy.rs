use super::*;
use devo_core::{ROLLOUT_FORMAT_VERSION, RolloutLine};
use devo_protocol::native::item::{ItemEnvelope, ItemState};
use pretty_assertions::assert_eq;
use std::io::Write;

fn legacy_item(
    session_id: SessionId,
    turn_id: TurnId,
    id: ItemId,
    event: Option<&str>,
) -> RolloutLine {
    let now = Utc::now();
    RolloutLine::Item {
        v: ROLLOUT_FORMAT_VERSION,
        timestamp: now,
        delivery: None,
        item: ItemEnvelope {
            id,
            session_id,
            turn_id,
            seq: 1,
            revision: 1,
            created_at: now,
            updated_at: now,
            state: ItemState::Completed,
            item: Item::UserMessage {
                origin: None,
                client_user_message_id: event.map(str::to_owned),
                content: vec![UserInput::Text {
                    text: "identical body".into(),
                }],
                entry: UserMessageEntry::Queue,
            },
            parent_id: None,
        },
    }
}

fn rolled_back_history(
    db: &Database,
    session: SessionId,
    items: Vec<RolloutLine>,
) -> Result<CanonicalHistory> {
    let dir = TempDir::new()?;
    let path = dir.path().join("legacy.jsonl");
    let mut file = std::fs::File::create(&path)?;
    let now = Utc::now();
    let meta = RolloutLine::SessionMeta {
        timestamp: now,
        v: ROLLOUT_FORMAT_VERSION,
        session: Box::new(db.get_session(&session)?.unwrap().into_native_session()),
        extras: None,
    };
    let rollback = RolloutLine::SessionRollback {
        timestamp: now,
        v: ROLLOUT_FORMAT_VERSION,
        session_id: session,
        retained_turn_ids: vec![],
        retained_item_ids: vec![],
        latest_turn_id: None,
    };
    for line in std::iter::once(meta).chain(items).chain([rollback]) {
        writeln!(file, "{}", serde_json::to_string(&line)?)?;
    }
    drop(file);
    let history = devo_core::read_canonical_history_for_session(&path, &session)?;
    assert!(history.items.is_empty());
    Ok(history)
}

#[test]
fn rollback_cannot_revive_an_already_materialized_legacy_input() -> Result<()> {
    let (db, _dir, session) = database();
    let old = item("legacy");
    let owner = TurnId::new();
    let delivered = ItemId::new();
    db.admit_inbox(&session, &old)?;
    let history = rolled_back_history(
        &db,
        session,
        vec![legacy_item(session, owner, delivered, Some("legacy"))],
    )?;
    db.reconcile_inbox(&session, Some(&history), &[])?;
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!([]));
    assert_eq!(
        db.inbox_receipt(&session, &old.admission_key())?,
        Some((delivered, Some(owner)))
    );
    assert!(!db.admit_inbox(&session, &item("legacy"))?);
    Ok(())
}

#[test]
fn settled_pre_upgrade_claim_reuses_the_history_id() -> Result<()> {
    let (db, dir, session) = database();
    let queued = item("settled");
    let owner = TurnId::new();
    let delivered = ItemId::new();
    db.admit_inbox(&session, &queued)?;
    db.claim_queue_steer(&session, &queued, &owner)?;
    db.remove_pending_by_id(&session, QueueType::Steer, &queued.id)?;
    let history = rolled_back_history(
        &db,
        session,
        vec![legacy_item(session, owner, delivered, Some("settled"))],
    )?;
    db.reconcile_inbox(&session, Some(&history), &[])?;
    drop(db);
    let db = Database::open(dir.path().join("queue.db"))?;
    db.reconcile_inbox(&session, Some(&history), &[])?;
    assert_eq!(
        db.inbox_receipt(&session, &queued.admission_key())?,
        Some((delivered, Some(owner)))
    );
    assert!(!db.admit_inbox(&session, &item("settled"))?);
    Ok(())
}

#[test]
fn legacy_history_without_waiters_or_receipts_restores_the_first_identity() -> Result<()> {
    let (db, _dir, session) = database();
    let owner = TurnId::new();
    let delivered = ItemId::new();
    let history = rolled_back_history(
        &db,
        session,
        vec![
            legacy_item(
                SessionId::new(),
                TurnId::new(),
                ItemId::new(),
                Some("legacy"),
            ),
            legacy_item(session, owner, delivered, Some("legacy")),
            legacy_item(session, TurnId::new(), ItemId::new(), Some("legacy")),
        ],
    )?;
    db.reconcile_inbox(&session, Some(&history), &[])?;
    let retry = item("legacy");
    assert!(!db.admit_inbox(&session, &retry)?);
    assert_eq!(
        db.inbox_receipt(&session, &retry.admission_key())?,
        Some((delivered, Some(owner)))
    );
    Ok(())
}

#[test]
fn rolled_back_anonymous_message_cannot_release_a_prior_start_claim() -> Result<()> {
    let (db, _dir, session) = database();
    let queued = item("old");
    let owner = TurnId::new();
    db.admit_inbox(&session, &queued)?;
    db.claim_queue_steer(&session, &queued, &owner)?;
    db.conn
        .lock()
        .unwrap()
        .execute("UPDATE queue_steer_receipts SET starts_turn=1", [])?;
    let history = rolled_back_history(
        &db,
        session,
        vec![legacy_item(
            session,
            owner,
            ItemId::new(),
            /*event*/ None,
        )],
    )?;
    db.reconcile_inbox(&session, Some(&history), &[])?;
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!([]));
    assert_eq!(archived(&db, &session), json!([queued]));
    Ok(())
}

#[test]
fn fork_uses_actual_turn_ownership_even_when_copy_timestamps_are_new() -> Result<()> {
    use devo_protocol::native::turn::{Turn, TurnKind, TurnStatus};
    let (db, _dir, session) = database();
    let source = SessionId::new();
    let cut = TurnId::new();
    db.conn.lock().unwrap().execute(
        "UPDATE sessions SET created_at=100, fork_from_id=?2, fork_at_turn_id=?3 WHERE id=?1",
        params![session.as_str(), source.as_str(), cut.as_str()],
    )?;
    let model = db
        .get_session(&session)?
        .unwrap()
        .into_native_session()
        .model;
    let local = TurnId::new();
    let mut lines = Vec::new();
    let mut expected = Vec::new();
    let mut local_owner = None;
    for (label, id, started) in [
        ("old unmarked", TurnId::new(), 90),
        ("marked", TurnId::new(), 110),
        ("fork point", cut, 100),
        ("local", local, 120),
    ] {
        let extras = (label == "marked")
            .then(|| serde_json::from_value(json!({"inherited_from_session_id":source})).unwrap());
        let started_at = Utc.timestamp_opt(started, 0).unwrap();
        lines.push(RolloutLine::Turn {
            v: ROLLOUT_FORMAT_VERSION,
            timestamp: Utc::now(),
            turn: Box::new(Turn {
                id,
                session_id: session,
                sequence: lines.len() as u32 + 1,
                kind: TurnKind::Regular,
                status: TurnStatus::Completed,
                model: model.clone(),
                started_at,
                completed_at: Some(started_at),
                error: None,
                usage: None,
            }),
            extras,
        });
        let copied = ItemId::new();
        lines.push(legacy_item(session, id, copied, Some(label)));
        let waiter = item(label);
        assert!(db.admit_inbox(&session, &waiter)?);
        if id == local {
            local_owner = Some((copied, Some(local)));
        } else {
            expected.push(waiter);
        }
    }
    let history = rolled_back_history(&db, session, lines)?;
    db.reconcile_inbox(&session, Some(&history), &[])?;
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!(expected));
    assert_eq!(
        db.inbox_receipt(&session, &item("local").admission_key())?,
        local_owner
    );
    for waiter in expected {
        assert_eq!(
            db.inbox_receipt(&session, &waiter.admission_key())?,
            Some((waiter.id, None))
        );
    }
    Ok(())
}

#[test]
fn only_committed_migration_can_skip_a_full_journal_read() -> Result<()> {
    let (db, dir, session) = database();
    db.reconcile_inbox(&session, /*history*/ None, &[])?;
    assert!(db.inbox_migration_needed(&session)?);
    let history = rolled_back_history(
        &db,
        session,
        vec![legacy_item(
            session,
            TurnId::new(),
            ItemId::new(),
            Some("prior"),
        )],
    )?;
    db.conn.lock().unwrap().execute_batch(
        "CREATE TRIGGER reject_migration BEFORE INSERT ON inbox_migrations BEGIN SELECT RAISE(ABORT,'test'); END;"
    )?;
    assert!(db.reconcile_inbox(&session, Some(&history), &[]).is_err());
    assert!(db.inbox_migration_needed(&session)?);
    assert_eq!(
        db.inbox_receipt(&session, &item("prior").admission_key())?,
        None
    );
    db.conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_migration;")?;
    db.reconcile_inbox(&session, Some(&history), &[])?;
    drop(db);
    let db = Database::open(dir.path().join("queue.db"))?;
    assert!(!db.inbox_migration_needed(&session)?);
    assert!(!db.admit_inbox(&session, &item("prior"))?);
    db.delete_session(&session)?;
    assert!(db.inbox_migration_needed(&session)?);
    Ok(())
}
