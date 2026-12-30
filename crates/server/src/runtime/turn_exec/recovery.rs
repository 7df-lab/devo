//! Explicit same-turn recovery; durable history is not evidence of live execution.

mod session;

use devo_protocol::native::rpc_turn::SessionRecoverResult;
use session::RecoveryCommand;
use std::sync::Arc;

use anyhow::{Context, bail, ensure};
use devo_core::durable_execution::{
    ExecutionRecord, ExecutionReplay, RecoveryDisposition, RecoveryState, ToolIntentJournal,
};
use devo_protocol::native::rpc_turn::{
    TurnRecovery, TurnRecoveryReadParams, TurnRecoveryReadResult, TurnResumeParams,
    TurnResumeResult,
};
use sha2::{Digest, Sha256};

use super::super::*;
use super::journal::RolloutToolJournal;
use super::recovery_input::RecoveryInputs;

pub(crate) struct SavedTurn {
    pub(crate) recovery: TurnRecovery,
    turn: crate::turn::RuntimeTurn,
    rollout_path: std::path::PathBuf,
    pub(crate) execution: ExecutionReplay,
}

pub(in crate::runtime) type EphemeralRecoveries =
    std::collections::HashMap<String, ([u8; 32], SessionRecoverResult)>;

pub(in crate::runtime) struct RecoveryAdmission {
    request_hash: [u8; 32],
    result: TurnResumeResult,
}

impl ServerRuntime {
    pub(crate) async fn saved_turn(
        &self,
        session_id: SessionId,
    ) -> anyhow::Result<Option<SavedTurn>> {
        if self.active_turns.has_session(session_id).await {
            return Ok(None);
        }
        // Recovery probes fire while switching sessions; a cold actor is not an
        // error — report no recovery until the session is loaded/resumed.
        let Some(handle) = self.session(session_id).await else {
            return Ok(None);
        };
        let snapshot = handle
            .turn_reservation_snapshot()
            .await
            .context("session unavailable")?;
        let Some(turn) = snapshot.latest_turn else {
            return Ok(None);
        };
        if matches!(
            turn.native.status,
            devo_protocol::native::turn::TurnStatus::Completed
        ) || turn.native.kind == devo_protocol::native::turn::TurnKind::Compaction
            || matches!(
                turn.extras.failure_reason,
                Some(devo_protocol::TurnFailureReason::MaxTurnRequests)
            )
        {
            return Ok(None);
        }
        let Some(path) = handle
            .turn_persistence_snapshot()
            .await
            .and_then(|value| value.rollout_path)
        else {
            return Ok(None);
        };
        let turn_id = turn.turn_id();
        // Forked history retains the source IDs but never its execution.
        if snapshot.summary.fork_from_id.is_some()
            && handle.local_turn_status(turn_id).await.is_none()
        {
            return Ok(None);
        }
        if self.deps.db.recovery_superseded(session_id, turn_id)? {
            return Ok(None);
        }
        let path_for_read = path.clone();
        let store = self.rollout_store();
        let execution = tokio::task::spawn_blocking(move || {
            store.read_execution_replay_for_session(&path_for_read, &turn_id, &session_id)
        })
        .await??;
        if execution
            .recovery
            .as_ref()
            .is_some_and(|state| state.disposition == RecoveryDisposition::Canceled)
        {
            return Ok(None);
        }
        if turn.native.status == devo_protocol::native::turn::TurnStatus::Interrupted
            && execution.recovery.is_none()
            && !self.deps.db.stopped_turn(session_id, turn_id)?
        {
            return Ok(None);
        }
        // A header alone cannot authorize replay of the previous prompt.
        // Without a committed user message the Inbox still owns the input.
        if !execution.has_checkpoint && execution.items.is_empty() {
            let path_for_read = path.clone();
            let has_input = tokio::task::spawn_blocking(move || {
                devo_core::read_canonical_history_for_session(&path_for_read, &session_id).map(
                    |history| {
                        history.items.iter().any(|entry| {
                            entry.turn_id == turn_id
                                && matches!(
                                    entry.item,
                                    devo_protocol::native::item::Item::UserMessage { .. }
                                )
                        })
                    },
                )
            })
            .await??;
            if !has_input {
                return Ok(None);
            }
        }
        let (revision, attempt, reason) = execution.recovery.as_ref().map_or_else(
            || (1, 0, "Execution ended unexpectedly.".to_string()),
            |state| (state.revision, state.attempt, state.reason.clone()),
        );
        Ok(Some(SavedTurn {
            recovery: TurnRecovery {
                turn_id: turn.native.id,
                revision,
                attempt,
                reason,
            },
            turn,
            rollout_path: path,
            execution,
        }))
    }

    pub(crate) async fn turn_recovery(
        &self,
        session_id: SessionId,
    ) -> anyhow::Result<Option<TurnRecovery>> {
        Ok(self
            .saved_turn(session_id)
            .await?
            .map(|saved| saved.recovery))
    }

    pub(crate) async fn handle_turn_recovery_read(
        self: &Arc<Self>,
        id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let result = async {
            let params: TurnRecoveryReadParams = serde_json::from_value(params)?;
            let session_id = params.session_id;
            Ok::<_, anyhow::Error>(TurnRecoveryReadResult {
                recovery: self.turn_recovery(session_id).await?,
            })
        }
        .await;
        match result {
            Ok(result) => {
                serde_json::to_value(SuccessResponse { id, result }).expect("recovery response")
            }
            Err(error) => {
                self.error_response(id, ProtocolErrorCode::InvalidParams, error.to_string())
            }
        }
    }

    async fn recovery_gate(
        &self,
        session_id: SessionId,
    ) -> Arc<tokio::sync::Mutex<EphemeralRecoveries>> {
        Arc::clone(
            self.recovery_gates
                .lock()
                .await
                .entry(session_id)
                .or_default(),
        )
    }

    /// Persist the user's decision even when no cancellation token exists.
    pub(crate) async fn cancel_saved_turn(
        self: &Arc<Self>,
        session_id: SessionId,
        expected_turn_id: Option<TurnId>,
        expected_revision: Option<u64>,
    ) -> anyhow::Result<bool> {
        let gate = self.recovery_gate(session_id).await;
        let _guard = gate.lock().await;
        let Some(saved) = self.saved_turn(session_id).await? else {
            return Ok(false);
        };
        if expected_turn_id.is_some_and(|id| id != saved.turn.turn_id())
            || expected_revision.is_some_and(|revision| revision != saved.recovery.revision)
        {
            return Ok(false);
        }
        self.close_saved_turn(session_id, saved, "Canceled by user.")
            .await?;
        super::spawn_post_turn_scheduling(
            Arc::clone(self),
            session_id,
            /*should_auto_continue_goal*/ false,
        );
        Ok(true)
    }

    async fn close_saved_turn(
        self: &Arc<Self>,
        session_id: SessionId,
        mut saved: SavedTurn,
        reason: &str,
    ) -> anyhow::Result<()> {
        let journal = RolloutToolJournal::new(
            Arc::clone(self),
            saved.rollout_path,
            session_id,
            saved.turn.turn_id(),
        );
        journal
            .commit(ExecutionRecord::Recovery {
                state: RecoveryState {
                    revision: saved.recovery.revision + 1,
                    attempt: saved.recovery.attempt,
                    disposition: RecoveryDisposition::Canceled,
                    reason: reason.into(),
                    idempotency_key: None,
                },
                input: None,
            })
            .await?;
        saved.turn.native.status = devo_protocol::native::turn::TurnStatus::Interrupted;
        saved.turn.native.completed_at = Some(chrono::Utc::now());
        self.persist_runtime_turn_line_deduped(session_id, &saved.turn)
            .await?;
        if let Some(handle) = self.session(session_id).await {
            // A new human admission may have won during the journal append.
            // Never reset a successor's active slot or replace newer history.
            let _guard = handle.lock_state_change().await;
            if !self.active_turns.has_session(session_id).await
                && let Some(current) = handle.turn_reservation_snapshot().await
                && current.active_turn.is_none()
                && current
                    .latest_turn
                    .is_some_and(|turn| turn.turn_id() == saved.turn.turn_id())
            {
                handle
                    .set_runtime_session_idle(Some(saved.turn.clone()))
                    .await;
            }
        }
        self.record_terminal_turn_status(
            saved.turn.turn_id(),
            TerminalTurnSnapshot::from_runtime_turn(&saved.turn),
        )
        .await;
        self.broadcast_notification(
            devo_protocol::native::event::ServerNotification::TurnCompleted {
                turn: Box::new(saved.turn.native.clone()),
            },
        )
        .await;
        self.broadcast_recovery_state(session_id).await;
        Ok(())
    }

    pub(crate) async fn persist_recovery_disposition(
        self: &Arc<Self>,
        session_id: SessionId,
        turn_id: TurnId,
        disposition: RecoveryDisposition,
        reason: &str,
    ) -> anyhow::Result<()> {
        let gate = self.recovery_gate(session_id).await;
        let _guard = gate.lock().await;
        let handle = self
            .session(session_id)
            .await
            .context("session unavailable")?;
        let Some(path) = handle
            .turn_persistence_snapshot()
            .await
            .and_then(|snapshot| snapshot.rollout_path)
        else {
            return Ok(());
        };
        let journal = RolloutToolJournal::new(Arc::clone(self), path, session_id, turn_id);
        let replay = journal.replay().await?;
        let previous = replay.recovery;
        if previous
            .as_ref()
            .is_some_and(|state| state.disposition == RecoveryDisposition::Canceled)
        {
            return Ok(());
        }
        journal
            .commit(ExecutionRecord::Recovery {
                state: RecoveryState {
                    revision: previous.as_ref().map_or(1, |state| state.revision + 1),
                    attempt: previous.as_ref().map_or(0, |state| state.attempt),
                    disposition,
                    reason: reason.into(),
                    idempotency_key: None,
                },
                input: None,
            })
            .await
    }

    pub(crate) async fn handle_turn_resume(
        self: &Arc<Self>,
        connection_id: u64,
        id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let result = async {
            let params: TurnResumeParams = serde_json::from_value(params)?;
            self.resume_saved_turn(connection_id, params).await
        }
        .await;
        match result {
            Ok(result) => {
                serde_json::to_value(SuccessResponse { id, result }).expect("resume response")
            }
            Err(error) => {
                self.error_response(id, ProtocolErrorCode::InvalidParams, error.to_string())
            }
        }
    }

    async fn resume_saved_turn(
        self: &Arc<Self>,
        connection_id: u64,
        params: TurnResumeParams,
    ) -> anyhow::Result<TurnResumeResult> {
        ensure!(
            !params.idempotency_key.trim().is_empty(),
            "idempotency key is required"
        );
        let session_id = params.session_id;
        let gate = self.recovery_gate(session_id).await;
        let _guard = gate.lock().await;
        let generation = self.input_interrupt_generation(session_id);
        let key = (session_id, format!("recovery:{}", params.idempotency_key));
        let request_hash: [u8; 32] = Sha256::digest(serde_json::to_vec(&params)?).into();
        if let Some(admission) = self.recovery_idempotency.lock().await.get(&key) {
            ensure!(
                admission.request_hash == request_hash,
                "idempotency key conflicts with another recovery request"
            );
            return Ok(admission.result.clone());
        }
        let saved = self
            .saved_turn(session_id)
            .await?
            .context("turn is not recoverable or is already running")?;
        ensure!(
            saved.recovery.turn_id == params.expected_turn_id
                && saved.recovery.revision == params.recovery_revision,
            "recovery state changed; refresh the session"
        );
        let handle = self
            .session(session_id)
            .await
            .context("session unavailable")?;
        let snapshot = handle
            .turn_reservation_snapshot()
            .await
            .context("session unavailable")?;
        let turn_config = saved.resolve_config(&snapshot)?;
        let result = self
            .start_recovery(
                connection_id,
                saved,
                turn_config,
                RecoveryCommand {
                    key: params.idempotency_key,
                    request_hash,
                    generation,
                    mode: session::RecoveryMode::Strict,
                },
            )
            .await?;
        self.recovery_idempotency.lock().await.insert(
            key,
            RecoveryAdmission {
                request_hash,
                result: result.clone(),
            },
        );
        Ok(result)
    }

    async fn start_recovery(
        self: &Arc<Self>,
        connection_id: u64,
        saved: SavedTurn,
        turn_config: devo_core::TurnConfig,
        command: RecoveryCommand,
    ) -> anyhow::Result<TurnResumeResult> {
        let session_id = saved.turn.native.session_id;
        let handle = self
            .session(session_id)
            .await
            .context("session unavailable")?;
        // Legacy recovery directives used separate commit points. A
        // crash or Stop between them leaves a staged directive with no
        // accepted command. Match the exact item so retrying the same key
        // cannot authorize both the stale and the replacement directive.
        let mut legacy_inputs = Vec::new();
        for prior in &saved.execution.recovery_inputs {
            if let Some(key) = &prior.receipt_key
                && !self
                    .deps
                    .db
                    .confirmed_recovery_input(session_id, key, prior.item_id)?
            {
                continue;
            }
            legacy_inputs.push(prior.clone());
        }
        // Read delivery evidence before taking the session gate. The generation,
        // turn and supersession checks below discard stale recovery attempts.
        let path = saved.rollout_path.clone();
        let turn_id = saved.turn.turn_id();
        let incorporated_ids = saved.execution.incorporated_input_ids.clone();
        let recovery_inputs = tokio::task::spawn_blocking(move || {
            let history = devo_core::read_canonical_history_for_session(&path, &session_id)?;
            RecoveryInputs::select(turn_id, history, &incorporated_ids, legacy_inputs)
        })
        .await??;
        ensure!(
            !saved.execution.completed || recovery_inputs.is_empty(),
            "completed model response has unincorporated input"
        );
        let mut turn = saved.turn;
        turn.native.status = devo_protocol::native::turn::TurnStatus::InProgress;
        turn.native.completed_at = None;
        turn.native.error = None;
        turn.extras.failure_reason = None;
        turn.extras.stop_reason = None;
        {
            let _admission_guard = handle.lock_state_change().await;
            let snapshot = handle
                .turn_reservation_snapshot()
                .await
                .context("session unavailable")?;
            ensure!(
                self.input_interrupt_generation(session_id) == command.generation
                    && snapshot.active_turn.is_none()
                    && snapshot
                        .latest_turn
                        .as_ref()
                        .map(crate::turn::RuntimeTurn::turn_id)
                        == Some(turn.turn_id())
                    && !self
                        .deps
                        .db
                        .recovery_superseded(session_id, turn.turn_id())?,
                "recovery superseded by another action"
            );
            if !self
                .active_turns
                .try_claim_session(session_id, turn.native.clone())
                .await
            {
                bail!("turn already active");
            }
        }
        let attempt = saved.recovery.attempt + 1;
        let journal = RolloutToolJournal::new(
            Arc::clone(self),
            saved.rollout_path,
            session_id,
            turn.turn_id(),
        );
        let committed = async {
            journal
                .commit(ExecutionRecord::Outcomes {
                    results: saved.execution.interrupted_outcomes(),
                })
                .await?;
            self.persist_runtime_turn_line_deduped(session_id, &turn)
                .await?;
            journal
                .commit(ExecutionRecord::Recovery {
                    state: RecoveryState {
                        revision: saved.recovery.revision + 1,
                        attempt,
                        disposition: RecoveryDisposition::Resuming,
                        reason: "Previous execution ended unexpectedly.".into(),
                        idempotency_key: Some(command.key.clone()),
                    },
                    input: None,
                })
                .await
        }
        .await;
        if let Err(error) = committed {
            self.clear_active_turn_runtime_handles(session_id).await;
            return Err(error);
        }
        let result = TurnResumeResult {
            turn: turn.native.clone(),
            attempt,
        };
        {
            let _admission_guard = handle.lock_state_change().await;
            // A Stop can win while the journal is being written. Never
            // replace its token with a new one or reopen dispatch afterward.
            if self.input_interrupt_generation(session_id) != command.generation
                || self.runtime_active_turn_id(session_id).await != Some(turn.turn_id())
            {
                if self.runtime_active_turn_id(session_id).await == Some(turn.turn_id()) {
                    self.clear_active_turn_runtime_handles(session_id).await;
                    self.record_terminal_turn_status(
                        turn.turn_id(),
                        TerminalTurnSnapshot {
                            status: TurnStatus::Interrupted,
                            stop_reason: None,
                            failure_reason: None,
                        },
                    )
                    .await;
                }
                bail!("recovery interrupted before launch");
            }
            let outcome = SessionRecoverResult::Resumed {
                turn: Box::new(turn.native.clone()),
            };
            if let Err(error) = command.commit(
                &self.deps.db,
                session_id,
                &outcome,
                /*supersedes*/ None,
            ) {
                self.clear_active_turn_runtime_handles(session_id).await;
                return Err(error);
            }
            self.resume_background_input(session_id);
            self.terminal_turn_statuses
                .lock()
                .await
                .retain(|(id, _)| *id != turn.turn_id());
            let has_backlog = handle
                .pending_queue_snapshot()
                .await
                .is_some_and(|s| s.pending_count > 0);
            if has_backlog {
                handle.close_queue_steer(turn.turn_id());
            } else {
                handle.reopen_queue_steer(turn.turn_id());
            }
            handle
                .begin_runtime_turn(turn.clone(), turn_config.clone())
                .await;
            if let Some(snapshot) = handle.spawn_snapshot().await {
                self.register_turn_spawn_snapshot(session_id, turn.turn_id(), Arc::new(snapshot))
                    .await;
            }
            self.register_active_runtime_turn_execution(
                session_id,
                turn.clone(),
                Some(connection_id),
            )
            .await;
        }
        let mut items = saved.execution.items.clone();
        items.extend(saved.execution.interrupted_outcomes());
        let restored = saved
            .execution
            .has_checkpoint
            .then(|| devo_core::history::response_items_to_messages(&items));
        let runtime = Arc::clone(self);
        let running_turn = turn.clone();
        let resumed_id = running_turn.turn_id();
        self.broadcast_recovery_notification(
            session_id,
            devo_protocol::native::event::ServerNotification::TurnResumed {
                turn: Box::new(result.turn.clone()),
                attempt,
            },
        )
        .await;
        drop(
            self.spawn_registered_active_turn_task(session_id, async move {
                let resume_session_id = session_id;
                if let Err(error) = runtime
                    .run_recovered_turn(
                        resume_session_id,
                        running_turn,
                        turn_config,
                        restored,
                        recovery_inputs,
                    )
                    .await
                {
                    tracing::error!(%resume_session_id, %error, "turn recovery failed");
                }
                if command.mode == session::RecoveryMode::BestEffort
                    && let Err(error) = runtime
                        .finish_recovery(resume_session_id, resumed_id, command.generation)
                        .await
                {
                    tracing::warn!(%error, "could not advance inbox after recovery");
                }
                runtime
                    .clear_active_turn_runtime_handles(resume_session_id)
                    .await;
                runtime.broadcast_recovery_state(resume_session_id).await;
                super::spawn_post_turn_scheduling(
                    Arc::clone(&runtime),
                    resume_session_id,
                    /*should_auto_continue_goal*/ true,
                );
            })
            .await,
        );
        Ok(result)
    }

    async fn run_recovered_turn(
        self: &Arc<Self>,
        session_id: SessionId,
        turn: crate::turn::RuntimeTurn,
        turn_config: devo_core::TurnConfig,
        restored: Option<Vec<devo_core::Message>>,
        recovery_inputs: RecoveryInputs,
    ) -> anyhow::Result<()> {
        let handle = self
            .session(session_id)
            .await
            .context("session unavailable")?;
        let mut working = handle
            .checkout_turn_working_set(turn.clone())
            .await
            .context("turn checkout failed")?;
        working.state.core.last_turn_interrupted = false;
        self.register_turn_spawn_snapshot(
            session_id,
            turn.turn_id(),
            Arc::new(working.state.spawn_snapshot()),
        )
        .await;
        self.register_active_stream(session_id, Arc::clone(&working.state.stream))
            .await;
        let (event_tx, event_rx) = tokio::sync::mpsc::channel(super::QUERY_EVENT_CHANNEL_CAPACITY);
        let registry = self.tool_registry_for_actor_state(&working.state);
        let parent = working.state.parent_session_id();
        let event_task = super::spawn_turn_event_stream(
            Arc::clone(self),
            Arc::clone(&working.state.stream),
            session_id,
            turn.clone(),
            registry,
            parent,
            None,
            event_rx,
        );
        let query_outcome = match self
            .install_recovery_inputs(
                &mut working.state,
                turn.turn_id(),
                restored,
                recovery_inputs,
            )
            .await
        {
            Ok(input_mode) => {
                self.run_turn_model_query(super::TurnModelQueryParams {
                    state: &mut working.state,
                    turn_id: turn.turn_id(),
                    turn_config: &turn_config,
                    input: "",
                    input_messages: &[],
                    input_images: &[],
                    input_item_id: None,
                    input_mode,
                    usage_parent_session_id: parent.as_ref().map(|id| *id),
                    event_tx,
                })
                .await
            }
            Err(error) => {
                drop(event_tx);
                super::types::TurnQueryOutcome::from_session(
                    &working.state.core,
                    Err(devo_core::AgentError::Provider(error)),
                )
            }
        };
        let event_summary = event_task.await.ok();
        self.finalize_executed_turn(super::FinalizeTurnParams {
            state: &mut working.state,
            session_id,
            turn,
            query_outcome,
            event_summary,
        })
        .await;
        let inline = working.state.stream.lock().await.turn_inline.take();
        if let Some(inline) = inline {
            inline.merge_into(&mut working.state);
        }
        handle.merge_turn(working).await;
        Ok(())
    }
}

impl SavedTurn {
    fn resolve_config(
        &self,
        snapshot: &session_actor::snapshots::TurnReservationSnapshot,
    ) -> anyhow::Result<devo_core::TurnConfig> {
        let saved_model = self
            .turn
            .model_binding_id()
            .unwrap_or(self.turn.logical_model());
        let saved_selection = self
            .turn
            .native
            .model
            .variant
            .as_ref()
            .map(|variant| format!("{saved_model}/{variant}"))
            .unwrap_or_else(|| saved_model.to_string());
        snapshot.runtime_context.resolve_session_turn_config(
            &snapshot.summary,
            Some(&saved_selection),
            self.turn.reasoning_effort_selection(),
        )
    }
}
