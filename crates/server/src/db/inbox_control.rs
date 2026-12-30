//! Durable dispatch permission and recovery decisions. A committed human
//! admission supersedes the selected turn even if the process exits before
//! another rollout line can be written.
use super::*;
use devo_protocol::native::rpc_turn::SessionRecoverResult;
use rusqlite::OptionalExtension;

#[derive(Clone, Copy)]
pub(crate) enum AdmissionEffect {
    Preserve,
    Human { supersedes: Option<TurnId> },
}

pub(crate) struct PreviousDispatch {
    pub(crate) paused: bool,
    pub(crate) recovery: Option<TurnId>,
}

impl Database {
    /// Undo an unacknowledged direct admission whose initial header failed,
    /// under the same session gate, before starting any materialization.
    /// Failure leaves the original admission intact, including the wake-up.
    pub(crate) fn reject_failed_start(
        &self,
        session: &SessionId,
        item: &PendingInputItem,
        previous: PreviousDispatch,
    ) -> Result<()> {
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let removed = tx.execute(
            "DELETE FROM inbox_receipts
             WHERE session_id=?1 AND event_key=?2 AND pending_input_id=?3 AND delivered_turn_id IS NULL",
            params![session.as_str(), item.admission_key(), item.id.as_str()],
        )?;
        anyhow::ensure!(removed == 1, "admission cannot be revoked");
        let removed = tx.execute(
            "DELETE FROM pending_messages WHERE session_id=?1 AND pending_input_id=?2 AND queue_type='turn'",
            params![session.as_str(), item.id.as_str()],
        )?;
        anyhow::ensure!(removed == 1, "missing or ambiguous direct input");
        if let Some(prior) = previous.recovery {
            tx.execute(
                "DELETE FROM superseded_recoveries WHERE session_id=?1 AND turn_id=?2",
                params![session.as_str(), prior.as_str()],
            )?;
        }
        if previous.paused {
            tx.execute(
                "INSERT INTO inbox_pause(session_id, turn_id) VALUES (?1, ?2)",
                params![
                    session.as_str(),
                    previous.recovery.as_ref().map(TurnId::as_str)
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn pause_inbox(&self, session: SessionId, active: Option<TurnId>) -> Result<()> {
        self.conn.lock().expect("database mutex poisoned").execute(
            "INSERT INTO inbox_pause (session_id, turn_id) VALUES (?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET turn_id=COALESCE(excluded.turn_id, inbox_pause.turn_id)",
            params![session.as_str(), active.as_ref().map(TurnId::as_str)],
        )?;
        Ok(())
    }

    pub(crate) fn stopped_turn(&self, session: SessionId, turn: TurnId) -> Result<bool> {
        Ok(self
            .conn
            .lock()
            .expect("database mutex poisoned")
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM inbox_pause WHERE session_id=?1 AND turn_id=?2)",
                params![session.as_str(), turn.as_str()],
                |row| row.get(0),
            )?)
    }

    pub(crate) fn inbox_paused(&self, session: SessionId) -> Result<bool> {
        Ok(self
            .conn
            .lock()
            .expect("database mutex poisoned")
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM inbox_pause WHERE session_id=?1)",
                [session.as_str()],
                |row| row.get(0),
            )?)
    }

    pub(crate) fn recovery_superseded(&self, session: SessionId, turn: TurnId) -> Result<bool> {
        Ok(self.conn.lock().expect("database mutex poisoned").query_row(
            "SELECT EXISTS(SELECT 1 FROM superseded_recoveries WHERE session_id=?1 AND turn_id=?2)",
            params![session.as_str(), turn.as_str()], |row| row.get(0),
        )?)
    }

    pub(super) fn authorize_fifo(
        tx: &rusqlite::Transaction<'_>,
        session: SessionId,
        supersedes: Option<TurnId>,
    ) -> Result<()> {
        if let Some(turn) = supersedes {
            tx.execute(
                "INSERT OR IGNORE INTO superseded_recoveries VALUES (?1, ?2)",
                params![session.as_str(), turn.as_str()],
            )?;
        }
        tx.execute(
            "DELETE FROM inbox_pause WHERE session_id=?1",
            [session.as_str()],
        )?;
        Ok(())
    }

    pub(crate) fn recover_receipt(
        &self,
        session: SessionId,
        key: &str,
        hash: &[u8],
    ) -> Result<Option<SessionRecoverResult>> {
        let stored = self.conn.lock().expect("database mutex poisoned").query_row(
            "SELECT request_hash, outcome FROM inbox_recoveries WHERE session_id=?1 AND request_key=?2",
            params![session.as_str(), key], |row| Ok((row.get::<_,Vec<u8>>(0)?, row.get::<_,String>(1)?)),
        ).optional()?;
        let Some((original, body)) = stored else {
            return Ok(None);
        };
        anyhow::ensure!(original == hash, "conflicting recovery request");
        Ok(Some(serde_json::from_str(&body)?))
    }

    pub(crate) fn confirmed_recovery_input(
        &self,
        session: SessionId,
        key: &str,
        item: devo_protocol::native::ids::ItemId,
    ) -> Result<bool> {
        Ok(self.conn.lock().expect("database mutex poisoned").query_row(
            "SELECT EXISTS(SELECT 1 FROM inbox_recoveries WHERE session_id=?1 AND request_key=?2 AND input_item_id=?3)",
            params![session.as_str(), key, item.as_str()], |row| row.get(0),
        )?)
    }

    pub(crate) fn record_recover(
        &self,
        session: SessionId,
        key: &str,
        hash: &[u8],
        result: &SessionRecoverResult,
        supersedes: Option<TurnId>,
    ) -> Result<()> {
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO inbox_recoveries (session_id,request_key,request_hash,outcome) VALUES (?1,?2,?3,?4)",
            params![session.as_str(), key, hash, serde_json::to_string(result)?],
        )?;
        if !matches!(result, SessionRecoverResult::Nothing) {
            Self::authorize_fifo(&tx, session, supersedes)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn release_inbox(
        &self,
        session: SessionId,
        supersedes: Option<TurnId>,
    ) -> Result<()> {
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        Self::authorize_fifo(&tx, session, supersedes)?;
        tx.commit()?;
        Ok(())
    }
}
