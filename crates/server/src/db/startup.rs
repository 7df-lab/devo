//! Small, rebuildable per-journal startup caches. The metadata payload contains
//! index candidates only, never turns, messages or tool output.

use super::*;
use crate::journal_path::canonical_journal_key;
use crate::persistence::{JournalStamp, journal_stamp};
use rusqlite::OptionalExtension;

impl Database {
    pub(crate) fn cached_rollout_metadata(&self, path: &Path) -> Result<Option<(String, Vec<u8>)>> {
        let path = canonical_journal_key(path)?;
        let conn = self.conn.lock().expect("database mutex poisoned");
        Ok(conn
            .query_row(
                "SELECT stamp, candidates FROM rollout_metadata_cache WHERE rollout_path = ?1",
                params![path.to_string_lossy()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub(crate) fn cache_rollout_metadata(
        &self,
        path: &Path,
        stamp: JournalStamp,
        candidates: &[u8],
    ) -> Result<()> {
        let path = canonical_journal_key(path)?;
        let conn = self.conn.lock().expect("database mutex poisoned");
        // Serialize the final stamp check with cache removal after deletion.
        // A background scan cannot reinsert the old session metadata.
        if stamp != journal_stamp(&path) {
            return Ok(());
        }
        conn.execute(
            "INSERT OR REPLACE INTO rollout_metadata_cache (rollout_path, stamp, candidates)
             VALUES (?1, ?2, ?3)",
            params![
                path.to_string_lossy(),
                serde_json::to_string(&stamp)?,
                candidates
            ],
        )?;
        Ok(())
    }

    pub(crate) fn purge_startup_cache(&self, path: &Path) -> Result<()> {
        let path = canonical_journal_key(path)?;
        let conn = self.conn.lock().expect("database mutex poisoned");
        conn.execute(
            "DELETE FROM rollout_metadata_cache WHERE rollout_path = ?1",
            params![path.to_string_lossy()],
        )?;
        conn.execute(
            "DELETE FROM event_reconcile_cache WHERE rollout_path = ?1",
            params![path.to_string_lossy()],
        )?;
        Ok(())
    }

    pub(crate) fn previous_event_scan(&self, path: &Path) -> Result<Option<(String, Option<u64>)>> {
        let conn = self.conn.lock().expect("database mutex poisoned");
        Ok(conn
            .query_row(
                "SELECT stamp, watermark FROM event_reconcile_cache WHERE rollout_path = ?1",
                params![path.to_string_lossy()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub(crate) fn record_event_scan(
        &self,
        path: &Path,
        stamp: &str,
        watermark: Option<u64>,
    ) -> Result<()> {
        let conn = self.conn.lock().expect("database mutex poisoned");
        conn.execute(
            "INSERT OR REPLACE INTO event_reconcile_cache (rollout_path, stamp, watermark)
             VALUES (?1, ?2, ?3)",
            params![path.to_string_lossy(), stamp, watermark],
        )?;
        Ok(())
    }
}
