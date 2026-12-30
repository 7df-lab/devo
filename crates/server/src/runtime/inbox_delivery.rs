//! Only the session's delivery permit can take the live FIFO head. SQLite
//! keeps it waiting until the compound journal fact is durable. An interrupted
//! caller cannot drop the task between those commits.
use super::handlers::queue_steer::inbox_head_index;
use super::session_actor::snapshots::TurnReservationSnapshot;
use super::*;
use crate::persisted_native_item::{PersistedNativeItem, history_entry_from_native_item};
use anyhow::Context;
use devo_core::durable_execution::RecoveryInput;
use devo_protocol::native::host_message::HostMessageDelivery;
use devo_protocol::native::item::{Item, ItemState, UserInput, UserMessageEntry};
use devo_protocol::native::queue::QueueChange;
use devo_protocol::native::wire_projector::typed_item_envelope;
use devo_protocol::{PendingInputItem, PendingInputKind};
use tokio::sync::OwnedSemaphorePermit;

pub(super) struct InboxTransfer {
    pub permit: OwnedSemaphorePermit,
    pub reservation: TurnReservationSnapshot,
    pub turn_id: TurnId,
    pub item: PendingInputItem,
    pub message: Item,
}

impl ServerRuntime {
    pub(super) async fn deliver_inbox_steers(
        self: &Arc<Self>,
        session_id: SessionId,
        turn_id: TurnId,
    ) -> anyhow::Result<()> {
        let handle = self.session(session_id).await.context("missing session")?;
        // Limit this boundary to the initial prefix, even under continuous ingress.
        let mut remaining = None;
        loop {
            let gate = handle.lock_state_change().await;
            let Ok(permit) = Arc::clone(&handle.inbox_delivery).try_acquire_owned() else {
                return Ok(());
            };
            let reservation = self
                .session_turn_reservation_snapshot(session_id)
                .await
                .context("missing session")?;
            if reservation
                .active_turn
                .as_ref()
                .is_none_or(|turn| turn.turn_id() != turn_id)
                || handle.queue_steer_closed(turn_id)
                || self.background_input_suspended(session_id)
                || self
                    .active_turns
                    .cancel_token(session_id)
                    .await
                    .is_some_and(|token| token.is_cancelled())
            {
                return Ok(());
            }
            let (item, content) = {
                let mut queue = reservation
                    .pending_turn_queue
                    .lock()
                    .expect("pending queue poisoned");
                let count = remaining.get_or_insert(queue.len());
                let Some(index) = inbox_head_index(&queue) else {
                    return Ok(());
                };
                let item = &queue[index];
                if *count == 0
                    || item.delivery() != HostMessageDelivery::Steer
                    || (item.host_message_origin().is_some()
                        && reservation.max_turns.is_some_and(|limit| {
                            reservation
                                .active_turn
                                .as_ref()
                                .is_some_and(|turn| turn.native.sequence >= limit)
                        }))
                    || super::inbox_session_command::InboxSessionCommand::from_item(item).is_some()
                {
                    return Ok(());
                }
                let content = match &item.kind {
                    PendingInputKind::UserText { text } => {
                        vec![UserInput::Text { text: text.clone() }]
                    }
                    PendingInputKind::UserInput { input, .. } => input.clone(),
                    PendingInputKind::ToolCallBlockedByHook { .. }
                    | PendingInputKind::BudgetLimitSteering => return Ok(()),
                };
                *count -= 1;
                (queue.remove(index).expect("head checked"), content)
            };
            let message = Item::UserMessage {
                origin: item.host_message_origin(),
                client_user_message_id: item.client_user_message_id().map(str::to_owned),
                content,
                entry: UserMessageEntry::Steer,
            };
            drop(gate);
            self.materialize_inbox_input(InboxTransfer {
                permit,
                reservation,
                turn_id,
                item,
                message,
            })
            .await?;
        }
    }

    pub(super) async fn materialize_inbox_input(
        self: &Arc<Self>,
        transfer: InboxTransfer,
    ) -> anyhow::Result<()> {
        let runtime = Arc::clone(self);
        tokio::spawn(async move {
            let InboxTransfer {
                permit,
                reservation,
                turn_id,
                item,
                message,
            } = transfer;
            let session_id = reservation.summary.session_id();
            let id = item.id;
            let Item::UserMessage { content, entry, .. } = &message else {
                unreachable!("ordinary inbox transfer")
            };
            let entry = *entry;
            let (prompt_text, prompt_messages, prompt_images) = match &item.kind {
                PendingInputKind::UserInput {
                    prompt_text,
                    prompt_messages,
                    prompt_images,
                    ..
                } => (
                    prompt_text.clone(),
                    prompt_messages.clone(),
                    prompt_images.clone(),
                ),
                PendingInputKind::UserText { text } => (text.clone(), vec![], vec![]),
                PendingInputKind::ToolCallBlockedByHook { .. }
                | PendingInputKind::BudgetLimitSteering => {
                    unreachable!("transient input cannot be delivered")
                }
            };
            let prompt_text = item.host_message_origin().map_or_else(
                || prompt_text.clone(),
                |o| devo_core::render_host_message(&o, &prompt_text),
            );
            let input = RecoveryInput {
                receipt_key: None,
                item_id: id,
                content: content.clone(),
                prompt_text,
                prompt_messages,
                prompt_images,
            };
            let result = runtime
                .commit_inbox_input(&reservation, turn_id, &item, &message, input)
                .await;
            let (seq, settled) = match result {
                Ok(commit) => commit,
                Err(error) => {
                    if error.is::<crate::persistence::UncertainAppend>()
                        || error.is::<tokio::task::JoinError>()
                    {
                        // No evidence of absence. Only a fresh strict journal
                        // read can safely reopen this FIFO.
                        permit.semaphore().close();
                    } else {
                        reservation
                            .pending_turn_queue
                            .lock()
                            .expect("pending queue poisoned")
                            .push_front(item);
                        let change = if entry == UserMessageEntry::TurnStart {
                            QueueChange::Added
                        } else {
                            QueueChange::Updated
                        };
                        runtime
                            .broadcast_queue_updated(session_id, change, id, None)
                            .await;
                    }
                    return Err(error);
                }
            };
            if entry == UserMessageEntry::Steer {
                reservation
                    .steer_input_queue
                    .lock()
                    .expect("steer queue poisoned")
                    .push_back(item);
            }
            runtime
                .emit_native_item_started(session_id, turn_id, id, Some(seq), message.clone())
                .await;
            runtime
                .emit_native_item_completed(session_id, turn_id, id, Some(seq), message)
                .await;
            if settled && entry != UserMessageEntry::TurnStart {
                runtime
                    .broadcast_queue_updated(session_id, QueueChange::Dequeued, id, Some(turn_id))
                    .await;
            }
            if let Some(parent) = reservation.summary.parent_session_id() {
                runtime.complete_background_work(
                    parent,
                    format!("agent:{session_id}:queued:{id}"),
                    String::new(),
                );
            }
            drop(permit);
            Ok(())
        })
        .await?
    }

    // The caller still owns the transfer and has reacquired admission.
    // The actor's previous latest turn remains the only recoverable one.
    pub(super) async fn release_failed_header(
        &self,
        handle: &session_actor::SessionHandle,
        turn: &crate::turn::RuntimeTurn,
    ) {
        let session_id = handle.id();
        let mut terminal = TerminalTurnSnapshot::from_runtime_turn(turn);
        terminal.status = TurnStatus::Failed;
        self.record_terminal_turn_status(turn.turn_id(), terminal)
            .await;
        if handle.clear_active_turn_if_matches(turn.turn_id()).await == Some(true) {
            self.clear_active_turn_runtime_handles(session_id).await;
            if let Some((parent, _)) = self.child_parent_and_path(session_id).await {
                self.complete_background_work(
                    parent,
                    format!("agent:{session_id}:{}", turn.turn_id()),
                    String::new(),
                );
            }
        }
    }

    pub(super) async fn fail_inbox_start(
        self: &Arc<Self>,
        session_id: SessionId,
        turn: &crate::turn::RuntimeTurn,
        error: anyhow::Error,
        admission_epoch: u64,
    ) {
        tracing::error!(%error,%session_id,"inbox start did not reach a model request");
        let Some(handle) = self.session(session_id).await else {
            return;
        };
        // Order this terminal marker with orphan cleanup. The admission
        // gate stays free while the marker is written.
        let delivery = handle.inbox_delivery.acquire().await;
        if self.runtime_active_turn_id(session_id).await != Some(turn.turn_id())
            || handle
                .turn_reservation_snapshot()
                .await
                .and_then(|s| s.active_turn)
                .is_none_or(|active| active.turn_id() != turn.turn_id())
        {
            return;
        }
        let mut failed = turn.clone();
        failed.native.status = devo_protocol::native::turn::TurnStatus::Failed;
        failed.native.completed_at = Some(Utc::now());
        failed.native.error = Some(devo_protocol::native::error::AgentError::new(
            "INBOX_DELIVERY_FAILED",
            error.to_string(),
        ));
        if let Err(error) = self.persist_turn_line_deduped(session_id, &failed).await {
            tracing::error!(%session_id,%error,"could not persist failed inbox start");
        }
        let gate = handle.lock_state_change().await;
        if self.runtime_active_turn_id(session_id).await != Some(turn.turn_id()) {
            return;
        }
        self.record_terminal_turn_status(
            turn.turn_id(),
            TerminalTurnSnapshot::from_runtime_turn(&failed),
        )
        .await;
        handle.set_runtime_session_idle(Some(failed)).await;
        if let Some((parent, _)) = self.child_parent_and_path(session_id).await {
            self.complete_background_work(
                parent,
                format!("agent:{session_id}:{}", turn.turn_id()),
                String::new(),
            );
        }
        self.clear_active_turn_runtime_handles(session_id).await;
        drop(delivery);
        drop(gate);
        // A human submission while this launch was busy already tried to
        // wake it. Retry once for that Send, never spin on storage failures.
        if admission_epoch
            != handle
                .human_admissions
                .load(std::sync::atomic::Ordering::Relaxed)
        {
            self.spawn_inbox_drain(session_id);
        }
    }

    /// Err is exclusively a pre-commit failure or explicitly uncertain write.
    /// Once the journal commits, cleanup problems must never restore the input.
    async fn commit_inbox_input(
        self: &Arc<Self>,
        reservation: &TurnReservationSnapshot,
        turn_id: TurnId,
        item: &PendingInputItem,
        message: &Item,
        input: RecoveryInput,
    ) -> anyhow::Result<(u64, bool)> {
        let session_id = reservation.summary.session_id();
        let handle = self.session(session_id).await.context("missing session")?;
        let _writer = handle.transcript_writer.lock().await;
        let stream = self.active_stream_state(session_id).await;
        // Sequence gaps after a failed write are harmless. Never increment the
        // visible count or publish a partial transcript before journal commit.
        let (seq, path, parent, epoch, kind) = if let Some(stream) = &stream {
            let mut guard = stream.lock().await;
            let inline = guard
                .turn_inline
                .as_mut()
                .filter(|s| s.turn_id == turn_id)
                .context("turn no longer owns stream")?;
            let seq = inline.next_item_seq;
            inline.next_item_seq = inline.next_item_seq.saturating_add(1);
            (
                seq,
                inline.rollout_path.clone(),
                inline.transcript_leaf_id,
                inline.leaf_epoch,
                inline.turn_kind,
            )
        } else {
            let (seq, prep) = handle
                .prepare_inbox_delivery(turn_id)
                .await
                .context("missing turn")?;
            (
                seq,
                prep.rollout_path,
                prep.transcript_leaf_id,
                prep.leaf_epoch,
                prep.turn_kind,
            )
        };
        let epoch = epoch.checked_add(1).context("transcript epoch overflow")?;
        let id = item.id;
        let mut settled = true;
        if !reservation.ephemeral {
            let path = path.context("missing durable history")?;
            let now = Utc::now();
            let mut envelope = typed_item_envelope(
                session_id,
                turn_id,
                id,
                seq,
                message,
                ItemState::Completed,
                now,
                None,
            );
            envelope.parent_id = parent;
            let line = devo_core::RolloutLine::Item {
                v: 2,
                timestamp: now,
                item: envelope,
                delivery: Some(Box::new(devo_core::InboxDelivery {
                    admission_key: item.admission_key(),
                    leaf_epoch: epoch,
                    input,
                })),
            };
            let runtime = Arc::clone(self);
            tokio::task::spawn_blocking(move || {
                runtime
                    .rollout_store
                    .append_rollout_lines(&path, vec![line])
            })
            .await??;
            if let Err(error) = self
                .deps
                .db
                .complete_inbox_delivery(&session_id, item, &turn_id)
            {
                tracing::error!(%error,%session_id,%id,"journal committed; deferring inbox cleanup to reconciliation");
                settled = false;
            }
        }
        let history = history_entry_from_native_item(message);
        let persisted = PersistedNativeItem::new(turn_id, kind, id, message.clone());
        if let Some(stream) = stream {
            let mut guard = stream.lock().await;
            if let Some(inline) = guard.turn_inline.as_mut().filter(|s| s.turn_id == turn_id) {
                if let Some(history) = history {
                    inline.history_items.push(history);
                }
                inline.loaded_item_count = inline.loaded_item_count.saturating_add(1);
                inline.persisted_turn_items.push(persisted);
                inline.transcript_leaf_id = Some(id);
                inline.leaf_epoch = epoch;
            }
        } else {
            handle
                .publish_inbox_delivery(persisted, history, epoch)
                .await;
        }
        Ok((seq, settled))
    }
}
