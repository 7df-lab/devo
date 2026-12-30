//! Reconcile the physical journal and waiting rows before publishing a
//! session. Only old databases can contain a separate steering partition or
//! durable claims. Resolve those once, keeping ambiguous payloads for review.
use super::*;
use devo_core::{CanonicalHistory, InboxDelivery};
use rusqlite::{Transaction, TransactionBehavior};
use std::collections::{HashMap, HashSet};

struct LegacyClaim {
    turn: TurnId,
    starts_turn: bool,
}

struct WaitingRow {
    row: i64,
    item: PendingInputItem,
    partition: QueueType,
    claim: Option<LegacyClaim>,
    receipt_key: Option<String>,
    delivered: Option<TurnId>,
}

#[derive(Clone, Copy)]
struct Materialized {
    turn: TurnId,
    item: ItemId,
}

impl Database {
    /// Even a session with no waiting rows may predate admission receipts.
    /// A complete, session-scoped journal read seeds them once on upgrade.
    pub(crate) fn inbox_migration_needed(&self, session: &SessionId) -> Result<bool> {
        Ok(self
            .conn
            .lock()
            .expect("database mutex poisoned")
            .query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM inbox_migrations WHERE session_id=?1)",
                [session.as_str()],
                |row| row.get(0),
            )?)
    }

    /// The caller reads and validates the session's full journal before
    /// entering SQLite. Projected history is used only for legacy migration.
    pub(crate) fn reconcile_inbox(
        &self,
        session: &SessionId,
        history: Option<&CanonicalHistory>,
        delivered: &[(TurnId, InboxDelivery)],
    ) -> Result<()> {
        anyhow::ensure!(
            history
                .and_then(|h| h.session.as_ref())
                .is_none_or(|h| h.id == *session),
            "history belongs to another session"
        );
        let mut committed = HashMap::new();
        let mut identities = HashSet::new();
        for (turn, evidence) in delivered {
            let fact = Materialized {
                turn: *turn,
                item: evidence.input.item_id,
            };
            anyhow::ensure!(
                identities.insert(fact.item)
                    && committed
                        .insert(evidence.admission_key.as_str(), fact)
                        .is_none(),
                "duplicate inbox delivery evidence for {}",
                fact.item
            );
        }
        // For duplicate legacy records, the first materialization established
        // ownership. A modern compound journal record supplies its own ID.
        let mut legacy = HashMap::new();
        if let Some(history) = history {
            for (turn, item, key) in history.legacy_inbox_inputs(*session) {
                if let Some(key) = key
                    && !identities.contains(&item)
                    && !committed.contains_key(key)
                {
                    legacy.entry(key).or_insert(Materialized { turn, item });
                }
            }
        }
        let mut conn = self.conn.lock().expect("database mutex poisoned");
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rows = waiting_rows(&tx, session)?;
        let mut seen = HashSet::new();
        for row in rows {
            anyhow::ensure!(seen.insert(row.item.id), "duplicate pending identity");
            let key = row.item.admission_key();
            if let Some(fact) = committed.get(key.as_str()) {
                anyhow::ensure!(
                    row.item.id == fact.item,
                    "conflicting waiting identity for {}",
                    fact.item
                );
            } else {
                anyhow::ensure!(
                    !identities.contains(&row.item.id),
                    "conflicting delivery key for {}",
                    row.item.id
                );
            }
            resolve_waiting(&tx, session, history, row, &legacy)?;
        }
        // Migration also covers events without a waiter or any SQLite
        // receipt. Old queue IDs and history IDs were minted independently.
        // Never replace a finalized modern identity with projected history.
        for (key, fact) in legacy {
            tx.execute(
                "INSERT INTO inbox_receipts(session_id,event_key,pending_input_id,delivered_turn_id)
                 VALUES (?1,?2,?3,?4)
                 ON CONFLICT(session_id,event_key) DO UPDATE SET
                    pending_input_id=excluded.pending_input_id,
                    delivered_turn_id=excluded.delivered_turn_id
                 WHERE inbox_receipts.execution_payload IS NULL
                    AND (inbox_receipts.delivered_turn_id IS NULL OR EXISTS (
                        SELECT 1 FROM queue_steer_receipts r
                        WHERE r.session_id=inbox_receipts.session_id
                          AND r.pending_input_id=inbox_receipts.pending_input_id
                          AND r.turn_id=inbox_receipts.delivered_turn_id))",
                params![session.as_str(), key, fact.item.as_str(), fact.turn.as_str()],
            )?;
        }
        // A journal commit is independent of branch visibility. Missing
        // receipts can be rebuilt from these records alone (fork copies omit
        // them). Existing receipts must agree in all three dimensions.
        for (key, fact) in committed {
            let receipt: Option<(String, Option<String>)> = {
                use rusqlite::OptionalExtension;
                tx.query_row(
                    "SELECT pending_input_id, delivered_turn_id FROM inbox_receipts
                     WHERE session_id=?1 AND event_key=?2",
                    params![session.as_str(), key],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?
            };
            match receipt {
                None => {
                    tx.execute(
                        "INSERT INTO inbox_receipts(session_id,event_key,pending_input_id) VALUES (?1,?2,?3)",
                        params![session.as_str(), key, fact.item.as_str()],
                    )?;
                }
                Some((id, Some(turn)))
                    if id == fact.item.as_str() && turn == fact.turn.as_str() =>
                {
                    continue;
                }
                Some(_) => {}
            }
            delivery::finish_journaled(&tx, session, key, fact.item, fact.turn)?;
        }
        // Pre-migration settled claims without a remaining payload had
        // already transferred ownership. Archived claims remain uncertain.
        tx.execute(
            "UPDATE inbox_receipts AS a SET delivered_turn_id=r.turn_id
             FROM queue_steer_receipts AS r
             WHERE a.session_id=?1 AND r.session_id=a.session_id AND r.pending_input_id=a.pending_input_id
               AND a.delivered_turn_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM queue_claim_archive c
                   WHERE c.session_id=a.session_id AND c.pending_input_id=a.pending_input_id)
               AND NOT EXISTS (SELECT 1 FROM pending_messages p
                   WHERE p.session_id=a.session_id AND p.pending_input_id=a.pending_input_id)",
            [session.as_str()],
        )?;
        if history.is_some_and(|h| h.session.is_some()) {
            tx.execute(
                "INSERT INTO inbox_migrations(session_id)
                 SELECT id FROM sessions WHERE id=?1 ON CONFLICT(session_id) DO NOTHING",
                [session.as_str()],
            )?;
        }
        tx.commit().context("failed to reconcile inbox")
    }
}

fn waiting_rows(tx: &Transaction<'_>, session: &SessionId) -> Result<Vec<WaitingRow>> {
    let mut statement = tx.prepare(
        "SELECT p.kind, p.content, p.pending_input_id, p.metadata, p.created_at, p.id,
                p.queue_type, r.turn_id, r.starts_turn, a.event_key, a.delivered_turn_id
         FROM pending_messages AS p
         LEFT JOIN queue_steer_receipts AS r USING(session_id,pending_input_id)
         LEFT JOIN inbox_receipts AS a USING(session_id,pending_input_id)
         WHERE p.session_id=?1 ORDER BY p.position,p.id",
    )?;
    let mut rows = statement.query([session.as_str()])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let metadata: Option<String> = row.get(3)?;
        let kind: String = row.get(0)?;
        let item = pending_input_from_row(
            &kind,
            &row.get::<_, String>(1)?,
            row.get(2)?,
            metadata.clone(),
            row.get(4)?,
        );
        anyhow::ensure!(
            metadata.is_none() || item.metadata.is_some(),
            "unreadable inbox metadata for {}",
            item.id
        );
        anyhow::ensure!(
            item.metadata
                .as_ref()
                .is_none_or(|m| m.get("host_message_origin").is_none())
                || item.host_message_origin().is_some(),
            "unreadable inbox origin for {}",
            item.id
        );
        anyhow::ensure!(
            pending_kind_parts(&item.kind).0 == kind,
            "unreadable inbox payload for {}",
            item.id
        );
        let claim = match row.get::<_, Option<String>>(7)? {
            Some(turn) => Some(LegacyClaim {
                turn: TurnId::from_string(turn),
                starts_turn: row.get(8)?,
            }),
            None => None,
        };
        result.push(WaitingRow {
            row: row.get(5)?,
            item,
            partition: match row.get::<_, String>(6)?.as_str() {
                "turn" => QueueType::Turn,
                "steer" => QueueType::Steer,
                malformed => anyhow::bail!("invalid queue partition {malformed}"),
            },
            claim,
            receipt_key: row.get(9)?,
            delivered: row.get::<_, Option<String>>(10)?.map(TurnId::from_string),
        });
    }
    Ok(result)
}

fn resolve_waiting(
    tx: &Transaction<'_>,
    session: &SessionId,
    history: Option<&CanonicalHistory>,
    row: WaitingRow,
    legacy: &HashMap<&str, Materialized>,
) -> Result<()> {
    let id = row.item.id;
    let key = row.item.admission_key();
    let materialized = legacy.contains_key(row.receipt_key.as_deref().unwrap_or(&key));
    if let Some(existing) = row.receipt_key.as_deref() {
        anyhow::ensure!(
            existing == key || row.claim.is_some(),
            "conflicting receipt for {id}"
        );
    } else if !materialized {
        tx.execute(
            "INSERT INTO inbox_receipts(session_id,event_key,pending_input_id) VALUES (?1,?2,?3)",
            params![session.as_str(), key, id.as_str()],
        )?;
        // Persist IDs generated for pre-identity rows in the same transaction.
        tx.execute(
            "UPDATE pending_messages SET pending_input_id=?2 WHERE id=?1 AND pending_input_id IS NULL",
            params![row.row, id.as_str()],
        )?;
    }
    let metadata = row.item.metadata.as_ref();
    let held =
        metadata.is_some_and(|m| m["ownerInterrupted"] == true || m["maxTurnsReached"] == true);
    let uncertain = metadata.is_some_and(|m| m["queueSteerRecoveryRequired"] == true);
    if row.delivered.is_some() || materialized {
        tx.execute("DELETE FROM pending_messages WHERE id=?1", [row.row])?;
    } else if row.claim.is_some() || (uncertain && !held) {
        use devo_core::durable_execution::RecoveryDisposition;
        let header_only = row.claim.as_ref().is_some_and(|c| {
            c.starts_turn
                && !held
                && history.is_some_and(|h| {
                    h.session.is_some()
                        && !h.checkpointed_turn_ids.contains(&c.turn)
                        && h.turn_recovery_dispositions.get(&c.turn)
                            != Some(&RecoveryDisposition::Canceled)
                        && !h
                            .legacy_inbox_inputs(*session)
                            .any(|(turn, ..)| turn == c.turn)
                        && !h.inbox_deliveries.iter().any(|(turn, _)| *turn == c.turn)
                })
        });
        if header_only {
            tx.execute(
                "UPDATE pending_messages SET queue_type='turn',
                    metadata=json_remove(metadata,'$.queueSteerRecoveryRequired','$.queueRecoveryParked')
                 WHERE id=?1",
                [row.row],
            )?;
        } else {
            tx.execute(
                "INSERT INTO queue_claim_archive
                    (pending_row_id,session_id,pending_input_id,turn_id,kind,content,metadata,created_at)
                 SELECT id,session_id,pending_input_id,?2,kind,content,metadata,created_at
                 FROM pending_messages WHERE id=?1",
                params![row.row, row.claim.as_ref().map(|claim| claim.turn.as_str())],
            )?;
            tx.execute("DELETE FROM pending_messages WHERE id=?1", [row.row])?;
            tracing::warn!(%session, %id, "preserving uncertain legacy input without replay");
        }
    } else {
        if held {
            tx.execute(
                "UPDATE pending_messages SET metadata=json_remove(metadata,
                    '$.ownerInterrupted','$.queueSteerRecoveryRequired','$.queueRecoveryParked')
                 WHERE id=?1",
                [row.row],
            )?;
        }
        if row.partition == QueueType::Steer && history.is_some() {
            // The legacy partitions were ordered independently. Append
            // unmatched steer rows after the existing waiters in old order.
            tx.execute(
                "UPDATE pending_messages SET queue_type='turn',
                 position=(SELECT COALESCE(MAX(position),0)+1 FROM pending_messages
                           WHERE session_id=?2 AND queue_type='turn') WHERE id=?1",
                params![row.row, session.as_str()],
            )?;
        }
    }
    if row.claim.is_some() {
        tx.execute(
            "DELETE FROM queue_steer_receipts WHERE session_id=?1 AND pending_input_id=?2",
            params![session.as_str(), id.as_str()],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
