//! Session reads need cumulative spend and the latest context, not a
//! per-call ledger. Only reuse a summary for an unchanged single journal
//! and the same ownership tree. Explicit turn reads and new work still
//! initialize the detailed ledger.
use super::*;
use crate::persistence::journal_stamp;
use rusqlite::params;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
pub(crate) struct UsageSummary {
    pub(crate) usage: Option<SessionUsage>,
    pub(crate) latest: Option<TurnUsage>,
    pub(crate) latest_input: Option<u64>,
    pub(crate) after_checkpoint: bool,
}

impl UsageLedger {
    pub(crate) fn summary_for_read(&self, id: SessionId) -> Result<UsageSummary> {
        let mut family = self.db.usage_sources(id)?;
        family.sort_by_key(|row| row.id.as_str());
        let target = family
            .first()
            .and_then(|row| row.rollout_path.as_deref())
            .filter(|path| {
                family
                    .iter()
                    .all(|row| row.rollout_path.as_deref() == Some(*path))
            });
        let key = family
            .iter()
            // The fallback timestamp for a session without calls comes from metadata.
            .map(|row| (row.id, row.parent, row.updated_at))
            .collect::<Vec<_>>();
        let family_key = serde_json::to_vec(&key)?;
        let stamp = target.map(journal_stamp);
        if let Some(path) = target
            && let Some(summary) = self.rollout_store.indexed(path, |tx, _| {
                let bytes: Vec<u8> = tx.query_row(
                    "SELECT value FROM totals WHERE owner=?1 AND family=?2",
                    params![id.as_str(), family_key],
                    |r| r.get(0),
                )?;
                Ok(serde_json::from_slice(&bytes)?)
            })
        {
            return Ok(summary);
        }
        self.load_session(id)?;
        let summary = self.loaded_summary(id);
        if let Some(path) = target
            && summary.usage.is_some()
        {
            self.rollout_store.indexed(path, |tx, current| {
                anyhow::ensure!(Some(current) == stamp, "usage changed during load");
                tx.execute(
                    "INSERT OR REPLACE INTO totals VALUES(?1,?2,?3)",
                    params![id.as_str(), family_key, serde_json::to_vec(&summary)?],
                )?;
                Ok(())
            });
        }
        Ok(summary)
    }

    pub(crate) fn loaded_summary(&self, id: SessionId) -> UsageSummary {
        let state = self.state.lock().expect("usage ledger lock");
        UsageSummary {
            usage: state.projection.session(id),
            latest: state.projection.latest_query(id),
            latest_input: state.projection.latest_input(id),
            after_checkpoint: state.projection.query_after_context_checkpoint(id),
        }
    }
}
