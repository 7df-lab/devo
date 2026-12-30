//! Durable ownership transfer. Ordinary messages have already committed their
//! UserMessage to the session journal. Only exceptional work without a
//! UserMessage uses SQLite itself to durably authorize execution.
use super::*;
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior};

impl Database {
    /// Reads the irreversible owner, if any. Edits, cancellation and
    /// foreground consumption leave the admission identity intact.
    pub fn delivery_turn(&self, session: &SessionId, item: &ItemId) -> Result<Option<TurnId>> {
        let conn = self.conn.lock().expect("database mutex poisoned");
        Ok(conn
            .query_row(
                "SELECT delivered_turn_id FROM inbox_receipts
             WHERE session_id=?1 AND pending_input_id=?2 AND delivered_turn_id IS NOT NULL",
                params![session.as_str(), item.as_str()],
                |row| row.get(0),
            )
            .optional()?
            .map(TurnId::from_string))
    }

    /// Finalize a journaled input. Repeating this operation after a lost
    /// acknowledgement is safe only for the exact same event, item and Turn.
    pub(crate) fn complete_inbox_delivery(
        &self,
        session: &SessionId,
        item: &PendingInputItem,
        turn: &TurnId,
    ) -> Result<()> {
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        finish_journaled(&tx, session, &item.admission_key(), item.id, *turn)?;
        tx.commit().context("failed to finalize inbox delivery")
    }

    /// Compact, refine and goal continuation can perform work without
    /// materializing a UserMessage. Only a caller winning this transaction may
    /// execute them. A crash after commit keeps the exact instruction for
    /// inspection and prevents automatic replay of any uncertain side effects.
    pub(crate) fn begin_inbox_execution(
        &self,
        session: &SessionId,
        item: &PendingInputItem,
        turn: &TurnId,
    ) -> Result<bool> {
        let payload = serde_json::to_string(item)?;
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE inbox_receipts SET delivered_turn_id=?4, execution_payload=?5
             WHERE session_id=?1 AND event_key=?2 AND pending_input_id=?3
               AND delivered_turn_id IS NULL AND EXISTS (
                   SELECT 1 FROM pending_messages WHERE session_id=?1
                     AND queue_type='turn' AND pending_input_id=?3)",
            params![
                session.as_str(),
                item.admission_key(),
                item.id.as_str(),
                turn.as_str(),
                payload
            ],
        )?;
        if changed == 0 {
            return Ok(false);
        }
        let removed = delete_waiting(&tx, session, item.id)?;
        anyhow::ensure!(removed == 1, "missing execution input");
        tx.commit().context("failed to commit inbox execution")?;
        Ok(true)
    }
}

/// Journal evidence is authoritative even when cleanup has already committed.
/// A mismatched receipt, ambiguous waiting row or competing consumer is not
/// evidence of non-delivery. Leave SQLite intact and block activation.
pub(super) fn finish_journaled(
    tx: &Transaction<'_>,
    session: &SessionId,
    key: &str,
    item: ItemId,
    turn: TurnId,
) -> Result<()> {
    let recorded = tx.execute(
        "UPDATE inbox_receipts SET delivered_turn_id=?4
         WHERE session_id=?1 AND event_key=?2 AND pending_input_id=?3
           AND (delivered_turn_id IS NULL OR delivered_turn_id=?4)
           AND execution_payload IS NULL
           AND NOT EXISTS (SELECT 1 FROM inbox_consumptions WHERE session_id=?1 AND event_key=?2)",
        params![session.as_str(), key, item.as_str(), turn.as_str()],
    )?;
    anyhow::ensure!(
        recorded == 1,
        "conflicting inbox delivery evidence for {item}"
    );
    delete_waiting(tx, session, item)?;
    Ok(())
}

fn delete_waiting(tx: &Transaction<'_>, session: &SessionId, item: ItemId) -> Result<usize> {
    let removed = tx.execute(
        "DELETE FROM pending_messages WHERE session_id=?1 AND pending_input_id=?2 AND queue_type='turn'",
        params![session.as_str(), item.as_str()],
    )?;
    anyhow::ensure!(removed <= 1, "duplicate waiting rows for {item}");
    Ok(removed)
}

#[cfg(test)]
mod tests;
