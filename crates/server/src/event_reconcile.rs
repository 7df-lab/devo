//! Startup reconciliation of the delivery log (08 §7).
//!
//! The rollout JSONL and SQLite cannot share a transaction, so the event log
//! uses outbox/reconciliation semantics: every persisted event row is derived
//! from a v2 rollout fact and idempotent by `(source_fact_id, event_kind,
//! stream_id)`. On startup this reconciler replays each rollout file from its
//! projection watermark and backfills any rows a crash prevented the append
//! path from writing. Crash windows covered:
//!
//! 1. crash before rollout fsync — no fact, no event (consistent);
//! 2. crash after fsync, before event insert — this reconciler backfills;
//! 3. crash after insert, before delivery — the row is replayed to clients
//!    from the log (P4 subscription replay).

use std::io::{Seek, SeekFrom};
use std::path::{Path, PathBuf};

use anyhow::Context;
use anyhow::Result;

use devo_core::parse_rollout_line;

use crate::db::Database;
use crate::persistence::{JournalStamp, journal_stamp};
use tokio_util::sync::CancellationToken;

/// Aggregate outcome of one reconciliation pass.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReconcileStats {
    pub files_scanned: u64,
    /// Files skipped because a damaged line stopped projection; their
    /// watermarks are left untouched so the next startup retries.
    pub files_damaged: u64,
    pub rows_inserted: u64,
}

/// Replays every rollout file from its projection watermark and backfills
/// missing `event_log` rows. Idempotent: re-running inserts nothing.
pub(crate) fn reconcile_event_log(
    paths: &[PathBuf],
    db: &Database,
    stop: &CancellationToken,
) -> Result<ReconcileStats> {
    let mut stats = ReconcileStats::default();
    for path in paths {
        if stop.is_cancelled() {
            break;
        }
        match reconcile_file(path, db, stop) {
            Ok(None) => continue,
            Ok(Some(outcome)) => {
                stats.files_scanned += 1;
                stats.rows_inserted += outcome.inserted;
                if outcome.damaged {
                    stats.files_damaged += 1;
                    tracing::warn!(
                        rollout = %path.display(),
                        reason = outcome.reason.as_deref().unwrap_or("unknown"),
                        "event_log reconciliation stopped at damaged line; watermark preserved"
                    );
                }
            }
            Err(error) => {
                stats.files_damaged += 1;
                tracing::warn!(
                    rollout = %path.display(),
                    %error,
                    "event_log reconciliation skipped damaged rollout"
                );
            }
        }
    }
    Ok(stats)
}

/// Outcome of reconciling one rollout file: rows actually inserted plus
/// whether a damaged line stopped the scan (watermark stays behind so the
/// next startup retries from there).
struct FileOutcome {
    inserted: u64,
    damaged: bool,
    reason: Option<String>,
}

/// Persist the physical line count separately from older projection
/// watermarks, which can predate blank-line accounting.
#[derive(serde::Serialize, serde::Deserialize)]
struct EventScan {
    stamp: JournalStamp,
    boundary: Option<[u8; 32]>,
    next_line: u64,
}

fn reconcile_file(
    rollout_path: &Path,
    db: &Database,
    stop: &CancellationToken,
) -> Result<Option<FileOutcome>> {
    let canonical_journal = crate::journal_path::canonical_journal_key(rollout_path)
        .with_context(|| format!("resolve canonical journal {}", rollout_path.display()))?;
    let rollout_path = canonical_journal.as_path();
    let stamp = journal_stamp(rollout_path);
    let watermark = db.projection_watermark(rollout_path)?;
    let mut offset = 0;
    let mut next_line = 0;
    if stamp.cacheable()
        && let Ok(Some((bytes, previous))) = db.previous_event_scan(rollout_path)
        && let Ok(scan) = serde_json::from_str::<EventScan>(&bytes)
        && previous <= watermark
    {
        if stamp == scan.stamp && watermark == previous && stamp == journal_stamp(rollout_path) {
            return Ok(None);
        }
        if let Some(prefix) = scan
            .stamp
            .verified_prefix(rollout_path, stamp, scan.boundary)?
        {
            offset = prefix;
            next_line = scan.next_line;
        }
    }
    let mut projected = watermark;
    let mut file = std::fs::File::open(rollout_path)
        .with_context(|| format!("open rollout file {}", rollout_path.display()))?;
    file.seek(SeekFrom::Start(offset))?;
    let reader = std::io::BufReader::new(file);
    let mut inserted = 0u64;
    // Rows are flushed per line and the watermark advances with them, so
    // progress up to a damaged line survives for the next startup.

    let mut lines = std::io::BufRead::lines(reader).peekable();
    while let Some(line) = lines.next() {
        if stop.is_cancelled() {
            return Ok(None);
        }
        let line_index = next_line;
        next_line += 1;
        let line = line.with_context(|| format!("read line from {}", rollout_path.display()))?;
        if watermark.is_some_and(|watermark| line_index <= watermark) {
            continue;
        }
        if line.trim().is_empty() {
            db.set_projection_watermark(rollout_path, line_index)?;
            projected = Some(line_index);
            continue;
        }
        let rollout_line = match parse_rollout_line(&line) {
            Ok(line) => line,
            Err(devo_core::RolloutLineReadError::TruncatedTail) => {
                let only_blank_remain = {
                    let mut blank = true;
                    while let Some(next) = lines.peek() {
                        match next {
                            Ok(line) if line.trim().is_empty() => {
                                let _ = lines.next();
                            }
                            Ok(_) => {
                                blank = false;
                                break;
                            }
                            Err(_) => {
                                blank = false;
                                break;
                            }
                        }
                    }
                    blank
                };
                if only_blank_remain {
                    // Do not acknowledge a crash tail that might be completed
                    // by a later write.
                    return Ok(Some(FileOutcome {
                        inserted,
                        damaged: false,
                        reason: None,
                    }));
                }
                return Ok(Some(FileOutcome {
                    inserted,
                    damaged: true,
                    reason: Some(format!(
                        "rollout {} is damaged at line {}: truncated rollout line (crash tail; only the final line may be ignored)",
                        rollout_path.display(),
                        line_index + 1
                    )),
                }));
            }
            Err(error) => {
                return Ok(Some(FileOutcome {
                    inserted,
                    damaged: true,
                    reason: Some(format!(
                        "rollout {} is damaged at line {}: {error}",
                        rollout_path.display(),
                        line_index + 1
                    )),
                }));
            }
        };
        let rows = crate::persistence::event_log_rows_for_rollout_line(
            rollout_path,
            line_index,
            0,
            &rollout_line,
        )?;
        inserted += db.insert_event_log_rows(&rows)? as u64;
        db.set_projection_watermark(rollout_path, line_index)?;
        projected = Some(line_index);
    }
    if stamp.cacheable()
        && stamp == journal_stamp(rollout_path)
        && let Ok(boundary) = stamp.boundary_digest(rollout_path)
        && let Ok(version) = serde_json::to_string(&EventScan {
            stamp,
            boundary,
            next_line,
        })
        && let Err(error) = db.record_event_scan(rollout_path, &version, projected)
    {
        tracing::warn!(%error, "could not cache delivery-log scan");
    }
    Ok(Some(FileOutcome {
        inserted,
        damaged: false,
        reason: None,
    }))
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use devo_core::{ItemId, SessionId, TextItem, TurnId, TurnItem, TurnStatus};
    use pretty_assertions::assert_eq;
    use tempfile::TempDir;

    use super::*;
    use crate::persistence::{RolloutStore, build_item_record};

    /// Writes one session file (meta + turn + item = 3 physical rows) with a
    /// store that has NO event-log sink, simulating facts that were fsynced
    /// while the event projection never ran (crash window 2).
    fn write_session_file(data_root: &std::path::Path) -> (RolloutStore, std::path::PathBuf) {
        let store = RolloutStore::new(data_root.to_path_buf(), None);
        let record = store.create_session_record(
            SessionId::new(),
            Utc::now(),
            data_root.to_path_buf(),
            Vec::new(),
            None,
            Some("test-model".into()),
            None,
            None,
            "test-provider".into(),
            None,
        );
        store.append_session_meta(&record).expect("append meta");
        let turn_id = TurnId::new();
        let turn = devo_core::TurnRecord {
            id: turn_id,
            session_id: record.id,
            sequence: 1,
            started_at: Utc::now(),
            completed_at: Some(Utc::now()),
            status: TurnStatus::Completed,
            kind: devo_core::TurnKind::Regular,
            model: "test-model".into(),
            model_binding_id: None,
            reasoning_effort_selection: None,
            request_model: "test-model".into(),
            request_thinking: None,
            input_token_estimate: None,
            usage: None,
            latest_query_usage: None,
            context_occupancy: None,
            stop_reason: None,
            failure_reason: None,
            error: None,
            session_context: None,
            turn_context: None,
            schema_version: 4,
        };
        store.append_turn(&record, turn).expect("append turn");
        let item = build_item_record(
            record.id,
            turn_id,
            ItemId::new(),
            1,
            TurnItem::AgentMessage(TextItem::text("hi")),
            Some(TurnStatus::Running),
            None,
            None,
        );
        store.append_item(&record, item).expect("append item");
        (store, record.rollout_path)
    }

    #[test]
    fn reconcile_backfills_rows_and_is_idempotent() {
        let dir = TempDir::new().expect("temp dir");
        let (store, _path) = write_session_file(dir.path());
        let db = Database::open(dir.path().join("devo.db")).expect("open db");

        let stats = reconcile_event_log(
            &store.rollout_paths().unwrap(),
            &db,
            &CancellationToken::new(),
        )
        .expect("first reconcile");
        assert_eq!(stats.files_scanned, 1);
        assert_eq!(stats.files_damaged, 0);
        assert_eq!(stats.rows_inserted, 4);
        assert_eq!(db.event_log_len().expect("count"), 4);

        // Re-running is a no-op (watermark + primary-key idempotency).
        let stats = reconcile_event_log(
            &store.rollout_paths().unwrap(),
            &db,
            &CancellationToken::new(),
        )
        .expect("second reconcile");
        assert_eq!(stats, ReconcileStats::default());
        assert_eq!(db.event_log_len().expect("count"), 4);
    }

    #[test]
    fn reconcile_resumes_at_physical_line_after_blank_lines_and_restart() -> Result<()> {
        use std::io::Write;
        let dir = TempDir::new()?;
        let (store, path) = write_session_file(dir.path());
        let db_path = dir.path().join("devo.db");
        let db = Database::open(db_path.clone())?;
        let paths = store.rollout_paths()?;
        let stop = CancellationToken::new();
        let mut file = std::fs::OpenOptions::new().append(true).open(&path)?;
        file.write_all(b"\n  \n")?;
        reconcile_event_log(&paths, &db, &stop)?;
        drop(db);

        let db = Database::open(db_path)?;
        assert_eq!(
            reconcile_event_log(&paths, &db, &stop)?,
            ReconcileStats::default()
        );
        let last = std::fs::read_to_string(&path)?
            .lines()
            .nth(2)
            .unwrap()
            .to_owned();
        writeln!(file, "{last}")?;
        let stats = reconcile_event_log(&paths, &db, &stop)?;
        assert_eq!(stats.files_scanned, 1);
        let key = crate::journal_path::canonical_journal_key(&path)?;
        assert_eq!(db.projection_watermark(&key)?, Some(5));
        assert_eq!(
            reconcile_event_log(&paths, &db, &stop)?,
            ReconcileStats::default()
        );
        Ok(())
    }

    #[test]
    fn live_append_cannot_skip_unprojected_rows_or_regress_repair() -> Result<()> {
        use std::io::Write;
        use std::sync::Arc;
        let dir = TempDir::new()?;
        let (_, path) = write_session_file(dir.path());
        let db = Arc::new(Database::open(dir.path().join("devo.db"))?);
        let key = crate::journal_path::canonical_journal_key(&path)?;
        let store = RolloutStore::new(dir.path().to_owned(), Some(Arc::clone(&db)));
        let session = crate::persistence::read_rollout_index_sessions(&path)?
            .pop()
            .unwrap()
            .record;
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)?
            .write_all(b"\n   \n")?;

        // The process died before any of the original three facts projected.
        // A live append after two blank lines has physical index five.
        store.append_title_update_at(
            &path,
            session.id,
            "renamed".to_owned(),
            /*previous_title*/ None,
        )?;
        assert_eq!(db.projection_watermark(&key)?, None);
        let projected = db.event_log_len()?;
        let paths = store.rollout_paths()?;
        let stats = reconcile_event_log(&paths, &db, &CancellationToken::new())?;
        assert_eq!(stats.rows_inserted, 4);
        assert_eq!(db.event_log_len()?, projected + 4);
        assert_eq!(db.projection_watermark(&key)?, Some(5));
        store.append_title_update_at(
            &path,
            session.id,
            "new".to_owned(),
            Some("renamed".to_owned()),
        )?;
        // An older reconciliation pass finishing late must not regress it.
        db.set_projection_watermark(&key, /*last_line_index*/ 4)?;
        assert_eq!(db.projection_watermark(&key)?, Some(6));
        Ok(())
    }

    #[test]
    fn reconcile_respects_watermark() {
        let dir = TempDir::new().expect("temp dir");
        let (store, path) = write_session_file(dir.path());
        let db = Database::open(dir.path().join("devo.db")).expect("open db");

        let canonical =
            crate::journal_path::canonical_journal_key(&path).expect("canonical journal");
        // Crash after projecting only the first row (session meta at index 0).
        db.set_projection_watermark(&canonical, 0)
            .expect("set watermark");
        let stats = reconcile_event_log(
            &store.rollout_paths().unwrap(),
            &db,
            &CancellationToken::new(),
        )
        .expect("reconcile");
        // Lines 1 (turn) and 2 (item) backfill; session/created does not.
        assert_eq!(stats.rows_inserted, 2);
        assert_eq!(db.event_log_len().expect("count"), 2);
        assert_eq!(
            db.projection_watermark(&canonical).expect("watermark"),
            Some(2)
        );
    }

    #[test]
    fn reconcile_skips_damaged_file_and_keeps_watermark() {
        let dir = TempDir::new().expect("temp dir");
        let (store, path) = write_session_file(dir.path());
        let db = Database::open(dir.path().join("devo.db")).expect("open db");
        // Corrupt the tail of the file beyond the intact facts.
        {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .expect("open");
            file.write_all(b"{not json\n").expect("write garbage");
        }
        let stats = reconcile_event_log(
            &store.rollout_paths().unwrap(),
            &db,
            &CancellationToken::new(),
        )
        .expect("reconcile tolerates");
        assert_eq!(stats.files_damaged, 1);
        // All intact rows before the damage were still backfilled.
        assert_eq!(stats.rows_inserted, 4);
        let canonical =
            crate::journal_path::canonical_journal_key(&path).expect("canonical journal");
        assert_eq!(
            db.projection_watermark(&canonical).expect("watermark"),
            Some(2)
        );
    }

    #[test]
    fn stream_seq_is_monotonic_per_stream() {
        let dir = TempDir::new().expect("temp dir");
        let (store, _path) = write_session_file(dir.path());
        let db = Database::open(dir.path().join("devo.db")).expect("open db");
        reconcile_event_log(
            &store.rollout_paths().unwrap(),
            &db,
            &CancellationToken::new(),
        )
        .expect("reconcile");

        // The per-cwd sessions stream holds exactly one session/created row.
        let sessions_stream = devo_core::sessions_stream_id(&dir.path().to_string_lossy());
        let sessions_rows = db
            .event_log_rows(&sessions_stream, 0)
            .expect("sessions stream");
        assert_eq!(sessions_rows.len(), 1);
        assert_eq!(sessions_rows[0].seq, 1);
        assert_eq!(sessions_rows[0].event_kind, "session/created");
    }
}
