//! Atomic withdrawal of a background completion by its admission key.
use super::*;
use rusqlite::OptionalExtension;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InboxConsumption {
    Consumed,
    AlreadyConsumed,
    AlreadyDelivered,
}

impl Database {
    /// The caller supplies the live FIFO identity under the session gate.
    /// A hidden waiter can be in transit or already committed to history
    /// when SQLite cleanup failed. Neither case permits withdrawal.
    /// A result consumed before admission needs only an event tombstone.
    pub(crate) fn consume_inbox_completion(
        &self,
        session: &SessionId,
        key: &str,
        live_waiter: Option<ItemId>,
    ) -> Result<InboxConsumption> {
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let consumed: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM inbox_consumptions WHERE session_id=?1 AND event_key=?2)",
            params![session.as_str(), key],
            |row| row.get(0),
        )?;
        if consumed {
            return Ok(InboxConsumption::AlreadyConsumed);
        }
        let receipt = tx
            .query_row(
                "SELECT pending_input_id, delivered_turn_id FROM inbox_receipts
                 WHERE session_id=?1 AND event_key=?2",
                params![session.as_str(), key],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?;
        if let Some((id, delivered)) = receipt {
            if delivered.is_some() || live_waiter.is_none_or(|item| item.as_str() != id) {
                return Ok(InboxConsumption::AlreadyDelivered);
            }
            let removed = tx.execute(
                "DELETE FROM pending_messages
                 WHERE session_id=?1 AND pending_input_id=?2 AND queue_type='turn'",
                params![session.as_str(), id],
            )?;
            if removed == 0 {
                return Ok(InboxConsumption::AlreadyDelivered);
            }
            anyhow::ensure!(removed == 1, "duplicate completion identity");
        } else {
            anyhow::ensure!(
                live_waiter.is_none(),
                "missing admission receipt for live completion"
            );
        }
        tx.execute(
            "INSERT INTO inbox_consumptions(session_id,event_key) VALUES (?1,?2)",
            params![session.as_str(), key],
        )?;
        tx.commit()?;
        Ok(InboxConsumption::Consumed)
    }
}

#[cfg(test)]
mod tests;
