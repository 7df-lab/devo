use std::sync::Arc;

use anyhow::Context;
use chrono::Utc;
use devo_protocol::native::ids::SessionId;

use super::super::handlers::queue_steer::{inbox_head_index, requires_queue_review};
use super::super::*;
use super::types::{ExecuteTurnRequest, QueuedTurnInput};

/// Whether a queued-input drain may pop while a turn is still active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::runtime) enum QueueDrainPolicy {
    /// Pop regardless of active-turn state (post-turn chain, interrupt
    /// recovery): the caller knows the turn is winding down.
    Always,
    /// Pop only when no turn is active, so a race-recovery kick can never
    /// double-admit a turn.
    OnlyWhenIdle,
    /// Only the successful SubagentStart hook may launch the initial assignment.
    InitialAssignment(devo_protocol::ItemId),
}

impl ServerRuntime {
    /// Pop the first queued input and start a new turn in a background task.
    /// Used from the interrupt handler where the calling function must return
    /// its response immediately.
    pub(in crate::runtime) async fn spawn_next_turn_from_queue(
        self: &Arc<Self>,
        session_id: SessionId,
    ) -> bool {
        self.spawn_next_turn_from_queue_with_policy(session_id, QueueDrainPolicy::Always)
            .await
    }

    /// Starts a queued turn only when the session is idle. Gate-free busy
    /// enqueues (`handle_turn_start_with_queue_policy`) can race the
    /// post-turn drain: if the active turn ended between the pusher's
    /// snapshot and the enqueue and the followup chain already found an
    /// empty queue, this kick is what keeps the entry from stranding.
    pub(in crate::runtime) async fn drain_queue_if_idle(self: &Arc<Self>, session_id: SessionId) {
        let Some(reservation) = self.session_turn_reservation_snapshot(session_id).await else {
            return;
        };
        if reservation.active_turn.is_some()
            || inbox_head_index(
                &reservation
                    .pending_turn_queue
                    .lock()
                    .expect("pending queue mutex poisoned"),
            )
            .is_none()
        {
            return;
        }
        self.spawn_next_turn_from_queue_with_policy(session_id, QueueDrainPolicy::OnlyWhenIdle)
            .await;
    }

    pub(in crate::runtime) async fn spawn_next_turn_from_queue_with_policy(
        self: &Arc<Self>,
        session_id: SessionId,
        policy: QueueDrainPolicy,
    ) -> bool {
        let Some(session_handle) = self.session(session_id).await else {
            return false;
        };
        let state_change_guard = session_handle.lock_state_change().await;
        // A newer turn (for example a message-edit replacement) may have won
        // admission since the old turn released its runtime handles. Never
        // drain or overwrite that execution, even for an Always-policy kick.
        if self.queue_drain_blocked(session_id).await {
            return false;
        }
        let Ok(permit) = Arc::clone(&session_handle.inbox_delivery).try_acquire_owned() else {
            return false;
        };
        let (queued, turn, turn_config) = loop {
            if self.inbox_dispatch_suspended(session_id).await {
                return false;
            }
            if !matches!(policy, QueueDrainPolicy::InitialAssignment(_))
                && self
                    .dispatch_inbox_session_command_head(session_id, &session_handle)
                    .await
            {
                return true;
            }
            match self.consume_goal_inbox_head(session_id).await {
                Ok(Some(true)) => return true,
                Ok(Some(false)) => continue,
                Ok(None) => {}
                Err(()) => return false,
            }
            let Some(queued) = self.pop_next_queued_turn_input(session_id, policy).await else {
                return false;
            };
            match self.prepare_queued_turn_start(session_id, &queued).await {
                Ok(Some((turn, config))) => break (queued, turn, config),
                Ok(None) => {}
                Err(error) => {
                    tracing::error!(%session_id,%error,"failed to settle rejected input");
                    if let Some(reservation) = session_handle.turn_reservation_snapshot().await {
                        reservation
                            .pending_turn_queue
                            .lock()
                            .expect("queue poisoned")
                            .push_front(queued.original);
                    }
                    return false;
                }
            }
            // A known invalid binding is rejected before any execution; continue.
            if matches!(policy, QueueDrainPolicy::InitialAssignment(_)) {
                return false;
            }
        };
        if let Some((parent_session_id, parent_turn_id)) = queued.subagent_usage_owner {
            self.register_subagent_usage_owner(parent_session_id, session_id, parent_turn_id)
                .await;
        }
        if let Err(error) = self
            .activate_queued_turn(session_id, &turn, &turn_config, &queued.display_input)
            .await
        {
            tracing::error!(%session_id, %error, "failed to persist queued turn start");
            if let Some(reservation) = session_handle.turn_reservation_snapshot().await {
                reservation
                    .pending_turn_queue
                    .lock()
                    .expect("queue poisoned")
                    .push_front(queued.original);
            }
            session_handle
                .clear_active_turn_if_matches(turn.turn_id())
                .await;
            return false;
        }
        let Some(reservation) = session_handle.turn_reservation_snapshot().await else {
            return false;
        };
        let epoch = session_handle
            .human_admissions
            .load(std::sync::atomic::Ordering::Relaxed);
        drop(state_change_guard);
        if !reservation.ephemeral
            && let Err(error) = self.persist_turn_line_deduped(session_id, &turn).await
        {
            let gate = session_handle.lock_state_change().await;
            tracing::error!(%session_id,%error,"queued turn header failed");
            let id = queued.original.id;
            reservation
                .pending_turn_queue
                .lock()
                .expect("queue poisoned")
                .push_front(queued.original);
            self.release_failed_header(&session_handle, &turn).await;
            drop(permit);
            drop(gate);
            self.broadcast_queue_updated(
                session_id,
                devo_protocol::native::queue::QueueChange::Updated,
                id,
                None,
            )
            .await;
            if epoch
                != session_handle
                    .human_admissions
                    .load(std::sync::atomic::Ordering::Relaxed)
            {
                self.spawn_inbox_drain(session_id);
            }
            return false;
        }
        let input_item_id = Some(queued.original.id);
        let transfer = super::super::inbox_delivery::InboxTransfer {
            reservation,
            permit,
            turn_id: turn.turn_id(),
            item: queued.original,
            message: queued.user_message,
        };
        if let Err(error) = self.materialize_inbox_input(transfer).await {
            self.fail_inbox_start(session_id, &turn, error, epoch).await;
            return false;
        }
        self.launch_materialized_turn(
            &session_handle,
            ExecuteTurnRequest {
                session_id,
                turn,
                turn_config,
                input: queued.input_text,
                input_messages: queued.input_messages,
                input_images: queued.input_images,
                input_item_id,
                input_mode: queued.host_origin.map_or(
                    TurnInputMode::VisibleUserMessage,
                    TurnInputMode::HostMessage,
                ),
            },
        )
        .await;
        true
    }

    /// Check while holding the session's admission gate. A scheduler may have
    /// been spawned by an earlier turn before a later turn became recoverable.
    async fn queue_drain_blocked(&self, session_id: SessionId) -> bool {
        if self.runtime_active_turn_id(session_id).await.is_some() {
            return true;
        }
        match self.turn_recovery(session_id).await {
            Ok(recovery) => recovery.is_some(),
            Err(error) => {
                tracing::warn!(%session_id, %error, "queue drain could not check turn recovery");
                true
            }
        }
    }

    async fn pop_next_queued_turn_input(
        self: &Arc<Self>,
        session_id: SessionId,
        policy: QueueDrainPolicy,
    ) -> Option<QueuedTurnInput> {
        let session_handle = self.sessions.lock().await.get(&session_id).cloned()?;
        let reservation = session_handle.turn_reservation_snapshot().await?;
        let require_idle_session = !matches!(policy, QueueDrainPolicy::Always);
        if require_idle_session && reservation.active_turn.is_some() {
            return None;
        }
        if let Some(parent) = reservation.parent_session_id
            && let Some(agent) = self
                .agent_registries
                .lock()
                .await
                .get(&parent)
                .and_then(|registry| registry.get(&session_id))
            && (agent.close_requested
                || (agent.status == SubagentStatus::Spawning)
                    != matches!(policy, QueueDrainPolicy::InitialAssignment(_)))
        {
            return None;
        }
        let turn_id = TurnId::new();
        let original = {
            let queue = reservation
                .pending_turn_queue
                .lock()
                .expect("pending queue mutex poisoned");
            let item = queue[inbox_head_index(&queue)?].clone();
            if let QueueDrainPolicy::InitialAssignment(id) = policy
                && item.id != id
            {
                return None;
            }
            if requires_queue_review(&item)
                || super::super::inbox_session_command::InboxSessionCommand::from_item(&item)
                    .is_some()
            {
                return None;
            }
            item
        };
        let popped = session_handle
            .pop_queued_turn_input(require_idle_session)
            .await
            .flatten()?;
        debug_assert_eq!(popped.queued_input_id, original.id);
        Some(QueuedTurnInput {
            turn_id,
            original,

            user_message: devo_protocol::native::item::Item::UserMessage {
                origin: popped.host_origin.clone(),
                client_user_message_id: popped.client_user_message_id,
                content: popped.content,
                entry: devo_protocol::native::item::UserMessageEntry::Queue,
            },
            host_origin: popped.host_origin,
            display_input: popped.display_input,
            input_text: popped.input_text,
            input_messages: popped.input_messages,
            input_images: popped.input_images,
            model_selection: popped.model_selection,
            subagent_usage_owner: popped.subagent_usage_owner,
        })
    }

    async fn prepare_queued_turn_start(
        self: &Arc<Self>,
        session_id: SessionId,
        queued: &QueuedTurnInput,
    ) -> anyhow::Result<Option<(crate::turn::RuntimeTurn, devo_core::TurnConfig)>> {
        let session_handle = self.session(session_id).await.context("missing session")?;
        let reservation = session_handle
            .turn_reservation_snapshot()
            .await
            .context("session unavailable")?;
        let model_override = queued
            .model_selection
            .as_deref()
            .or_else(|| session_model_selection(&reservation.summary));
        let turn_config = match reservation.runtime_context.resolve_session_turn_config(
            &reservation.summary,
            model_override,
            reservation.summary.settings.reasoning_effort.clone(),
        ) {
            Ok(config) => config,
            Err(error) => {
                if !reservation.ephemeral {
                    anyhow::ensure!(
                        self.deps.db.remove_pending_by_id(
                            &session_id,
                            crate::db::QueueType::Turn,
                            &queued.original.id
                        )?,
                        "missing rejected waiter"
                    );
                }
                let message = format!("Queued child turn could not start: {error}");
                if let Some(parent) = reservation.summary.parent_session_id() {
                    let event_id = format!("agent:{session_id}:queued:{}", queued.original.id);
                    self.publish_background_completion(
                        parent,
                        event_id.clone(),
                        super::super::host_messages::HostMessage::agent(
                            session_id,
                            event_id,
                            message.clone(),
                        ),
                    );
                    self.set_agent_status(parent, session_id, SubagentStatus::Failed)
                        .await;
                    self.record_subagent_status_event_with_text(
                        parent,
                        session_id,
                        SubagentStatus::Failed,
                        TurnId::new(),
                        Some(message),
                    )
                    .await;
                }
                self.broadcast_queue_updated(
                    session_id,
                    devo_protocol::native::queue::QueueChange::Removed,
                    queued.original.id,
                    None,
                )
                .await;
                return Ok(None);
            }
        };
        let resolved_request = turn_config
            .model
            .resolve_reasoning_effort_selection(turn_config.reasoning_effort_selection.as_deref());
        let request_model = turn_config.provider_request_model(&resolved_request.request_model);
        let sequence = reservation
            .latest_turn
            .as_ref()
            .map_or(1, |turn| turn.native.sequence + 1);
        let now = Utc::now();
        let native_turn_id = queued.turn_id;
        let native_session_id = reservation.summary.native.id;
        let native = devo_protocol::native::turn::Turn {
            id: native_turn_id,
            session_id: native_session_id,
            sequence,
            status: devo_protocol::native::turn::TurnStatus::InProgress,
            kind: devo_protocol::native::turn::TurnKind::Regular,
            model: devo_protocol::native::model::ModelBinding {
                provider: turn_config
                    .model_binding_id
                    .clone()
                    .unwrap_or_else(|| "unknown".to_string()),
                model: request_model,
                variant: turn_config.variant.clone(),
                reasoning_effort: turn_config
                    .reasoning_effort_selection
                    .as_deref()
                    .and_then(|selection| selection.parse().ok())
                    .or(resolved_request.effective_reasoning_effort),
            },
            started_at: now,
            completed_at: None,
            usage: None,
            error: None,
        };
        let turn = crate::turn::RuntimeTurn::new(
            native,
            crate::turn::RuntimeTurnExtras {
                request_thinking: resolved_request.request_thinking.clone(),
                stop_reason: None,
                failure_reason: None,
            },
        );
        Ok(Some((turn, turn_config)))
    }

    async fn activate_queued_turn(
        self: &Arc<Self>,
        session_id: SessionId,
        turn: &crate::turn::RuntimeTurn,
        turn_config: &devo_core::TurnConfig,
        display_input: &str,
    ) -> anyhow::Result<()> {
        if let Some(session_handle) = self.session(session_id).await {
            session_handle
                .activate_runtime_queued_turn(turn.clone(), turn_config.clone())
                .await;
            if let Some(spawn) = session_handle.spawn_snapshot().await {
                self.register_turn_spawn_snapshot(session_id, turn.turn_id(), Arc::new(spawn))
                    .await;
            }
            self.register_active_runtime_turn_execution(
                session_id,
                turn.clone(),
                /*connection_id*/ None,
            )
            .await;
            self.add_active_turn_user_text(session_id, turn.turn_id(), display_input.to_string())
                .await;
            if let Some((parent, _)) = self.child_parent_and_path(session_id).await {
                self.active_turns
                    .copy_connection_from_parent(session_id, parent)
                    .await;
                self.set_agent_status(parent, session_id, SubagentStatus::Running)
                    .await;
            }
        } else {
            anyhow::bail!("session disappeared before queued turn activation");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
