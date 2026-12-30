use devo_protocol::native::item::{Item, UserInput, UserMessageEntry};

use super::*;
use pretty_assertions::assert_eq;
use serde_json::json;
use tempfile::TempDir;

fn database() -> (Database, TempDir, SessionId) {
    let dir = TempDir::new().unwrap();
    let db = Database::open(dir.path().join("queue.db")).unwrap();
    let session_id = SessionId::new();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO sessions (id, cwd, created_at, updated_at) VALUES (?1, '.', 0, 0)",
            params![session_id.as_str()],
        )
        .unwrap();
    (db, dir, session_id)
}

fn item(text: &str) -> PendingInputItem {
    PendingInputItem::new(
        PendingInputKind::UserText { text: text.into() },
        Some(json!({"clientUserMessageId": text, "other": {"nested": [1, 2]}})),
        Utc.timestamp_opt(1_700_000_000, 0).single().unwrap(),
    )
}

fn snapshot(db: &Database, session: &SessionId, queue: QueueType) -> serde_json::Value {
    serde_json::to_value(db.list_pending(session, queue).unwrap()).unwrap()
}

fn archived(db: &Database, session: &SessionId) -> serde_json::Value {
    let conn = db.conn.lock().unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT kind, content, pending_input_id, metadata, created_at
             FROM queue_claim_archive WHERE session_id = ?1 ORDER BY pending_row_id",
        )
        .unwrap();
    let items = stmt
        .query_map([session.as_str()], |row| {
            Ok(pending_input_from_row(
                &row.get::<_, String>(0)?,
                &row.get::<_, String>(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    json!(items)
}

#[test]
fn reused_message_identity_cannot_admit_a_different_event() {
    let (db, _dir, session) = database();
    let original = item("first");
    let mut impostor = item("second");
    impostor.id = original.id;
    assert!(db.admit_inbox(&session, &original).unwrap());
    assert!(db.admit_inbox(&session, &impostor).is_err());
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!([original]));
    assert_eq!(
        db.inbox_receipt(&session, &impostor.admission_key())
            .unwrap(),
        None
    );
}

#[test]
fn recovery_archives_ambiguous_claims_without_inferring_consumption() {
    let (db, dir, session) = database();
    let queued = item("queued");
    let admitted = item("same visible text");
    let mut plain_steer = item("same visible text");
    plain_steer.metadata = Some(json!({"clientUserMessageId":"different"}));
    db.push_pending(&session, QueueType::Turn, &queued).unwrap();
    db.push_pending(&session, QueueType::Turn, &admitted)
        .unwrap();
    db.push_pending(&session, QueueType::Steer, &plain_steer)
        .unwrap();
    let turn = TurnId::new();
    db.claim_queue_steer(&session, &admitted, &turn).unwrap();
    drop(db);
    let db = Database::open(dir.path().join("queue.db")).unwrap();
    db.recover_interrupted_queue_steers(&session).unwrap();
    db.recover_interrupted_queue_steers(&session).unwrap();
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!([queued]));
    assert_eq!(archived(&db, &session), json!([admitted]));
    assert_eq!(
        snapshot(&db, &session, QueueType::Steer),
        json!([plain_steer])
    );
    assert_eq!(db.delivery_turn(&session, &admitted.id).unwrap(), None);
    assert!(
        !db.claim_queue_steer(&session, &admitted, &TurnId::new())
            .unwrap()
    );
}

#[test]
fn recovery_keeps_waiting_stop_and_limit_items_in_order() {
    let (db, _dir, session) = database();
    let mut stopped = item("stopped before dispatch");
    let mut limited = item("waiting for turn budget");
    let mut uncertain = item("old claim without known provenance");
    stopped.metadata.as_mut().unwrap()["ownerInterrupted"] = json!(true);
    limited.metadata.as_mut().unwrap()["maxTurnsReached"] = json!(true);
    for input in [&mut stopped, &mut limited, &mut uncertain] {
        input.metadata.as_mut().unwrap()["queueSteerRecoveryRequired"] = json!(true);
        db.push_pending(&session, QueueType::Turn, input).unwrap();
    }
    db.recover_interrupted_queue_steers(&session).unwrap();
    stopped.metadata = item("stopped before dispatch").metadata;
    limited
        .metadata
        .as_mut()
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("queueSteerRecoveryRequired");
    assert_eq!(
        snapshot(&db, &session, QueueType::Turn),
        json!([stopped, limited])
    );
    assert_eq!(archived(&db, &session), json!([uncertain]));
    db.delete_session(&session).unwrap();
    assert_eq!(archived(&db, &session), json!([]));
}

#[test]
fn migration_of_unclaimed_legacy_steers_is_atomic_and_preserves_identity() {
    let (db, _dir, session) = database();
    let waiting = item("waiting");
    let steer = item("legacy");
    db.push_pending(&session, QueueType::Turn, &waiting)
        .unwrap();
    db.push_pending(&session, QueueType::Steer, &steer).unwrap();
    let history = devo_core::CanonicalHistory::default();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_legacy_move BEFORE UPDATE OF queue_type ON pending_messages
             WHEN OLD.queue_type='steer' BEGIN SELECT RAISE(ABORT, 'test'); END;",
        )
        .unwrap();
    assert!(db.reconcile_inbox(&session, Some(&history), &[]).is_err());
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!([waiting]));
    assert_eq!(snapshot(&db, &session, QueueType::Steer), json!([steer]));
    db.conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_legacy_move;")
        .unwrap();
    for _ in 0..2 {
        db.reconcile_inbox(&session, Some(&history), &[]).unwrap();
        assert_eq!(
            snapshot(&db, &session, QueueType::Turn),
            json!([waiting, steer])
        );
        assert_eq!(snapshot(&db, &session, QueueType::Steer), json!([]));
        assert_eq!(
            db.inbox_receipt(&session, &steer.admission_key()).unwrap(),
            Some((steer.id, None))
        );
    }
}

#[test]
fn recovery_failure_rolls_back_preceding_recovered_item() {
    let (db, _dir, session) = database();
    let first = item("first");
    let second = item("second");
    for input in [&first, &second] {
        db.push_pending(&session, QueueType::Turn, input).unwrap();
        db.claim_queue_steer(&session, input, &TurnId::new())
            .unwrap();
    }
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_recovery BEFORE INSERT ON queue_claim_archive
             WHEN NEW.content = 'second' BEGIN SELECT RAISE(ABORT, 'recovery failure'); END;",
        )
        .unwrap();
    assert!(db.recover_interrupted_queue_steers(&session).is_err());
    assert_eq!(archived(&db, &session), json!([]));
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!([]));
    assert_eq!(
        snapshot(&db, &session, QueueType::Steer),
        json!([first, second])
    );
}

#[test]
fn stale_steer_restore_matches_the_materialized_client_message_id() {
    let now = Utc::now();
    let (db, _dir, session) = database();
    let turn = TurnId::new();
    let original = ItemId::new();
    let client_user_message_id = "turn/steer:retry-1";
    let mut envelope = devo_protocol::native::item::ItemEnvelope {
        id: original,
        session_id: session,
        turn_id: turn,
        seq: 1,
        revision: 1,
        created_at: now,
        updated_at: now,
        state: devo_protocol::native::item::ItemState::Completed,
        item: Item::UserMessage {
            origin: None,
            client_user_message_id: Some(client_user_message_id.to_string()),
            content: vec![UserInput::Text {
                text: "original steer".to_string(),
            }],
            entry: UserMessageEntry::Steer,
        },
        parent_id: None,
    };
    let mut history = CanonicalHistory::default();
    let line = |item| devo_core::RolloutLine::Item {
        v: devo_core::ROLLOUT_FORMAT_VERSION,
        timestamp: now,
        item,
        delivery: None,
    };
    devo_core::apply_rollout_line(&mut history, line(envelope.clone()));

    let retry = PendingInputItem::new(
        PendingInputKind::UserText {
            text: "retry with different text".to_string(),
        },
        Some(serde_json::json!({
            "clientUserMessageId": client_user_message_id
        })),
        now,
    );
    let different_id = PendingInputItem::new(
        PendingInputKind::UserText {
            text: "original steer".to_string(),
        },
        Some(serde_json::json!({
            "clientUserMessageId": "turn/steer:retry-2"
        })),
        now,
    );

    let mut scheduled = retry.clone();
    scheduled.id = ItemId::new();
    scheduled.metadata.as_mut().unwrap()["host_message_origin"] = serde_json::json!({
        "sender":"session", "eventId":client_user_message_id,
        "source":"schedule", "delivery":"steer"
    });

    for input in [&retry, &different_id, &scheduled] {
        db.push_pending(&session, QueueType::Turn, input).unwrap();
    }
    // A legacy steer may have been put back in the ordinary queue even
    // though it was already in history. Preserve the historical ID.
    db.reconcile_inbox(&session, Some(&history), &[]).unwrap();
    assert_eq!(
        db.inbox_receipt(&session, &retry.admission_key()).unwrap(),
        Some((original, Some(turn)))
    );
    assert!(!db.admit_inbox(&session, &retry).unwrap());
    let waiting = db.list_pending(&session, QueueType::Turn).unwrap();
    assert_eq!(
        waiting.iter().map(|i| i.id).collect::<Vec<_>>(),
        vec![different_id.id, scheduled.id]
    );
    let mut host_history = history;
    envelope.id = ItemId::new();
    let host_id = envelope.id;
    let Item::UserMessage { origin, .. } = &mut envelope.item else {
        panic!("steering fixture")
    };
    *origin = scheduled.host_message_origin();
    devo_core::apply_rollout_line(&mut host_history, line(envelope));
    db.reconcile_inbox(&session, Some(&host_history), &[])
        .unwrap();
    assert_eq!(
        db.inbox_receipt(&session, &scheduled.admission_key())
            .unwrap(),
        Some((host_id, Some(turn)))
    );
    assert_eq!(db.list_pending(&session, QueueType::Turn).unwrap().len(), 1);
}

impl Database {
    /// Seed the obsolete partition for pre-upgrade regression fixtures only.
    pub(crate) fn claim_queue_steer(
        &self,
        session: &SessionId,
        item: &PendingInputItem,
        turn: &TurnId,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let moved = tx.execute(
            "UPDATE pending_messages SET queue_type='steer'
             WHERE session_id=?1 AND pending_input_id=?2 AND queue_type='turn'",
            params![session.as_str(), item.id.as_str()],
        )?;
        if moved == 0 {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO queue_steer_receipts(session_id,pending_input_id,turn_id) VALUES (?1,?2,?3)",
            params![session.as_str(), item.id.as_str(), turn.as_str()],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub(crate) fn recover_interrupted_queue_steers(&self, session: &SessionId) -> Result<()> {
        self.reconcile_inbox(session, /*history*/ None, &[])
    }
}

#[test]
fn migration_preserves_opaque_ids_removed_receipts_and_old_recovery_directives() -> Result<()> {
    let (db, dir, session) = database();
    let old_id = ItemId::from("queue_legacy-opaque");
    let mut old = item("legacy");
    old.id = old_id;
    let removed = item("removed");
    let directive = ItemId::new();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute_batch(
            "DROP INDEX inbox_receipts_by_item;
             ALTER TABLE inbox_receipts DROP COLUMN delivered_turn_id;
             ALTER TABLE inbox_receipts DROP COLUMN execution_payload;
             ALTER TABLE queue_claim_archive DROP COLUMN turn_id;
             UPDATE schema_meta SET value='3' WHERE key='schema_version';",
        )?;
        for entry in [&old, &removed] {
            conn.execute(
                "INSERT INTO inbox_receipts VALUES (?1,?2,?3)",
                params![session.as_str(), entry.admission_key(), entry.id.as_str()],
            )?;
        }
        conn.execute(
            "INSERT INTO inbox_recoveries (session_id,request_key,request_hash,outcome,input_item_id)
             VALUES (?1,'legacy',x'0102','{}',?2)",
            params![session.as_str(),directive.as_str()],
        )?;
    }
    db.push_pending(&session, QueueType::Turn, &old)?;
    db.conn.lock().unwrap().execute(
        "INSERT INTO pending_messages(session_id,queue_type,kind,content,created_at,position)
         VALUES (?1,'turn','user_text','input without an id',0,2)",
        [session.as_str()],
    )?;
    drop(db);
    let path = dir.path().join("queue.db");
    let db = Database::open(path.clone())?;
    db.reconcile_inbox(&session, /*history*/ None, &[])?;
    let before = db.list_pending(&session, QueueType::Turn)?;
    assert_eq!(before[0].id, old_id);
    assert_eq!(
        db.inbox_receipt(&session, &before[1].admission_key())?,
        Some((before[1].id, None))
    );
    drop(db);
    let db = Database::open(path)?;
    db.reconcile_inbox(&session, /*history*/ None, &[])?;
    assert_eq!(snapshot(&db, &session, QueueType::Turn), json!(before));
    assert!(!db.admit_inbox(&session, &item("removed"))?);
    assert!(db.confirmed_recovery_input(session, "legacy", directive)?);
    let turn = TurnId::new();
    db.complete_inbox_delivery(&session, &old, &turn)?;
    assert_eq!(
        db.inbox_receipt(&session, &old.admission_key())?,
        Some((old_id, Some(turn)))
    );
    Ok(())
}

mod legacy;
