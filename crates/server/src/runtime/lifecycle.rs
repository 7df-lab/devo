use super::*;
use anyhow::Context;
use std::path::Path;

use devo_protocol::native::item::Item;

use crate::execution::RuntimeSession;
use crate::runtime::session_actor::SessionActorState;

pub(super) const PROCESS_EXITED_DURING_TURN: &str = "Application shut down during this turn.";
pub(super) const PROCESS_LOST_DURING_TURN: &str =
    "Execution was lost while the application was not running.";

impl ServerRuntime {
    /// Replays one rollout file and applies SQLite side effects for a single session.
    pub(crate) async fn hydrate_runtime_session(
        self: &Arc<Self>,
        session_id: SessionId,
        rollout_path: &Path,
    ) -> anyhow::Result<RuntimeSession> {
        if let Some(mut session) = self
            .rollout_store
            .idle_session(rollout_path, session_id, &self.deps)
            .await?
        {
            self.apply_persisted_session_side_effects_with_history(session_id, &mut session, None)
                .await?;
            return Ok(session);
        }
        if let Some((mut session, history)) = self
            .rollout_store
            .projected_runtime(rollout_path, session_id, &self.deps)
            .await?
        {
            self.apply_persisted_session_side_effects_with_history(
                session_id,
                &mut session,
                Some(&history),
            )
            .await?;
            return Ok(session);
        }
        // Share one parsed projection with downstream restore work and Native
        // history pages while the rollout remains unchanged.
        let history = self
            .history_cache
            .load(session_id, rollout_path.to_path_buf())
            .await
            .ok();
        let mut runtime_session = self
            .rollout_store
            .load_session_from_rollout_for_session(
                rollout_path,
                session_id,
                &self.deps,
                history.as_deref(),
            )
            .await?;
        if runtime_session.summary.session_id() != session_id {
            anyhow::bail!(
                "rollout session id mismatch: expected {session_id}, got {}",
                runtime_session.summary.session_id()
            );
        }
        self.apply_persisted_session_side_effects_with_history(
            session_id,
            &mut runtime_session,
            history.as_deref(),
        )
        .await?;
        Ok(runtime_session)
    }

    async fn apply_persisted_session_side_effects(
        self: &Arc<Self>,
        session_id: SessionId,
        runtime_session: &mut RuntimeSession,
    ) -> anyhow::Result<()> {
        let history = match runtime_session.rollout_path.as_ref() {
            Some(path) => devo_core::read_canonical_history_for_session(path, &session_id).ok(),
            None => None,
        };
        self.apply_persisted_session_side_effects_with_history(
            session_id,
            runtime_session,
            history.as_ref(),
        )
        .await
    }

    /// Applies SQLite + journal-derived side effects, reusing a history the
    /// caller already parsed. Deferred projections can omit historical inputs.
    /// Require journal evidence for any pending transfers before publishing.
    async fn apply_persisted_session_side_effects_with_history(
        self: &Arc<Self>,
        session_id: SessionId,
        runtime_session: &mut RuntimeSession,
        history: Option<&devo_core::CanonicalHistory>,
    ) -> anyhow::Result<()> {
        if !runtime_session.summary.ephemeral
            && let Err(err) = self.deps.db.upsert_session(
                &runtime_session.summary,
                runtime_session.rollout_path.as_deref(),
            )
        {
            tracing::warn!(
                session_id = %session_id,
                error = %err,
                "failed to seed restored session metadata to database"
            );
        }

        match self.deps.db.get_stats(&session_id) {
            Ok(Some(stats)) => {
                runtime_session.summary.set_cumulative_usage(
                    stats.total_input_tokens,
                    stats.total_output_tokens,
                    stats.total_tokens,
                    stats.total_cache_creation_tokens,
                    stats.total_cache_read_tokens,
                );
                runtime_session.summary.prompt_token_estimate = stats.prompt_token_estimate;
                if let Ok(mut core) = runtime_session.core_session.try_lock() {
                    core.total_input_tokens = stats.total_input_tokens;
                    core.total_output_tokens = stats.total_output_tokens;
                    core.total_tokens = stats.total_tokens;
                    core.total_cache_creation_tokens = stats.total_cache_creation_tokens;
                    core.total_cache_read_tokens = stats.total_cache_read_tokens;
                    core.prompt_token_estimate = stats.prompt_token_estimate;
                    // Align auto-compact pressure with UI / occupancy tip. Never
                    // inflate `last_turn_tokens` with turn-cumulative DB values —
                    // `last_input_tokens` is latest-query input only.
                    if let Some(occupancy) = stats.last_context_occupancy.as_ref() {
                        core.last_turn_tokens = occupancy.total_tokens as usize;
                    }
                    if stats.last_input_tokens > 0 {
                        core.last_input_tokens = stats.last_input_tokens;
                    }
                }
                if let Some(occupancy) = stats.last_context_occupancy {
                    runtime_session.summary.last_query_total_tokens =
                        occupancy.total_tokens as usize;
                    runtime_session.summary.last_context_occupancy = Some(occupancy);
                }
                tracing::debug!(
                    session_id = %session_id,
                    "restored token stats from database"
                );
            }
            Ok(None) => {
                let stats = crate::db::SessionStats {
                    total_input_tokens: runtime_session.summary.total_input_tokens(),
                    total_output_tokens: runtime_session.summary.total_output_tokens(),
                    total_tokens: runtime_session.summary.total_tokens(),
                    total_cache_creation_tokens: runtime_session
                        .summary
                        .total_cache_creation_tokens(),
                    total_cache_read_tokens: runtime_session.summary.total_cache_read_tokens(),
                    last_input_tokens: 0,
                    turn_count: 0,
                    prompt_token_estimate: runtime_session.summary.prompt_token_estimate,
                    last_context_occupancy: runtime_session.summary.last_context_occupancy.clone(),
                };
                if let Err(err) = self.deps.db.update_stats(&session_id, &stats) {
                    tracing::warn!(
                        session_id = %session_id,
                        error = %err,
                        "failed to persist initial token stats to database"
                    );
                }
            }
            Err(err) => {
                tracing::warn!(
                    session_id = %session_id,
                    error = %err,
                    "failed to load token stats from database"
                );
            }
        }

        // The SQLite stats row is only a cache. Replay every admitted call,
        // including requests persisted before a crashed turn ever finalized.
        let accounting = if runtime_session.deferred_history {
            self.usage_ledger.summary_for_read(session_id)?
        } else {
            self.usage_ledger.load_session(session_id)?;
            self.usage_ledger.loaded_summary(session_id)
        };
        if let Some(usage) = accounting.usage {
            runtime_session.summary.usage = usage.clone();
            let mut core = runtime_session.core_session.lock().await;
            core.total_input_tokens = usage.total.input_tokens as usize;
            core.total_output_tokens = usage.total.output_tokens as usize;
            core.total_tokens = usage.total.total_tokens as usize;
            core.total_cache_creation_tokens = usage.total.cache_creation_input_tokens as usize;
            core.total_cache_read_tokens = usage.total.cache_read_input_tokens as usize;
            if let Some(latest) = accounting.latest {
                // Compaction lowers context without a TurnQuery. Compare durable
                // checkpoint/call order, not equal counters (two requests may
                // report identical usage on opposite sides of a compaction).
                if accounting.after_checkpoint
                    || runtime_session.summary.last_context_occupancy.is_none()
                {
                    runtime_session.summary.last_context_occupancy = None;
                    if let Some(input) = accounting.latest_input {
                        core.last_input_tokens = input as usize;
                    }
                    core.last_turn_tokens = latest.display_total_tokens() as usize;
                }
                runtime_session.summary.last_query_total_tokens =
                    latest.display_total_tokens() as usize;
                runtime_session.summary.last_query_usage = Some(latest);
            }
            let stats = crate::db::SessionStats {
                total_input_tokens: core.total_input_tokens,
                total_output_tokens: core.total_output_tokens,
                total_tokens: core.total_tokens,
                total_cache_creation_tokens: core.total_cache_creation_tokens,
                total_cache_read_tokens: core.total_cache_read_tokens,
                last_input_tokens: core.last_input_tokens,
                turn_count: core.turn_count,
                prompt_token_estimate: core.prompt_token_estimate,
                last_context_occupancy: runtime_session.summary.last_context_occupancy.clone(),
            };
            self.deps.db.update_stats(&session_id, &stats)?;
            for turn in runtime_session.turns_by_id.values_mut() {
                turn.native.usage = Some(self.usage_ledger.turn_usage(session_id, turn.native.id));
            }
        }

        // Restore permission before publishing any live actor. A failed read
        // must not expose a false empty FIFO to a new admission.
        if self.deps.db.inbox_paused(session_id)? {
            self.suspend_background_input(session_id);
        }
        // A page or visible branch cannot establish non-delivery. Read the
        // physical journal including facts preceding rollback or compaction.
        let loaded;
        let history = if (!runtime_session.summary.ephemeral
            && runtime_session.rollout_path.is_some()
            && self.deps.db.inbox_migration_needed(&session_id)?)
            || self
                .deps
                .db
                .count_pending(&session_id, crate::db::QueueType::Turn)?
                > 0
            || self
                .deps
                .db
                .count_pending(&session_id, crate::db::QueueType::Steer)?
                > 0
        {
            let path = runtime_session
                .rollout_path
                .clone()
                .context("missing history for pending transfers")?;
            loaded = tokio::task::spawn_blocking(move || {
                devo_core::read_canonical_history_for_session(&path, &session_id)
            })
            .await??;
            Some(&loaded)
        } else {
            history
        };
        self.deps.db.reconcile_inbox(
            &session_id,
            history,
            history.map_or(&[][..], |h| h.inbox_deliveries.as_slice()),
        )?;
        let waiting = self
            .deps
            .db
            .list_pending(&session_id, crate::db::QueueType::Turn)?;
        if !waiting.is_empty() {
            runtime_session
                .pending_turn_queue
                .lock()
                .expect("pending turn queue mutex poisoned")
                .extend(waiting);
        }

        match self.goal_durable_store.replay_goal_store(session_id).await {
            Ok(Some(mut goal_store)) => {
                if let Some(goal) = goal_store.get()
                    && goal.status == crate::goal::GoalStatus::Active
                {
                    let previous_status = goal.status;
                    match goal_store.set_status(crate::goal::GoalStatus::Paused) {
                        Ok(paused_goal) => {
                            if let Err(error) = self
                                .goal_durable_store
                                .append_status_changed(
                                    &paused_goal,
                                    previous_status,
                                    Some(
                                        "Goal paused because the session was restored without explicit resume."
                                            .to_string(),
                                    ),
                                )
                                .await
                            {
                                tracing::warn!(
                                    session_id = %session_id,
                                    error = %error,
                                    "failed to persist restored goal pause record"
                                );
                            }
                        }
                        Err(error) => {
                            tracing::warn!(
                                session_id = %session_id,
                                error = %error,
                                "failed to pause restored active goal"
                            );
                        }
                    }
                }
                self.goal_stores.lock().await.insert(session_id, goal_store);
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(
                    session_id = %session_id,
                    error = %error,
                    "failed to replay durable goal records"
                );
            }
        }

        if let (Some(history), Some(path)) = (history, runtime_session.rollout_path.as_ref()) {
            for item in super::interaction_items::expired_controls(session_id, &history.items) {
                self.rollout_store.append_canonical_item_at(path, item)?;
            }
        }

        Ok(())
    }

    /// Only cold children with unfinished work or pending controls require
    /// actors to reconcile interrupted work and expire stale controls.
    pub(crate) async fn reconcile_child_sessions(self: &Arc<Self>, root_session_id: SessionId) {
        let Ok(_admission) = self.begin_lifecycle_operation(root_session_id).await else {
            return;
        };
        let mut children = match self.deps.db.direct_agent_ids(root_session_id) {
            Ok(children) => children,
            Err(error) => {
                tracing::warn!(%error, "failed to list child sessions for reconciliation");
                return;
            }
        };
        {
            let sessions = self.sessions.lock().await;
            children.retain(|id| !sessions.contains_key(id));
        }
        if children.is_empty() {
            return;
        }
        let store = self.rollout_store();
        let db = self.deps_db();
        let children_to_scan = children.clone();
        let mut finished = tokio::task::spawn_blocking(move || {
            store.finished_children(root_session_id, &children_to_scan, &db)
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(std::convert::identity)
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "cannot read child roster; falling back to full replay");
            HashMap::new()
        });
        for child_session_id in children {
            if let Some((child, dir)) = finished.remove(&child_session_id) {
                self.restore_child_registry_entry(child, dir.as_deref())
                    .await;
                continue;
            }
            match Arc::clone(self)
                .get_or_load_parent_session(child_session_id)
                .await
            {
                Ok(_handle) => {}
                Err(crate::runtime::session_cache::LoadSessionError::SessionLocked { .. }) => {
                    // Owned by another live Devo process: that process owns
                    // the child's approvals too.
                }
                Err(error) => {
                    tracing::warn!(
                        session_id = %child_session_id,
                        error = %error,
                        "failed to reconcile child session"
                    );
                }
            }
        }
    }

    /// Loads durable sessions from rollout files and installs them into the runtime map.
    /// Used by integration tests and bulk-restore tooling; production startup indexes only.
    pub async fn load_persisted_sessions(self: &Arc<Self>) -> anyhow::Result<()> {
        let sessions = self.rollout_store.load_sessions(&self.deps).await?;
        tracing::info!(session_count = sessions.len(), "loaded persisted sessions");

        for (session_id, mut runtime_session) in sessions {
            // Cross-process lock: a rollout owned by a live Devo process is
            // skipped (its owner holds the authoritative state); bulk restore
            // continues with the rest instead of failing.
            let session_lock = match runtime_session.rollout_path.as_deref() {
                Some(rollout_path) => {
                    match crate::runtime::session_cache::SessionFileLock::acquire(rollout_path) {
                        Ok(lock) => Some(lock),
                        Err(crate::runtime::session_file_lock::SessionLockError::Contention {
                            holder_pid,
                        }) => {
                            tracing::warn!(
                                session_id = %session_id,
                                holder_pid,
                                "skipping session locked by another Devo process during bulk restore"
                            );
                            continue;
                        }
                        Err(error) => {
                            tracing::warn!(
                                session_id = %session_id,
                                %error,
                                "skipping session whose journal lock could not be acquired during bulk restore"
                            );
                            continue;
                        }
                    }
                }
                None => None,
            };
            self.apply_persisted_session_side_effects(session_id, &mut runtime_session)
                .await?;
            if runtime_session.summary.parent_session_id().is_none() {
                self.insert_root_session_actor(runtime_session, session_lock)
                    .await
                    .map_err(|error| anyhow::anyhow!("{error}"))?;
            } else {
                // Same rebuild as the lazy child-hydrate path: bulk restore
                // must also re-link children into their parent's registry.
                self.restore_agent_registry_entry_for_hydrated_child(&runtime_session)
                    .await;
                let mut state = SessionActorState::from_runtime_session(runtime_session);
                state.session_file_lock = session_lock;
                self.insert_session_actor(state).await;
            }
            self.materialize_abandoned_turn_recovery_if_needed(session_id)
                .await?;
        }
        Ok(())
    }

    /// When a hydrated session has an abandoned non-terminal turn and no live
    /// registry owner, persist `RecoveryDisposition::Available` once so resume
    /// and `turn/recovery/read` agree for crash-kill (not only graceful shutdown).
    pub(crate) async fn materialize_abandoned_turn_recovery_if_needed(
        self: &Arc<Self>,
        session_id: SessionId,
    ) -> anyhow::Result<()> {
        // One replay read serves both the disposition computation (inside
        // `saved_turn`) and the has-Recovery-record check — re-reading the
        // journal here doubled the parse cost of every hydrate.
        let Some(saved) = self.saved_turn(session_id).await? else {
            return Ok(());
        };
        if saved.execution.recovery.is_some() {
            return Ok(());
        }
        self.persist_recovery_disposition(
            session_id,
            saved.recovery.turn_id,
            devo_core::durable_execution::RecoveryDisposition::Available,
            PROCESS_LOST_DURING_TURN,
        )
        .await?;
        self.broadcast_recovery_state(session_id).await;
        Ok(())
    }

    /// Rebuilds the SQLite session index from rollout SessionMeta headers.
    pub fn refresh_session_index(&self) -> anyhow::Result<()> {
        self.rollout_store.index_rollout_metadata(&self.deps.db)
    }

    /// Backfills rollout metadata into SQLite only when legacy rows lack index fields.
    pub fn backfill_session_index_if_required(&self) -> anyhow::Result<bool> {
        if !self.deps.db.session_index_backfill_required()? {
            return Ok(false);
        }
        self.rollout_store.index_rollout_metadata(&self.deps.db)?;
        Ok(true)
    }

    /// Completes deferred (in-progress) items for all active turns and
    /// persists interrupted turn records. Called on graceful shutdown.
    pub async fn shutdown(self: &Arc<Self>) {
        self.schedule_wake_cancel.cancel();
        // Wait for an already admitted durable dispatch before snapshotting sessions.
        let schedule_drain = self.schedule_store.lock_dispatch().await;
        drop(schedule_drain);
        self.command_exec_manager.terminate_all().await;
        let session_handles = self.list_session_handles().await;

        for session_handle in session_handles {
            let session_id = session_handle.id();

            self.run_session_hook(
                session_id,
                devo_core::HookEvent::SessionEnd,
                serde_json::Map::from_iter([("reason".to_string(), serde_json::json!("other"))]),
            )
            .await;

            let Some(snapshot) = session_handle.take_shutdown_deferred_snapshot().await else {
                continue;
            };
            let Some(legacy_turn_id) = snapshot.active_turn_id else {
                continue;
            };
            let turn_id = legacy_turn_id;

            // Stop the live turn writer before appending recovery / terminal
            // rollout lines. Otherwise a concurrent journal append can leave a
            // truncated JSONL row that is no longer the final line once
            // shutdown facts are written, and restart hydration fails closed.
            self.signal_active_turn_interrupt(session_id).await;
            self.active_turns.abort_task(session_id).await;
            // In-flight spawn_blocking appends are not cancelled by abort; yield
            // so they can finish under the rollout file lock before we write.
            tokio::task::yield_now().await;

            if let Err(error) = self
                .persist_recovery_disposition(
                    session_id,
                    turn_id,
                    devo_core::durable_execution::RecoveryDisposition::Available,
                    PROCESS_EXITED_DURING_TURN,
                )
                .await
            {
                tracing::warn!(%session_id, %error, "failed to save turn recovery state");
            }

            self.interrupt_controls(session_id, turn_id).await;

            let active_turn = snapshot.active_turn.clone();
            let native_session_id = if let Some(turn) = active_turn.as_ref() {
                turn.native.session_id
            } else if let Some(summary) = session_handle.summary().await {
                summary.native.id
            } else {
                // boundary: legacy session id when summary unavailable
                session_id
            };
            let native_turn_id = active_turn
                .as_ref()
                .map(|turn| turn.native.id)
                .unwrap_or_else(|| {
                    // boundary: shutdown snapshot legacy turn id without RuntimeTurn
                    turn_id
                });
            if let Some((item_id, item_seq, text)) = snapshot.deferred_assistant
                && !text.trim().is_empty()
            {
                self.complete_native_item(
                    native_session_id,
                    native_turn_id,
                    item_id,
                    item_seq,
                    Item::AssistantMessage { text: text.clone() },
                )
                .await;
            }
            if let Some((item_id, item_seq, text)) = snapshot.deferred_reasoning {
                self.complete_native_item(
                    native_session_id,
                    native_turn_id,
                    item_id,
                    item_seq,
                    Item::Reasoning {
                        text: text.clone(),
                        provider_payload_ref: None,
                    },
                )
                .await;
            }

            let Some(interrupted_turn) = session_handle.interrupt_active_turn().await.flatten()
            else {
                continue;
            };
            if interrupted_turn.turn_id() != turn_id {
                continue;
            }

            if snapshot.rollout_path.is_some()
                && let Err(error) = self
                    .persist_turn_line_deduped(session_id, &interrupted_turn)
                    .await
            {
                tracing::warn!(
                    session_id = %session_id,
                    error = %error,
                    "failed to persist interrupted turn on shutdown"
                );
            }

            tracing::info!(
                session_id = %session_id,
                turn_id = %interrupted_turn.turn_id(),
                "completed deferred items and interrupted turn on shutdown"
            );
        }

        let session_ids: Vec<SessionId> = self
            .list_session_handles()
            .await
            .into_iter()
            .map(|handle| handle.id())
            .collect();
        for session_id in session_ids {
            if let Some(handle) = self.sessions.lock().await.get(&session_id).cloned() {
                handle.shutdown().await;
            }
            self.remove_session_actor(session_id).await;
        }
    }
}
