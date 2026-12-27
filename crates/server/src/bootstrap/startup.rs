//! Prioritize an explicit CLI resume. Other journals are independent background
//! work. Only session discovery and scheduled jobs require the complete index.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Result;
use devo_core::SessionId;
use tokio_util::sync::CancellationToken;

use crate::ServerRuntime;
use crate::db::Database;
use crate::persistence::{MetadataPass, RolloutStore};

pub(super) enum Discovery {
    Targeted(PathBuf),
    Complete(Vec<PathBuf>),
}

fn project(store: &RolloutStore, path: &Path) {
    if let Err(error) = store.ensure_projection(path) {
        tracing::warn!(rollout_path = %path.display(), %error, "journal projection unavailable; retaining JSONL fallback");
    }
}

impl Discovery {
    pub(super) fn prepare(
        store: &RolloutStore,
        db: &Database,
        resume: Option<SessionId>,
    ) -> Result<Self> {
        if let Some(id) = resume {
            match store.index_resume_target(db, id) {
                Ok(Some(path)) => {
                    project(store, &path);
                    return Ok(Self::Targeted(path));
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(%id, %error, "resume lookup failed; discovering journals")
                }
            }
        }
        // Ad hoc clients may immediately open any session. If the CLI hint
        // was absent or stale, preserve full discovery before serving them.
        let paths = store.rollout_paths()?;
        store.index_rollout_paths(db, &paths, MetadataPass::Startup(&CancellationToken::new()))?;
        if let Some(id) = resume
            && let Some(path) = db.get_session_index(&id)?.and_then(|row| row.rollout_path)
        {
            project(store, &path);
        }
        Ok(Self::Complete(paths))
    }

    pub(super) fn start_background(
        self,
        runtime: Arc<ServerRuntime>,
        stop: CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        tokio::task::spawn_blocking(move || {
            // Release discovery waiters on cancellation or an I/O error too.
            let ready = runtime.session_index_ready.clone().drop_guard();
            let store = runtime.rollout_store();
            let db = runtime.deps_db();
            let (paths, priority) = match self {
                Self::Complete(paths) => (paths, None),
                Self::Targeted(target) => match store.rollout_paths().and_then(|paths| {
                    store.index_rollout_paths(&db, &paths, MetadataPass::Startup(&stop))?;
                    Ok(paths)
                }) {
                    Ok(paths) => (paths, Some(target)),
                    Err(error) => {
                        tracing::warn!(%error, "metadata discovery failed; schedule dispatch deferred");
                        return;
                    }
                },
            };
            if stop.is_cancelled() {
                return;
            }
            // Never retire a job against a partial index. Migration and
            // delivery-log repair are not prerequisites for the scheduler.
            drop(ready);
            runtime.start_schedule_wake_loop();
            drop(runtime);
            for path in &paths {
                if stop.is_cancelled() {
                    return;
                }
                // Repair delivery and build the projection one file at a
                // time. Do not let a large migration starve crash recovery.
                match crate::event_reconcile::reconcile_event_log(
                    std::slice::from_ref(path),
                    &db,
                    &stop,
                ) {
                    Ok(stats) if stats.rows_inserted > 0 || stats.files_damaged > 0 => {
                        tracing::info!(
                            rows_inserted = stats.rows_inserted,
                            files_damaged = stats.files_damaged,
                            "event_log reconciliation completed"
                        );
                    }
                    Ok(_) => {}
                    Err(error) => tracing::warn!(%error, "event_log reconciliation failed"),
                }
                if stop.is_cancelled() {
                    return;
                }
                if let Err(error) = store.ensure_projection_until(path, &stop) {
                    if !stop.is_cancelled() {
                        tracing::warn!(rollout_path=%path.display(), %error, "journal migration deferred");
                    }
                    continue;
                }
                // The foreground restore already prepares the requested
                // journal. Avoid competing with it for the same transaction.
                if priority.as_ref() != Some(path) {
                    store.prepare_journal_histories(path, &stop);
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
