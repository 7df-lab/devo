use super::*;
use chrono::TimeZone;
use devo_core::InboxDelivery;
use devo_core::durable_execution::RecoveryInput;
use devo_protocol::native::host_message::HostMessageDelivery;
use pretty_assertions::assert_eq;
use serde_json::json;
use tempfile::TempDir;

mod model;

fn database() -> (TempDir, Database, SessionId) {
    let dir = TempDir::new().unwrap();
    let db = Database::open(dir.path().join("delivery.db")).unwrap();
    let session = SessionId::new();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO sessions(id,cwd,created_at,updated_at) VALUES (?1,'.',0,0)",
            [session.as_str()],
        )
        .unwrap();
    (dir, db, session)
}

fn input(event: &str) -> PendingInputItem {
    PendingInputItem::new(
        PendingInputKind::UserText { text: event.into() },
        Some(json!({"clientUserMessageId": event})),
        Utc.timestamp_opt(1_700_000_000, 0).unwrap(),
    )
}

fn evidence(item: &PendingInputItem, turn: TurnId) -> (TurnId, InboxDelivery) {
    (
        turn,
        InboxDelivery {
            admission_key: item.admission_key(),
            leaf_epoch: 1,
            input: RecoveryInput {
                item_id: item.id,
                receipt_key: None,
                content: vec![],
                prompt_text: "resolved text".into(),
                prompt_images: vec![],
                prompt_messages: vec![],
            },
        },
    )
}

#[test]
fn partial_batch_crash_and_cleanup_failure_preserve_exact_remaining_fifo() -> Result<()> {
    let (dir, db, session) = database();
    let turn = TurnId::new();
    let a = input("a");
    let mut b = input("b");
    b.set_delivery(HostMessageDelivery::Steer);
    let c = input("c");
    let d = input("d");
    for entry in [&a, &b, &c] {
        assert!(db.admit_inbox(&session, entry)?);
    }
    let committed = [evidence(&a, turn), evidence(&b, turn)];
    db.complete_inbox_delivery(&session, &a, &turn)?;
    db.complete_inbox_delivery(&session, &a, &turn)?;
    assert!(
        db.complete_inbox_delivery(&session, &a, &TurnId::new())
            .is_err()
    );
    assert!(!db.update_pending_content(&session, QueueType::Turn, &a)?);
    assert!(!db.remove_pending_by_id(&session, QueueType::Turn, &a.id)?);

    for statement in [
        "UPDATE OF delivered_turn_id ON inbox_receipts",
        "DELETE ON pending_messages",
    ] {
        db.conn.lock().unwrap().execute_batch(&format!(
            "CREATE TRIGGER fail_cleanup BEFORE {statement} BEGIN SELECT RAISE(ABORT,'test failure'); END;"
        ))?;
        assert!(db.complete_inbox_delivery(&session, &b, &turn).is_err());
        assert!(
            db.reconcile_inbox(&session, /*history*/ None, &committed)
                .is_err()
        );
        assert_eq!(db.delivery_turn(&session, &b.id)?, None);
        assert_eq!(
            json!(db.list_pending(&session, QueueType::Turn)?),
            json!([b, c])
        );
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER fail_cleanup;")?;
    }
    assert!(db.admit_inbox(&session, &d)?);
    drop(db);
    let db = Database::open(dir.path().join("delivery.db"))?;
    db.reconcile_inbox(&session, /*history*/ None, &committed)?;
    db.reconcile_inbox(&session, /*history*/ None, &committed)?;
    // Hiding committed entries by rollback or compaction cannot undo delivery.
    db.reconcile_inbox(&session, /*history*/ None, &[])?;
    assert_eq!(
        json!(db.list_pending(&session, QueueType::Turn)?),
        json!([c, d])
    );
    for entry in [&a, &b] {
        assert_eq!(
            db.inbox_receipt(&session, &entry.admission_key())?,
            Some((entry.id, Some(turn)))
        );
        let retry = input(entry.client_user_message_id().unwrap());
        assert!(!db.admit_inbox(&session, &retry)?);
        assert!(!db.update_pending_content(&session, QueueType::Turn, entry)?);
    }
    Ok(())
}

#[test]
fn malformed_or_conflicting_evidence_keeps_the_waiting_snapshot_intact() -> Result<()> {
    let (_dir, db, session) = database();
    let a = input("a");
    let b = input("b");
    for entry in [&a, &b] {
        assert!(db.admit_inbox(&session, entry)?);
    }
    let turn = TurnId::new();
    let first = evidence(&a, turn);
    let mut conflicting = evidence(&b, turn);
    conflicting.1.input.item_id = ItemId::new();
    assert!(
        db.reconcile_inbox(
            &session,
            /*history*/ None,
            &[first.clone(), conflicting]
        )
        .is_err()
    );
    assert!(
        db.reconcile_inbox(&session, /*history*/ None, &[first.clone(), first])
            .is_err()
    );
    let mut impostor = b.clone();
    impostor.metadata = a.metadata.clone();
    assert!(!db.update_pending_content(&session, QueueType::Turn, &impostor)?);
    assert_eq!(
        json!(db.list_pending(&session, QueueType::Turn)?),
        json!([a, b])
    );
    db.conn.lock().unwrap().execute(
        "UPDATE pending_messages SET metadata='{' WHERE pending_input_id=?1",
        [b.id.as_str()],
    )?;
    assert!(
        db.reconcile_inbox(&session, /*history*/ None, &[evidence(&a, turn)])
            .is_err()
    );
    assert_eq!(db.delivery_turn(&session, &a.id)?, None);
    assert_eq!(db.count_pending(&session, QueueType::Turn)?, 2);
    Ok(())
}

#[test]
fn competing_admissions_and_exceptional_execution_have_exactly_one_winner() -> Result<()> {
    use std::sync::Barrier;
    let (dir, db, session) = database();
    let other = Database::open(dir.path().join("delivery.db"))?;
    let barrier = Barrier::new(2);
    let commands = [input("compact"), input("compact")];
    let admitted = std::thread::scope(|scope| {
        let workers =
            [(&db, &commands[0]), (&other, &commands[1])].map(|(connection, candidate)| {
                let start = &barrier;
                scope.spawn(move || {
                    start.wait();
                    connection.admit_inbox(&session, candidate).unwrap()
                })
            });
        workers.map(|worker| worker.join().unwrap())
    });
    assert_ne!(admitted[0], admitted[1]);
    let command = &commands[usize::from(admitted[1])];
    assert_eq!(
        json!(db.list_pending(&session, QueueType::Turn)?),
        json!([command])
    );
    db.conn.lock().unwrap().execute_batch(
        "CREATE TRIGGER fail_execution BEFORE DELETE ON pending_messages BEGIN SELECT RAISE(ABORT,'test'); END;"
    )?;
    assert!(
        db.begin_inbox_execution(&session, command, &TurnId::new())
            .is_err()
    );
    assert_eq!(db.delivery_turn(&session, &command.id)?, None);
    assert_eq!(
        json!(db.list_pending(&session, QueueType::Turn)?),
        json!([command])
    );
    db.conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_execution;")?;
    let outcomes = std::thread::scope(|scope| {
        let workers = [&db, &other].map(|connection| {
            let start = &barrier;
            scope.spawn(move || {
                let turn = TurnId::new();
                start.wait();
                connection
                    .begin_inbox_execution(&session, command, &turn)
                    .unwrap()
                    .then_some(turn)
            })
        });
        workers.map(|worker| worker.join().unwrap())
    });
    assert_ne!(outcomes[0].is_some(), outcomes[1].is_some());
    drop(db);
    drop(other);
    let db = Database::open(dir.path().join("delivery.db"))?;
    assert_eq!(
        db.delivery_turn(&session, &command.id)?,
        outcomes[0].or(outcomes[1])
    );
    assert!(!db.begin_inbox_execution(&session, command, &TurnId::new())?);
    assert_eq!(db.count_pending(&session, QueueType::Turn)?, 0);
    let payload: String = db.conn.lock().unwrap().query_row(
        "SELECT execution_payload FROM inbox_receipts WHERE session_id=?1 AND pending_input_id=?2",
        params![session.as_str(), command.id.as_str()],
        |row| row.get(0),
    )?;
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&payload)?,
        json!(command)
    );
    Ok(())
}

#[test]
fn failed_header_compensation_is_atomic_and_never_revokes_a_delivery() -> Result<()> {
    let (_dir, db, session) = database();
    let item = input("candidate");
    let stopped = TurnId::new();
    let before = || PreviousDispatch {
        paused: true,
        recovery: Some(stopped),
    };
    db.pause_inbox(session, Some(stopped))?;
    let effect = AdmissionEffect::Human {
        supersedes: Some(stopped),
    };
    assert!(db.admit_with_effect(&session, &item, effect)?);
    db.conn.lock().unwrap().execute_batch(
        "CREATE TRIGGER fail_restore BEFORE INSERT ON inbox_pause BEGIN SELECT RAISE(ABORT,'test'); END;"
    )?;
    assert!(db.reject_failed_start(&session, &item, before()).is_err());
    assert_eq!(
        db.inbox_receipt(&session, &item.admission_key())?,
        Some((item.id, None))
    );
    assert_eq!(
        json!(db.list_pending(&session, QueueType::Turn)?),
        json!([item])
    );
    assert!(db.recovery_superseded(session, stopped)?);
    assert!(!db.inbox_paused(session)?);
    db.conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_restore;")?;
    db.reject_failed_start(&session, &item, before())?;
    assert!(db.stopped_turn(session, stopped)?);
    assert!(!db.recovery_superseded(session, stopped)?);
    assert_eq!(db.inbox_receipt(&session, &item.admission_key())?, None);
    assert_eq!(db.count_pending(&session, QueueType::Turn)?, 0);
    assert!(db.admit_with_effect(&session, &item, effect)?);
    db.complete_inbox_delivery(&session, &item, &TurnId::new())?;
    assert!(db.reject_failed_start(&session, &item, before()).is_err());
    assert!(db.recovery_superseded(session, stopped)?);
    Ok(())
}
