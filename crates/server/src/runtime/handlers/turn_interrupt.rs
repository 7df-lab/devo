use std::sync::Arc;
use std::time::Duration;

use super::super::*;

const TURN_INTERRUPT_TERMINAL_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, PartialEq, Eq)]
enum InterruptIntent {
    PreserveRecovery,
    Abandon,
}

impl ServerRuntime {
    pub(super) async fn stop_live_turn(
        self: &Arc<Self>,
        request_id: serde_json::Value,
        session_id: SessionId,
        turn_id: TurnId,
    ) -> serde_json::Value {
        self.handle_turn_interrupt_translated(
            request_id,
            TurnInterruptParams {
                session_id,
                turn_id,
                reason: Some("Stopped by user.".into()),
            },
            InterruptIntent::PreserveRecovery,
        )
        .await
    }

    pub(crate) async fn interrupt_turn(
        self: &Arc<Self>,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: TurnInterruptParams = match serde_json::from_value(params) {
            Ok(params) => params,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    format!("invalid interrupt params: {error}"),
                );
            }
        };
        self.handle_turn_interrupt_translated(request_id, params, InterruptIntent::Abandon)
            .await
    }

    async fn handle_turn_interrupt_translated(
        self: &Arc<Self>,
        request_id: serde_json::Value,
        params: TurnInterruptParams,
        intent: InterruptIntent,
    ) -> serde_json::Value {
        let session_id = params.session_id;
        let turn_id = params.turn_id;
        let Some(session_handle) = self.session(session_id).await else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };

        // Turns that run on a spawned task finalize themselves when the cancel
        // token fires (`finalize_executed_turn` + `MergeTurn`). Interrupt waits
        // for that terminal status; claiming `active_turn` is only an orphan
        // fallback after the wait times out.
        if self.runtime_active_turn_id(session_id).await != Some(turn_id) {
            if intent == InterruptIntent::PreserveRecovery {
                let status = self
                    .recent_terminal_turn_status(turn_id)
                    .await
                    .map_or(TurnStatus::Interrupted, |terminal| terminal.status);
                return self.turn_interrupt_success(request_id, turn_id, status);
            }
            match self
                .cancel_saved_turn(session_id, Some(turn_id), /*expected_revision*/ None)
                .await
            {
                Ok(true) => {
                    return self.turn_interrupt_success(
                        request_id,
                        turn_id,
                        TurnStatus::Interrupted,
                    );
                }
                Ok(false) => {}
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InternalError,
                        error.to_string(),
                    );
                }
            }
            if let Some(snapshot) = self.recent_terminal_turn_status(turn_id).await {
                return self.turn_interrupt_success(request_id, turn_id, snapshot.status);
            }
            return self.error_response(
                request_id,
                ProtocolErrorCode::TurnNotFound,
                "turn is not active",
            );
        }

        let terminal_rx = self.subscribe_terminal_turn_status(turn_id).await;
        if let Some(snapshot) = self.recent_terminal_turn_status(turn_id).await {
            self.record_terminal_turn_status(turn_id, snapshot.clone())
                .await;
            return self.turn_interrupt_success(request_id, turn_id, snapshot.status);
        }
        // Cancel before mailbox work. All turns run on a spawned task; the
        // cancel token unblocks query, and abort covers stuck tasks. Do not
        // claim `active_turn` until terminal wait times out — claiming while
        // the turn task is still finalizing races with `MergeTurn`.
        // Cancel via a clone rather than `remove`: see the comment in
        // `interrupt_child_runtime_work` for why removing here races with
        // `run_turn_model_query` fetching the same token.
        let cancel_token = self.active_turns.cancel_token(session_id).await;
        if intent == InterruptIntent::Abandon
            && self.runtime_active_turn_id(session_id).await == Some(turn_id)
            && let Err(error) = self
                .persist_recovery_disposition(
                    session_id,
                    turn_id,
                    devo_core::durable_execution::RecoveryDisposition::Canceled,
                    "Turn superseded or canceled.",
                )
                .await
        {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                error.to_string(),
            );
        }
        if self.runtime_active_turn_id(session_id).await == Some(turn_id)
            && let Some(cancel_token) = cancel_token
        {
            cancel_token.cancel();
        }

        // Abort clears pending compact + refine first (deadlock class).
        let native_id = session_handle
            .summary()
            .await
            .map(|summary| summary.native.id)
            .unwrap_or_else(|| session_id);
        crate::runtime::compact_host::clear_pending_compact(&native_id);
        crate::runtime::refine::clear_pending_refine(&native_id);

        self.interrupt_controls(session_id, turn_id).await;

        Arc::clone(self)
            .interrupt_all_child_agents(session_id)
            .await;

        let snapshot = match tokio::time::timeout(TURN_INTERRUPT_TERMINAL_TIMEOUT, terminal_rx)
            .await
        {
            Ok(Ok(snapshot)) => snapshot,
            Ok(Err(_)) | Err(_) => {
                if let Some(snapshot) = self.recent_terminal_turn_status(turn_id).await {
                    snapshot
                } else {
                    // Cooperative cancel timed out: hard-abort, then claim
                    // or recover any leftover active_turn without MergeTurn.
                    // Cancellation was signalled above. A detached handoff must
                    // settle before orphan cleanup can replace its turn.
                    let _delivery = session_handle.inbox_delivery.acquire().await;
                    let admission_guard = session_handle.lock_state_change().await;
                    if self.runtime_active_turn_id(session_id).await != Some(turn_id) {
                        if let Some(snapshot) = self.recent_terminal_turn_status(turn_id).await {
                            return self.turn_interrupt_success(
                                request_id,
                                turn_id,
                                snapshot.status,
                            );
                        }
                        return self.error_response(
                            request_id,
                            ProtocolErrorCode::TurnNotFound,
                            "turn is not active",
                        );
                    }
                    self.active_turns.abort_task(session_id).await;
                    if let Some(snapshot) = self.recent_terminal_turn_status(turn_id).await {
                        snapshot
                    } else if let Some(interrupted_turn) =
                        session_handle.interrupt_active_turn().await.flatten()
                    {
                        if interrupted_turn.native.id != turn_id {
                            return self.error_response(
                                request_id,
                                ProtocolErrorCode::TurnNotFound,
                                "turn does not exist",
                            );
                        }
                        drop(admission_guard);
                        return self
                            .finalize_claimed_interrupted_turn(
                                request_id,
                                &session_handle,
                                session_id,
                                interrupted_turn,
                            )
                            .await;
                    } else if let Some(orphaned) = self
                        .recover_orphaned_manual_compaction_interrupt(
                            &session_handle,
                            session_id,
                            turn_id,
                        )
                        .await
                    {
                        return self.turn_interrupt_success(request_id, turn_id, orphaned.status);
                    } else {
                        return self.error_response(
                            request_id,
                            ProtocolErrorCode::TurnNotFound,
                            "turn is not active",
                        );
                    }
                }
            }
        };

        tracing::info!(
            session_id = %params.session_id,
            turn_id = %params.turn_id,
            status = ?snapshot.status,
            "interrupted turn"
        );

        self.turn_interrupt_success(request_id, turn_id, snapshot.status)
    }

    /// Safety net when interrupt abort raced past a compaction task that already
    /// cleared `active_turn` but never recorded a terminal status.
    pub(crate) async fn recover_orphaned_manual_compaction_interrupt(
        self: &Arc<Self>,
        session_handle: &crate::runtime::session_actor::SessionHandle,
        session_id: SessionId,
        turn_id: TurnId,
    ) -> Option<TerminalTurnSnapshot> {
        let mut interrupted_turn = session_handle
            .turn_reservation_snapshot()
            .await?
            .active_turn?;
        if interrupted_turn.turn_id() != turn_id
            || interrupted_turn.native.kind != devo_protocol::native::turn::TurnKind::Compaction
        {
            return None;
        }
        if let Some(snapshot) = self.recent_terminal_turn_status(turn_id).await {
            return Some(snapshot);
        }

        // Wake any compaction task still holding `state_change_gate` inside
        // `compact_history` so admission can proceed after recovery.
        if let Some(cancel_token) = self.active_turns.cancel_token(session_id).await {
            cancel_token.cancel();
        }
        self.active_turns.abort_task(session_id).await;

        interrupted_turn.native.status = devo_protocol::native::turn::TurnStatus::Interrupted;
        interrupted_turn.native.completed_at = Some(Utc::now());
        session_handle
            .set_runtime_session_idle(Some(interrupted_turn.clone()))
            .await;

        tracing::warn!(
            session_id = %session_id,
            turn_id = %turn_id,
            "recovered orphaned manual compaction interrupt"
        );
        self.broadcast_notification(
            devo_protocol::native::event::ServerNotification::ContextCompactionFailed {
                session_id: interrupted_turn.native.session_id,
                trigger: Some(devo_protocol::native::item::CompactionTrigger::Manual),
                message: "compaction canceled".to_string(),
            },
        )
        .await;
        self.broadcast_notification(
            devo_protocol::native::event::ServerNotification::TurnCompleted {
                turn: Box::new(interrupted_turn.native.clone()),
            },
        )
        .await;
        self.broadcast_notification(
            devo_protocol::native::event::ServerNotification::session_status_changed(
                session_id,
                SessionStatus::Idle,
                /*active_turn_id*/ None,
            ),
        )
        .await;
        let snapshot = TerminalTurnSnapshot::from_runtime_turn(&interrupted_turn);
        self.record_terminal_turn_status(turn_id, snapshot.clone())
            .await;
        self.release_manual_compaction_admission_and_drain(session_id)
            .await;
        Some(snapshot)
    }

    async fn finalize_claimed_interrupted_turn(
        self: &Arc<Self>,
        request_id: serde_json::Value,
        session_handle: &crate::runtime::session_actor::SessionHandle,
        session_id: SessionId,
        interrupted_turn: crate::turn::RuntimeTurn,
    ) -> serde_json::Value {
        self.clear_active_turn_runtime_handles(session_id).await;

        let deferred = session_handle.take_deferred_items().await;
        if let Some((item_id, item_seq, text)) = deferred.assistant
            && !text.trim().is_empty()
        {
            self.complete_native_item(
                interrupted_turn.native.session_id,
                interrupted_turn.native.id,
                item_id,
                item_seq,
                devo_protocol::native::item::Item::AssistantMessage { text: text.clone() },
            )
            .await;
        }
        if let Some((item_id, item_seq, text)) = deferred.reasoning {
            self.complete_native_item(
                interrupted_turn.native.session_id,
                interrupted_turn.native.id,
                item_id,
                item_seq,
                devo_protocol::native::item::Item::Reasoning {
                    text: text.clone(),
                    provider_payload_ref: None,
                },
            )
            .await;
        }
        if let Some(persistence) = session_handle.turn_persistence_snapshot().await
            && persistence.rollout_path.is_some()
            && let Err(error) = self
                .persist_turn_line_deduped(session_id, &interrupted_turn)
                .await
        {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                format!("failed to persist interrupted turn: {error}"),
            );
        }
        tracing::info!(
            session_id = %session_id,
            turn_id = %interrupted_turn.turn_id(),
            status = ?interrupted_turn.native.status,
            "interrupted turn"
        );
        self.finalize_turn_workspace_changes(session_id, &interrupted_turn)
            .await;
        if interrupted_turn.native.kind == devo_protocol::native::turn::TurnKind::Compaction {
            // Manual compact dual-emits compaction lifecycle for existing UI;
            // abort may drop the compaction task before it can emit this itself.
            self.broadcast_notification(
                devo_protocol::native::event::ServerNotification::ContextCompactionFailed {
                    session_id: interrupted_turn.native.session_id,
                    trigger: Some(devo_protocol::native::item::CompactionTrigger::Manual),
                    message: "compaction canceled".to_string(),
                },
            )
            .await;
        }
        self.broadcast_notification(
            devo_protocol::native::event::ServerNotification::TurnCompleted {
                turn: Box::new(interrupted_turn.native.clone()),
            },
        )
        .await;
        self.broadcast_notification(
            devo_protocol::native::event::ServerNotification::session_status_changed(
                session_id,
                SessionStatus::Idle,
                /*active_turn_id*/ None,
            ),
        )
        .await;
        self.record_terminal_turn_status(
            interrupted_turn.turn_id(),
            TerminalTurnSnapshot::from_runtime_turn(&interrupted_turn),
        )
        .await;

        let runtime = Arc::clone(self);
        tokio::spawn(async move {
            runtime.spawn_next_turn_from_queue(session_id).await;
        });

        self.turn_interrupt_success(
            request_id,
            interrupted_turn.turn_id(),
            TurnStatus::Interrupted,
        )
    }

    fn turn_interrupt_success(
        &self,
        request_id: serde_json::Value,
        turn_id: TurnId,
        status: TurnStatus,
    ) -> serde_json::Value {
        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: TurnInterruptResult { turn_id, status },
        })
        .expect("serialize interrupt response")
    }
}
