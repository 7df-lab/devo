//! Startup metadata discovery. Preserve one lightweight candidate set per
//! physical file so unchanged journals still participate in cross-file
//! duplicate resolution and tombstone handling without replaying their JSONL.

use super::*;
use crate::db::{QueueType, SessionIndexRow};
use sha2::{Digest, Sha256};
use std::io::{Seek, SeekFrom};
use tokio_util::sync::CancellationToken;

pub(crate) enum MetadataPass<'a> {
    /// Explicit recovery must repair stale SQLite values even on a cache hit.
    Rebuild,
    /// Normal discovery avoids rewriting already published rows.
    Startup(&'a CancellationToken),
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
pub(super) struct Candidates {
    sessions: HashMap<SessionId, SessionIndexRow>,
    deleted: HashSet<SessionId>,
    // Keep activity before the first usable header for lenient rebuilds.
    activity: HashMap<SessionId, chrono::DateTime<Utc>>,
    boundary: Option<[u8; 32]>,
    // An interrupted global pass can reuse the bytes already scanned, but
    // still needs to publish the index after resolving duplicate candidates.
    #[serde(default)]
    published: bool,
}

impl JournalStamp {
    pub(crate) fn boundary_digest(self, path: &Path) -> Result<Option<[u8; 32]>> {
        let end = self.len;
        let mut reader = File::open(path)?;
        let size = end.min(4096);
        reader.seek(SeekFrom::Start(end - size))?;
        let mut bytes = vec![0; size as usize];
        reader.read_exact(&mut bytes)?;
        Ok(bytes.ends_with(b"\n").then(|| Sha256::digest(bytes).into()))
    }

    /// Only complete lines of the same physical journal are reusable. Verify
    /// the prior boundary to catch truncation followed by regrowth.
    pub(crate) fn verified_prefix(
        self,
        path: &Path,
        current: Self,
        boundary: Option<[u8; 32]>,
    ) -> Result<Option<u64>> {
        let same_file = Self {
            len: current.len,
            modified: current.modified,
            ..self
        }
        .matches(current);
        if self.len < current.len
            && same_file
            && boundary.is_some()
            && self.boundary_digest(path)? == boundary
        {
            Ok(Some(self.len))
        } else {
            Ok(None)
        }
    }
}

struct JournalIndex<'a> {
    path: &'a Path,
    stamp: JournalStamp,
    candidates: Candidates,
    cached: bool,
}

impl JournalIndex<'_> {
    fn checkpoint(&self, db: &Database) {
        if self.stamp.cacheable()
            && self.stamp == journal_stamp(self.path)
            && let Ok(bytes) = serde_json::to_vec(&self.candidates)
            && let Err(error) = db.cache_rollout_metadata(self.path, self.stamp, &bytes)
        {
            tracing::warn!(rollout_path = %self.path.display(), %error, "could not cache journal metadata");
        }
    }
}

impl RolloutStore {
    fn read_metadata<'a>(
        &self,
        db: &Database,
        path: &'a Path,
        stop: &CancellationToken,
    ) -> Result<JournalIndex<'a>> {
        let stamp = journal_stamp(path);
        let mut candidates = Candidates::default();
        let mut offset = 0;
        if stamp.cacheable()
            && let Ok(Some((version, bytes))) = db.cached_rollout_metadata(path)
            && let Ok(previous) = serde_json::from_str::<JournalStamp>(&version)
            && let Ok(prior) = serde_json::from_slice::<Candidates>(&bytes)
        {
            if previous.matches(stamp) && stamp.matches(journal_stamp(path)) {
                return Ok(JournalIndex {
                    path,
                    stamp,
                    cached: prior.published,
                    candidates: prior,
                });
            }
            if let Some(prefix) = previous.verified_prefix(path, stamp, prior.boundary)? {
                candidates = prior;
                offset = prefix;
            }
        }
        let scan = scan_range(path, stamp, offset, &mut candidates, stop)?;
        // Never seed strict membership from a tail, malformed line, or file
        // which changed during the scan. The strict projection handles tails.
        if let Some((version, membership)) = scan.validated
            && let Ok(shared) = self.shared_journal(path)
        {
            *shared.membership.lock().expect("journal membership") =
                Some((version, Arc::new(membership)));
        }
        candidates.deleted = scan.deleted;
        candidates
            .sessions
            .retain(|id, _| !candidates.deleted.contains(id));
        for row in candidates.sessions.values_mut() {
            if let Some(activity) = candidates.activity.get(&row.session_id) {
                row.last_activity_at = *activity;
            }
        }
        for entry in scan.sessions {
            candidates.sessions.insert(
                entry.record.id,
                session_index_row_from_record(&entry.record, entry.last_activity_at),
            );
        }
        candidates.boundary = stamp.boundary_digest(path)?;
        anyhow::ensure!(
            stamp == journal_stamp(path),
            "journal changed during metadata discovery"
        );
        Ok(JournalIndex {
            path,
            stamp,
            candidates,
            cached: false,
        })
    }

    /// The CLI hint only prioritizes a journal. Its actual headers determine
    /// the sessions to index, and normal read/resume validation still runs.
    /// A missing or ambiguous mapping falls back to complete discovery.
    pub(crate) fn index_resume_target(
        &self,
        db: &Database,
        id: SessionId,
    ) -> Result<Option<PathBuf>> {
        let indexed = db.get_session_index(&id)?.and_then(|row| row.rollout_path);
        let path = if let Some(path) = indexed.as_ref().filter(|path| path.is_file()) {
            path.clone()
        } else {
            if !id
                .as_str()
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            {
                return Ok(None);
            }
            self.allocate_rollout_path(&id)
        };
        if !path.is_file() {
            return Ok(None);
        }
        let mut index = self.read_metadata(db, &path, &CancellationToken::new())?;
        if !index.candidates.sessions.contains_key(&id) {
            return Ok(None);
        }
        // An absent index row despite a previously published header may
        // indicate a tombstone in a different physical journal.
        if index.candidates.published && indexed.as_ref() != Some(&path) {
            return Ok(None);
        }
        if !index.cached {
            self.publish_winners(db, &index, |_| true)?;
            index.candidates.published = true;
            index.checkpoint(db);
        }
        Ok((journal_stamp(&path) == index.stamp).then_some(path))
    }

    /// Publish a consistent set of winning candidates. Never hold the journal
    /// writer lock during a scan or publish a stale header over a live append.
    fn publish_winners(
        &self,
        db: &Database,
        index: &JournalIndex<'_>,
        winner: impl Fn(SessionId) -> bool,
    ) -> Result<()> {
        let mut rows = index
            .candidates
            .sessions
            .values()
            .filter(|row| winner(row.session_id))
            .peekable();
        if rows.peek().is_none() && index.candidates.deleted.is_empty() {
            return Ok(());
        }
        let path = index.path;
        let shared = self.shared_journal(path)?;
        let state = shared
            .state
            .lock()
            .expect("rollout journal state mutex poisoned");
        if state.closed || index.stamp != journal_stamp(path) {
            return Ok(());
        }
        for row in rows {
            db.upsert_rollout_index_session(row, Some(path))?;
        }
        for id in &index.candidates.deleted {
            db.clear_pending(id, QueueType::Turn)?;
            db.clear_pending(id, QueueType::Steer)?;
            db.delete_session(id)?;
        }
        Ok(())
    }

    pub(crate) fn index_rollout_paths(
        &self,
        db: &Database,
        paths: &[PathBuf],
        pass: MetadataPass<'_>,
    ) -> Result<()> {
        let stop = match pass {
            MetadataPass::Startup(stop) => stop,
            MetadataPass::Rebuild => &CancellationToken::new(),
        };
        let mut indexes = Vec::with_capacity(paths.len());
        let mut canonical = HashMap::<SessionId, (chrono::DateTime<Utc>, &Path)>::new();
        let mut deleted = HashSet::new();
        for path in paths {
            if stop.is_cancelled() {
                return Ok(());
            }
            let mut index = match self.read_metadata(db, path, stop) {
                Ok(index) => index,
                Err(error) => {
                    tracing::warn!(rollout_path = %path.display(), %error, "failed to index rollout metadata; skipping file");
                    continue;
                }
            };
            if !index.cached {
                index.candidates.published = false;
                index.checkpoint(db);
            }
            deleted.extend(index.candidates.deleted.iter().copied());
            for row in index.candidates.sessions.values() {
                let winner = canonical
                    .entry(row.session_id)
                    .or_insert((row.last_activity_at, path));
                if row.last_activity_at > winner.0 {
                    *winner = (row.last_activity_at, path);
                }
            }
            indexes.push(index);
        }
        let indexed_paths = match pass {
            MetadataPass::Startup(_) => db.list_rollout_paths()?,
            MetadataPass::Rebuild => HashMap::new(),
        };
        for mut index in indexes {
            if stop.is_cancelled() {
                return Ok(());
            }
            let path = index.path;
            // Cache *all* candidates, including those shadowed by another
            // journal. If the winner disappears we can restore the runner-up.
            self.publish_winners(db, &index, |id| {
                !deleted.contains(&id)
                    && canonical[&id].1 == path
                    && (!index.cached || indexed_paths.get(&id).map(PathBuf::as_path) != Some(path))
            })?;
            if !index.cached {
                index.candidates.published = true;
                index.checkpoint(db);
            }
        }
        Ok(())
    }
}

/// Shared lenient index scanner. A full scan returns complete headers for
/// callers that need SessionRecord. A tail updates cached metadata in place
/// and returns only records with fresh headers.
pub(super) fn scan_range(
    path: &Path,
    stamp: JournalStamp,
    offset: u64,
    prior: &mut Candidates,
    stop: &CancellationToken,
) -> Result<RolloutIndexScan> {
    let mut membership = (offset == 0 && stamp.cacheable()).then(MembershipScan::default);
    let mut file =
        File::open(path).with_context(|| format!("open rollout file {}", path.display()))?;
    file.seek(SeekFrom::Start(offset))?;
    let reader = BufReader::new(file);
    let mut records: HashMap<SessionId, SessionRecord> = HashMap::new();
    let mut session_extras: HashMap<SessionId, SessionPersistenceExtras> = HashMap::new();
    // Only agent_path among the merged persistence extras appears in SQLite.
    for row in prior.sessions.values() {
        if let Some(agent_path) = &row.agent_path {
            session_extras.insert(
                row.session_id,
                SessionPersistenceExtras {
                    agent_path: Some(agent_path.clone()),
                    ..invent_session_persistence_extras()
                },
            );
        }
    }
    let activity = &mut prior.activity;
    let mut deleted = std::mem::take(&mut prior.deleted);
    for line in reader.lines() {
        anyhow::ensure!(!stop.is_cancelled(), "metadata discovery cancelled");
        let line = line.with_context(|| format!("read line from {}", path.display()))?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(line) = parse_rollout_line(&line) else {
            membership = None;
            continue;
        };
        if let Some(scan) = &mut membership {
            scan.observe(&line);
        }
        let Some(session_id) = rollout_line_session_id(&line) else {
            continue;
        };
        let timestamp = rollout_line_timestamp(&line);
        activity
            .entry(session_id)
            .and_modify(|current| *current = (*current).max(timestamp))
            .or_insert(timestamp);
        match line {
            RolloutLine::SessionMeta {
                session: native,
                extras,
                ..
            } => {
                let merged =
                    merge_session_extras(session_extras.get(&session_id), extras.as_deref());
                session_extras.insert(session_id, merged.clone());
                let Ok(mut record) = session_record_from_native(&native, Some(&merged)) else {
                    continue;
                };
                if record.last_activity_at.is_none() {
                    record.last_activity_at = Some(record.created_at);
                }
                records.insert(record.id, record);
            }
            RolloutLine::SessionTitleUpdated {
                timestamp, title, ..
            } => {
                if let Some(record) = records.get_mut(&session_id) {
                    record.title = Some(title);
                    record.title_state =
                        SessionTitleState::Final(SessionTitleFinalSource::ExplicitCreate);
                    record.updated_at = timestamp;
                } else if let Some(row) = prior.sessions.get_mut(&session_id) {
                    row.title = Some(title);
                    row.title_state =
                        SessionTitleState::Final(SessionTitleFinalSource::ExplicitCreate);
                    row.updated_at = timestamp;
                }
            }
            RolloutLine::Internal {
                entry: InternalRecord::SessionDeleted { .. },
                ..
            } => {
                deleted.insert(session_id);
            }
            RolloutLine::Turn { .. }
            | RolloutLine::Item { .. }
            | RolloutLine::Internal { .. }
            | RolloutLine::CompactionSnapshot { .. }
            | RolloutLine::SessionRollback { .. }
            | RolloutLine::WorkspaceCheckpoint { .. }
            | RolloutLine::WorkspaceChange { .. }
            | RolloutLine::WorkspaceRestoreStarted { .. }
            | RolloutLine::WorkspaceRestoreCompleted { .. } => {}
        }
    }

    for session_id in &deleted {
        records.remove(session_id);
    }
    let mut indexed = Vec::with_capacity(records.len());
    for (session_id, record) in records {
        let last_activity_at = activity
            .get(&session_id)
            .copied()
            .or(record.last_activity_at)
            .unwrap_or(record.created_at);
        indexed.push(IndexedJournalSession {
            record,
            last_activity_at,
        });
    }
    indexed.sort_by_key(|entry| entry.record.id.to_string());
    let validated = membership
        .filter(|_| stamp.matches(journal_stamp(path)))
        .map(|scan| (stamp, scan.finish()));
    Ok(RolloutIndexScan {
        validated,
        sessions: indexed,
        deleted,
    })
}
