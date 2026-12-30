//! Inbox admission receipts survive consumption, so retries cannot re-admit an event.
use super::*;

impl Database {
    pub fn inbox_receipt(
        &self,
        session_id: &SessionId,
        key: &str,
    ) -> Result<Option<(ItemId, Option<TurnId>)>> {
        use rusqlite::OptionalExtension;
        let conn = self.conn.lock().expect("database mutex poisoned");
        Ok(conn
            .query_row(
                "SELECT pending_input_id, delivered_turn_id FROM inbox_receipts
             WHERE session_id=?1 AND event_key=?2",
                params![session_id.as_str(), key],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?
            .map(|(item, turn)| (ItemId::from_string(item), turn.map(TurnId::from_string))))
    }

    pub fn admit_inbox(&self, session_id: &SessionId, item: &PendingInputItem) -> Result<bool> {
        self.admit_with_effect(session_id, item, AdmissionEffect::Preserve)
    }

    pub(crate) fn admit_with_effect(
        &self,
        session_id: &SessionId,
        item: &PendingInputItem,
        effect: AdmissionEffect,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let event_key = item.admission_key();
        let inserted = tx.execute(
            "INSERT INTO inbox_receipts(session_id,event_key,pending_input_id)
             SELECT ?1, ?2, ?3 WHERE NOT EXISTS (
                 SELECT 1 FROM inbox_consumptions WHERE session_id=?1 AND event_key=?2)
             ON CONFLICT(session_id,event_key) DO NOTHING",
            params![session_id.as_str(), event_key, item.id.as_str()],
        )?;
        if inserted == 0 {
            return Ok(false);
        }
        let (kind, content) = pending_kind_parts(&item.kind);
        tx.execute("INSERT INTO pending_messages
            (session_id,queue_type,kind,content,pending_input_id,metadata,created_at,position)
            SELECT ?1,'turn',?2,?3,?4,?5,?6,
            (SELECT COALESCE(MAX(position),0)+1 FROM pending_messages WHERE session_id=?1 AND queue_type IN ('turn','steer'))",
            params![session_id.as_str(),kind,content,item.id.as_str(),
                item.metadata.as_ref().map(serde_json::Value::to_string),item.created_at.timestamp()])?;
        if let AdmissionEffect::Human { supersedes } = effect {
            Self::authorize_fifo(&tx, *session_id, supersedes)?;
        }
        tx.commit()?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use devo_protocol::PendingInputKind;
    use pretty_assertions::assert_eq;

    #[test]
    fn fresh_admission_is_one_durable_decision_even_if_acknowledgement_is_lost() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("admission.db");
        let db = Database::open(path.clone())?;
        let session = SessionId::new();
        let stopped = TurnId::new();
        db.conn.lock().unwrap().execute(
            "INSERT INTO sessions (id,cwd,created_at,updated_at) VALUES (?1,'.',0,0)",
            [session.as_str()],
        )?;
        db.pause_inbox(session, Some(stopped))?;
        let item = PendingInputItem::new(
            PendingInputKind::UserText {
                text: "fresh".into(),
            },
            Some(serde_json::json!({"clientUserMessageId":"stable"})),
            chrono::Utc::now(),
        );
        let effect = AdmissionEffect::Human {
            supersedes: Some(stopped),
        };
        db.conn.lock().unwrap().execute_batch(
            "CREATE TRIGGER fail_release BEFORE DELETE ON inbox_pause BEGIN SELECT RAISE(ABORT, 'test'); END;"
        )?;
        assert!(db.admit_with_effect(&session, &item, effect).is_err());
        assert!(db.stopped_turn(session, stopped)?);
        assert!(!db.recovery_superseded(session, stopped)?);
        assert_eq!(db.inbox_receipt(&session, &item.admission_key())?, None);
        assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER fail_release;")?;
        assert!(db.admit_with_effect(&session, &item, effect)?);
        drop(db);
        let db = Database::open(path)?;
        assert!(!db.inbox_paused(session)?);
        assert!(db.recovery_superseded(session, stopped)?);
        let next_stop = TurnId::new();
        db.pause_inbox(session, Some(next_stop))?;
        assert!(!db.admit_with_effect(
            &session,
            &item,
            AdmissionEffect::Human {
                supersedes: Some(next_stop)
            }
        )?);
        assert!(db.stopped_turn(session, next_stop)?);
        assert!(!db.recovery_superseded(session, next_stop)?);
        let pending = db.list_pending(&session, QueueType::Turn)?;
        assert_eq!(
            pending.iter().map(|entry| entry.id).collect::<Vec<_>>(),
            vec![item.id]
        );
        Ok(())
    }

    #[test]
    fn admission_after_archiving_ambiguous_claim_preserves_fifo() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path().join("order.db")).unwrap();
        let session = SessionId::new();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions (id,cwd,created_at,updated_at) VALUES (?1,'.',0,0)",
                params![session.as_str()],
            )
            .unwrap();
        let item = |text: &str| {
            PendingInputItem::new(
                PendingInputKind::UserText { text: text.into() },
                None,
                chrono::Utc::now(),
            )
        };
        let first = item("first");
        let middle = item("middle");
        db.admit_inbox(&session, &first).unwrap();
        db.admit_inbox(&session, &middle).unwrap();
        db.remove_pending_by_id(&session, QueueType::Turn, &first.id)
            .unwrap();
        db.claim_queue_steer(&session, &middle, &TurnId::new())
            .unwrap();
        let last = item("last");
        let newest = item("newest");
        db.admit_inbox(&session, &last).unwrap();
        db.recover_interrupted_queue_steers(&session).unwrap();
        assert!(!db.admit_inbox(&session, &middle).unwrap());
        assert!(db.admit_inbox(&session, &newest).unwrap());
        assert_eq!(
            db.list_pending(&session, QueueType::Turn)
                .unwrap()
                .iter()
                .map(|item| item.id)
                .collect::<Vec<_>>(),
            vec![last.id, newest.id]
        );
    }

    #[test]
    fn inbox_receipts_survive_consumption_and_restart_without_reordering() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("inbox.db");
        let db = Database::open(path.clone()).unwrap();
        let session = SessionId::new();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions (id,cwd,created_at,updated_at) VALUES (?1,'.',0,0)",
                params![session.as_str()],
            )
            .unwrap();
        let now = chrono::Utc::now();
        let first = PendingInputItem::new(
            PendingInputKind::UserText {
                text: "first".into(),
            },
            Some(serde_json::json!({"clientUserMessageId":"first"})),
            now,
        );
        let mut second = PendingInputItem::new(
            PendingInputKind::UserText {
                text: "second".into(),
            },
            None,
            now - chrono::Duration::days(1),
        );
        second.set_delivery(devo_protocol::native::host_message::HostMessageDelivery::Steer);
        assert!(db.admit_inbox(&session, &first).unwrap());
        assert!(db.admit_inbox(&session, &second).unwrap());
        assert!(!db.admit_inbox(&session, &first).unwrap());
        assert_eq!(
            db.list_pending(&session, QueueType::Turn)
                .unwrap()
                .iter()
                .map(|i| i.id)
                .collect::<Vec<_>>(),
            vec![first.id, second.id]
        );
        db.remove_pending_by_id(&session, QueueType::Turn, &first.id)
            .unwrap();
        drop(db);
        let db = Database::open(path).unwrap();
        assert!(!db.admit_inbox(&session, &first).unwrap());
        assert_eq!(
            db.list_pending(&session, QueueType::Turn)
                .unwrap()
                .iter()
                .map(|i| i.id)
                .collect::<Vec<_>>(),
            vec![second.id]
        );
    }
}
