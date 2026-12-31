//! Rebuildable per-journal SQLite projections. The JSONL file remains the
//! authority. A transaction publishes byte ranges, state and a watermark
//! together, only after all complete rows in the observed prefix validate.
//! Separate databases keep background imports off the queue/scheduler lock.
use super::*;
use anyhow::ensure;
use devo_core::durable_execution::ExecutionRecord;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use sha2::{Digest, Sha256};
use std::io::{Seek, SeekFrom};

mod build;
mod pages;
mod read;

// For execution facts ordinal=1 has always marked prompt checkpoints.
// NULL in older indexes means unclassified and must be inspected before GC.
const OTHER_EXECUTION: u64 = 0;
const CHECKPOINT: u64 = 1;
const OUTPUT_ARTIFACTS: u64 = 2;

fn execution_ordinal(record: &ExecutionRecord) -> u64 {
    match record {
        ExecutionRecord::PromptCheckpoint { .. } | ExecutionRecord::LegCheckpoint { .. } => {
            CHECKPOINT
        }
        ExecutionRecord::OutputArtifacts { .. } => OUTPUT_ARTIFACTS,
        ExecutionRecord::IntentBatch { .. }
        | ExecutionRecord::ModelCompleted { .. }
        | ExecutionRecord::Outcomes { .. }
        | ExecutionRecord::Recovery { .. } => OTHER_EXECUTION,
    }
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS head (
    id INTEGER PRIMARY KEY CHECK(id=1), version BLOB, boundary BLOB, state BLOB
);
CREATE TABLE IF NOT EXISTS facts (
    pos INTEGER PRIMARY KEY, size INTEGER NOT NULL, owner TEXT NOT NULL,
    kind TEXT NOT NULL, turn_id TEXT, ordinal INTEGER
);
CREATE INDEX IF NOT EXISTS scoped ON facts(owner,kind,pos);
CREATE INDEX IF NOT EXISTS executions ON facts(owner,turn_id,pos) WHERE kind IN ('execution','recovery');
CREATE INDEX IF NOT EXISTS ledger ON facts(pos) WHERE kind IN ('usage','meta','turn','compact');
CREATE TABLE IF NOT EXISTS headers (owner TEXT PRIMARY KEY, value BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS prompts (owner TEXT PRIMARY KEY, turn_id TEXT, pos INTEGER, value BLOB);
CREATE TABLE IF NOT EXISTS pages (
    owner TEXT, kind TEXT, ordinal INTEGER, pos INTEGER, turn_id TEXT,
    PRIMARY KEY(owner,kind,ordinal,pos)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS timeline ON pages(owner,kind,pos);
CREATE INDEX IF NOT EXISTS turn_pages ON pages(owner,kind,turn_id,ordinal,pos);
CREATE TABLE IF NOT EXISTS totals (owner TEXT PRIMARY KEY,family BLOB,value BLOB);
CREATE TABLE IF NOT EXISTS actor (owner TEXT PRIMARY KEY, value BLOB);
CREATE TABLE IF NOT EXISTS ready (owner TEXT PRIMARY KEY);
";

#[derive(serde::Serialize, serde::Deserialize)]
struct State {
    membership: MembershipScan,
    writer: WritePathState,
    // Check classifications against a count from the original journal scan.
    // None means a legacy prefix still needs classification before cleanup.
    #[serde(default)]
    output_records: Option<u64>,
}

impl State {
    fn empty() -> Self {
        Self {
            membership: MembershipScan::default(),
            output_records: Some(0),
            writer: WritePathState {
                sessions: HashMap::new(),
                session_extras: HashMap::new(),
                next_line_index: 0,
                observed: JournalStamp::missing(),
            },
        }
    }
}

impl RolloutStore {
    pub(super) fn index_path(&self, path: &Path) -> Result<PathBuf> {
        let path = crate::journal_path::canonical_journal_key(path)?;
        let key = Sha256::digest(path.as_os_str().as_encoded_bytes());
        Ok(self
            .data_root
            .join("resume-index")
            .join(format!("{key:x}.v1.sqlite")))
    }

    /// Migrate a journal once, or catch up after another writer or a crash.
    /// The migration itself never repairs, truncates or writes to a journal.
    pub(crate) fn ensure_projection(&self, path: &Path) -> Result<()> {
        self.ensure_projection_until(path, &tokio_util::sync::CancellationToken::new())
    }

    pub(crate) fn ensure_projection_until(
        &self,
        path: &Path,
        stop: &tokio_util::sync::CancellationToken,
    ) -> Result<()> {
        let db = self.index_path(path)?;
        let stamp = journal_stamp(path);
        ensure!(stamp.cacheable(), "unstable journal identity");
        let dir = db.parent().context("index directory")?;
        if !dir.exists() {
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.recursive(true).create(dir)?;
        }
        let mut conn = Connection::open(db)?;
        conn.execute_batch(SCHEMA)?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let previous = tx
            .query_row("SELECT version,boundary FROM head", [], |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, Option<[u8; 32]>>(1)?,
                ))
            })
            .optional()?;
        let mut file = File::open(path)?;
        let mut state = None;
        if let Some((version, boundary)) = previous
            && let Ok(old) = serde_json::from_slice::<JournalStamp>(&version)
        {
            if old.matches(stamp) {
                return Ok(());
            }
            // Accept a tail only on the same physical file. Also check the
            // previous commit boundary in case of truncation and regrowth.
            if old.verified_prefix(path, stamp, boundary)?.is_some() {
                state = read_state(&tx, path)
                    .ok()
                    .filter(|s| s.writer.observed == old);
            }
        }
        if state.is_none() {
            tx.execute_batch("DELETE FROM actor; DELETE FROM facts; DELETE FROM headers; DELETE FROM prompts; DELETE FROM pages; DELETE FROM ready;")?;
        }
        let mut state = state.unwrap_or_else(State::empty);
        let start = state.writer.observed.len;
        file.seek(SeekFrom::Start(start))?;
        build::ingest(&tx, &mut state, &mut file, stamp.len - start, stop)?;
        state.writer.observed = stamp;
        let boundary = stamp.boundary_digest(path)?;
        tx.execute(
            "INSERT OR REPLACE INTO head VALUES (1,?1,?2,?3)",
            params![
                serde_json::to_vec(&stamp)?,
                boundary,
                serde_json::to_vec(&state)?
            ],
        )?;
        ensure!(!stop.is_cancelled(), "cancelled journal migration");
        ensure!(
            stamp.matches(journal_stamp(path)),
            "journal changed during migration"
        );
        tx.commit()?;
        self.publish_membership(path, stamp, state.membership)?;
        Ok(())
    }

    fn publish_membership(
        &self,
        path: &Path,
        stamp: JournalStamp,
        scan: MembershipScan,
    ) -> Result<Arc<JournalMembership>> {
        let shared = self.shared_journal(path)?;
        let index = Arc::new(scan.finish());
        *shared.membership.lock().expect("journal membership") = Some((stamp, Arc::clone(&index)));
        Ok(index)
    }

    // A projection miss is never an empty session. Readers fall back to the
    // strict canonical implementation, including on SQLite or codec failure.
    pub(crate) fn indexed<T>(
        &self,
        path: &Path,
        read: impl FnOnce(&Transaction, JournalStamp) -> Result<T>,
    ) -> Option<T> {
        let db = self.index_path(path).ok()?;
        if !db.is_file() {
            return None;
        }
        let mut conn = Connection::open(db).ok()?;
        let tx = conn.transaction().ok()?;
        let version: Vec<u8> = tx
            .query_row("SELECT version FROM head", [], |row| row.get(0))
            .ok()?;
        let stamp = journal_stamp(path);
        if !stamp.cacheable() || serde_json::from_slice::<JournalStamp>(&version).ok()? != stamp {
            return None;
        }
        let result = read(&tx, stamp).ok()?;
        if !stamp.matches(journal_stamp(path)) {
            return None;
        }
        tx.commit().ok()?;
        Some(result)
    }

    pub(super) fn projected_membership(&self, path: &Path) -> Option<Arc<JournalMembership>> {
        self.indexed(path, |tx, stamp| {
            self.publish_membership(path, stamp, read_state(tx, path)?.membership)
        })
    }

    pub(super) fn projected_writer(&self, path: &Path) -> Option<WritePathState> {
        self.indexed(path, |tx, _| Ok(read_state(tx, path)?.writer))
    }
}

fn read_state(tx: &Transaction, path: &Path) -> Result<State> {
    let bytes: Vec<u8> = tx.query_row("SELECT state FROM head", [], |r| r.get(0))?;
    let mut state: State = serde_json::from_slice(&bytes)?;
    let version: Vec<u8> = tx.query_row("SELECT version FROM head", [], |row| row.get(0))?;
    ensure!(
        state.writer.observed == serde_json::from_slice::<JournalStamp>(&version)?,
        "inconsistent writer watermark"
    );
    // Older projections already indexed every metadata byte range. Recover
    // the prefix before appending any new headers or exposing it to deletion.
    let index = &mut state.membership.index;
    if index.lineage.is_empty() && !index.sessions.is_empty() {
        let mut restored = JournalMembership::default();
        let mut file = File::open(path)?;
        let mut query = tx.prepare("SELECT pos,size FROM facts WHERE kind='meta' ORDER BY pos")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let RolloutLine::SessionMeta { session, .. } =
                read::fact(&mut file, row.get(0)?, row.get(1)?)?
            else {
                anyhow::bail!("invalid metadata range in journal projection");
            };
            restored.record_header(&session);
        }
        ensure!(
            restored.sessions == index.sessions,
            "incomplete journal lineage"
        );
        index.lineage = restored.lineage;
    }
    Ok(state)
}
