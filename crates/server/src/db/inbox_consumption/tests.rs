use super::*;
use pretty_assertions::assert_eq;

fn setup() -> (tempfile::TempDir, Database, SessionId) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("consume.db")).unwrap();
    let session = SessionId::new();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO sessions(id,cwd,created_at,updated_at) VALUES (?1,'.',0,0)",
            params![session.as_str()],
        )
        .unwrap();
    (dir, db, session)
}
fn item() -> PendingInputItem {
    PendingInputItem::new(
        PendingInputKind::UserText {
            text: "done".into(),
        },
        None,
        chrono::Utc::now(),
    )
}

#[test]
fn consume_before_admission_is_durable_idempotent_and_session_scoped() {
    let (dir, db, session) = setup();
    let completion = item();
    let key = completion.admission_key();
    assert_eq!(
        db.consume_inbox_completion(&session, &key, /*live_waiter*/ None)
            .unwrap(),
        InboxConsumption::Consumed
    );
    assert_eq!(
        db.consume_inbox_completion(&session, &key, /*live_waiter*/ None)
            .unwrap(),
        InboxConsumption::AlreadyConsumed
    );
    assert_eq!(db.inbox_receipt(&session, &key).unwrap(), None);
    assert!(!db.admit_inbox(&session, &completion).unwrap());
    drop(db);
    let db = Database::open(dir.path().join("consume.db")).unwrap();
    assert!(!db.admit_inbox(&session, &completion).unwrap());
    assert_eq!(
        db.consume_inbox_completion(&session, &key, /*live_waiter*/ None)
            .unwrap(),
        InboxConsumption::AlreadyConsumed
    );
    let other = SessionId::new();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO sessions(id,cwd,created_at,updated_at) VALUES (?1,'.',0,0)",
            params![other.as_str()],
        )
        .unwrap();
    assert!(db.admit_inbox(&other, &completion).unwrap());
}

#[test]
fn retract_pending_preserves_fifo_and_delivered_items_are_not_retracted() {
    let (_dir, db, session) = setup();
    let first = item();
    let middle = item();
    let last = item();
    for input in [&first, &middle, &last] {
        assert!(db.admit_inbox(&session, input).unwrap());
    }
    assert_eq!(
        db.consume_inbox_completion(&session, &middle.admission_key(), Some(middle.id))
            .unwrap(),
        InboxConsumption::Consumed
    );
    assert_eq!(
        db.list_pending(&session, QueueType::Turn)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        vec![first.id, last.id]
    );
    assert!(!db.admit_inbox(&session, &middle).unwrap());
    db.complete_inbox_delivery(&session, &first, &TurnId::new())
        .unwrap();
    assert_eq!(
        db.consume_inbox_completion(&session, &first.admission_key(), /*live_waiter*/ None)
            .unwrap(),
        InboxConsumption::AlreadyDelivered
    );
    db.reconcile_inbox(&session, /*history*/ None, &[]).unwrap();
    assert_eq!(
        db.consume_inbox_completion(&session, &first.admission_key(), /*live_waiter*/ None)
            .unwrap(),
        InboxConsumption::AlreadyDelivered
    );
    assert_eq!(
        db.list_pending(&session, QueueType::Turn)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        vec![last.id]
    );
}

#[test]
fn database_failure_rolls_back_tombstone_and_withdrawal() {
    let (_dir, db, session) = setup();
    let completion = item();
    assert!(db.admit_inbox(&session, &completion).unwrap());
    let before = serde_json::to_value(db.list_pending(&session, QueueType::Turn).unwrap()).unwrap();
    db.conn.lock().unwrap().execute_batch("CREATE TRIGGER reject_completion_delete BEFORE DELETE ON pending_messages BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
    assert!(
        db.consume_inbox_completion(&session, &completion.admission_key(), Some(completion.id))
            .is_err()
    );
    assert_eq!(
        serde_json::to_value(db.list_pending(&session, QueueType::Turn).unwrap()).unwrap(),
        before
    );
    db.conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_completion_delete;")
        .unwrap();
    assert_eq!(
        db.consume_inbox_completion(&session, &completion.admission_key(), Some(completion.id))
            .unwrap(),
        InboxConsumption::Consumed
    );
}

#[test]
fn hidden_input_cannot_be_consumed_between_history_commit_and_sqlite_cleanup() -> Result<()> {
    let (dir, db, session) = setup();
    let completion = item();
    let key = completion.admission_key();
    let turn = TurnId::new();
    assert!(db.admit_inbox(&session, &completion)?);
    let observer = Database::open(dir.path().join("consume.db"))?;
    assert_eq!(
        observer.consume_inbox_completion(&session, &key, /*live_waiter*/ None)?,
        InboxConsumption::AlreadyDelivered
    );
    assert_eq!(
        observer.inbox_receipt(&session, &key)?,
        Some((completion.id, None))
    );
    assert_eq!(observer.count_pending(&session, QueueType::Turn)?, 1);
    assert_eq!(
        observer.consume_inbox_completion(&session, &key, Some(ItemId::new()))?,
        InboxConsumption::AlreadyDelivered
    );
    let start = std::sync::Barrier::new(2);
    std::thread::scope(|race| -> Result<()> {
        let delivery = race.spawn(|| {
            start.wait();
            db.complete_inbox_delivery(&session, &completion, &turn)
        });
        start.wait();
        assert_eq!(
            observer.consume_inbox_completion(&session, &key, /*live_waiter*/ None)?,
            InboxConsumption::AlreadyDelivered
        );
        delivery.join().unwrap()
    })?;
    assert_eq!(
        observer.inbox_receipt(&session, &key)?,
        Some((completion.id, Some(turn)))
    );
    Ok(())
}
