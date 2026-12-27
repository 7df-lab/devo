//! Explicit same-turn recovery; durable history is not evidence of live execution.

use std::sync::Arc;

use anyhow::{Context, bail, ensure};
use devo_core::durable_execution::{
    ExecutionRecord, ExecutionReplay, RecoveryDisposition, RecoveryInput, RecoveryState,
    ToolIntentJournal,
};
use devo_protocol::native::rpc_turn::{
    TurnRecovery, TurnRecoveryReadParams, TurnRecoveryReadResult, TurnResumeParams,
    TurnResumeResult,
};
use sha2::{Digest, Sha256};

use super::super::*;
use super::journal::RolloutToolJournal;

pub(crate) struct SavedTurn {
    pub(crate) recovery: TurnRecovery,
    turn: crate::turn::RuntimeTurn,
    rollout_path: std::path::PathBuf,
    pub(crate) execution: ExecutionReplay,
}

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
                | devo_protocol::native::turn::TurnStatus::WaitingApproval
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
        {
            return Ok(None);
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

    pub(crate) async fn recovery_gate(&self, session_id: SessionId) -> Arc<tokio::sync::Mutex<()>> {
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

    /// On explicit session resume, let waiting input supersede a turn left
    /// behind by the process. Do not replay that turn or override a live turn,
    /// a pending approval, a provider failure, or an explicit cancellation.
    pub(in crate::runtime) async fn advance_queue_past_crashed_turn(
        self: &Arc<Self>,
        session_id: SessionId,
    ) -> anyhow::Result<()> {
        let gate = self.recovery_gate(session_id).await;
        let _recovery_guard = gate.lock().await;
        let Some(handle) = self.session(session_id).await else {
            return Ok(());
        };
        let _admission_guard = handle.lock_state_change().await;
        let Some(snapshot) = handle.turn_reservation_snapshot().await else {
            return Ok(());
        };
        if snapshot.active_turn.is_some() || snapshot.parent_session_id.is_some() {
            return Ok(());
        }
        {
            use super::super::handlers::queue_steer::{inbox_head_index, requires_queue_review};
            let queue = snapshot
                .pending_turn_queue
                .lock()
                .expect("pending queue mutex poisoned");
            if inbox_head_index(&queue).is_none_or(|index| requires_queue_review(&queue[index])) {
                return Ok(());
            }
        }
        let Some(saved) = self.saved_turn(session_id).await? else {
            return Ok(());
        };
        if saved.turn.native.status == devo_protocol::native::turn::TurnStatus::InProgress
            || saved.execution.recovery.as_ref().is_some_and(|state| {
                state.disposition == RecoveryDisposition::Available
                    && matches!(
                        state.reason.as_str(),
                        super::super::lifecycle::PROCESS_EXITED_DURING_TURN
                            | super::super::lifecycle::PROCESS_LOST_DURING_TURN
                    )
            })
        {
            self.close_saved_turn(
                session_id,
                saved,
                "Continued with waiting input after restart.",
            )
            .await?;
        }
        Ok(())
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
            handle
                .set_runtime_session_idle(Some(saved.turn.clone()))
                .await;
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
        let input = if let Some(input) = params.input.as_deref() {
            Some(
                self.prepare_recovery_input(session_id, &snapshot, input)
                    .await?,
            )
        } else {
            None
        };
        let saved_model = saved
            .turn
            .model_binding_id()
            .unwrap_or(saved.turn.logical_model());
        let saved_selection = saved
            .turn
            .native
            .model
            .variant
            .as_ref()
            .map(|variant| format!("{saved_model}/{variant}"))
            .unwrap_or_else(|| saved_model.to_string());
        let turn_config = snapshot.runtime_context.resolve_session_turn_config(
            &snapshot.summary,
            Some(&saved_selection),
            saved.turn.reasoning_effort_selection(),
        )?;
        let mut turn = saved.turn;
        turn.native.status = devo_protocol::native::turn::TurnStatus::InProgress;
        turn.native.completed_at = None;
        turn.native.error = None;
        turn.extras.failure_reason = None;
        turn.extras.stop_reason = None;
        {
            let _admission_guard = handle.lock_state_change().await;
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
                        idempotency_key: Some(params.idempotency_key.clone()),
                    },
                    input: input.clone(),
                })
                .await
        }
        .await;
        if let Err(error) = committed {
            self.clear_active_turn_runtime_handles(session_id).await;
            return Err(error);
        }
        self.terminal_turn_statuses
            .lock()
            .await
            .retain(|(id, _)| *id != turn.turn_id());
        {
            let _admission_guard = handle.lock_state_change().await;
            // Recovery retains the turn ID, but starts a new execution attempt.
            // Reopen only after durable recovery admission succeeds, alongside
            // publishing the active turn, so queued steering sees both together.
            handle.reopen_queue_steer(turn.turn_id());
            handle
                .begin_runtime_turn(turn.clone(), turn_config.clone())
                .await;
            if let Some(snapshot) = handle.spawn_snapshot().await {
                self.register_turn_spawn_snapshot(session_id, turn.turn_id(), Arc::new(snapshot))
                    .await;
            }
        }
        let mut items = saved.execution.items.clone();
        items.extend(saved.execution.interrupted_outcomes());
        let restored = saved
            .execution
            .has_checkpoint
            .then(|| devo_core::history::response_items_to_messages(&items));
        let mut recovery_inputs = saved.execution.recovery_inputs;
        recovery_inputs.extend(input);
        let runtime = Arc::clone(self);
        let running_turn = turn.clone();
        let result = TurnResumeResult {
            turn: turn.native.clone(),
            attempt,
        };
        self.register_active_runtime_turn_execution(session_id, turn, Some(connection_id))
            .await;
        self.recovery_idempotency.lock().await.insert(
            key,
            RecoveryAdmission {
                request_hash,
                result: result.clone(),
            },
        );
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
        recovery_inputs: Vec<RecoveryInput>,
    ) -> anyhow::Result<()> {
        let handle = self
            .session(session_id)
            .await
            .context("session unavailable")?;
        let mut working = handle
            .checkout_turn_working_set(turn.clone())
            .await
            .context("turn checkout failed")?;
        let restored_checkpoint = restored.is_some();
        if let Some(messages) = restored {
            working.state.core.set_prompt_messages(messages);
        }
        working.state.core.last_turn_interrupted = false;
        let collaboration_mode = working.state.core.collaboration_mode;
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
            collaboration_mode,
            registry,
            parent,
            None,
            event_rx,
        );
        let input_start = working.state.core.prompt_source_messages().len();
        let query_outcome = match self
            .install_recovery_inputs(
                &mut working.state,
                turn.turn_id(),
                restored_checkpoint,
                recovery_inputs,
            )
            .await
        {
            Ok(input_ids) => {
                self.run_turn_model_query(super::TurnModelQueryParams {
                    state: &mut working.state,
                    turn_id: turn.turn_id(),
                    turn_config: &turn_config,
                    input: "",
                    input_messages: &[],
                    input_images: &[],
                    collaboration_mode,
                    input_mode: TurnInputMode::Recovery {
                        input_start,
                        input_ids,
                    },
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
