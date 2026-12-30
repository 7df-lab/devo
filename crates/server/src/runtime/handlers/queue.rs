//! Native queue handlers. The live queue is published after durable admission.
//! A receipt outlives removal and transfer, including for process-local input.

use std::collections::VecDeque;

use devo_core::{PendingInputItem, PendingInputKind, TurnExecutionMode};
use devo_protocol::native::event::ServerNotification;
use devo_protocol::native::ids::{ItemId, SessionId as NativeSessionId, TurnId as NativeTurnId};
use devo_protocol::native::item::UserInput;
use devo_protocol::native::queue::{QueueChange, QueueEntry};
use devo_protocol::native::rpc_turn::{
    SessionQueueListResult, SessionQueuePushParams, SessionQueuePushResult,
    SessionQueueUpdateParams, SessionQueueUpdateResult, TurnSteerParams, TurnSteerResult,
};

use super::super::inbox_session_command::InboxSessionCommand;
use super::super::*;

impl ServerRuntime {
    pub(super) fn queue_push_retry(
        &self,
        session: SessionId,
        key: &str,
        request_id: &serde_json::Value,
    ) -> Option<serde_json::Value> {
        match self.human_input_receipt(session, key) {
            Ok(Some((queue_item_id, turn_id))) => Some(
                serde_json::json!({"id":request_id,"result":SessionQueuePushResult::AlreadyAccepted {queue_item_id,turn_id}}),
            ),
            Ok(None) => None,
            Err(error) => Some(self.error_response(
                request_id.clone(),
                ProtocolErrorCode::InternalError,
                error.to_string(),
            )),
        }
    }

    pub(super) fn human_input_receipt(
        &self,
        session: SessionId,
        key: &str,
    ) -> anyhow::Result<Option<(ItemId, Option<TurnId>)>> {
        if let Some(id) = self
            .ephemeral_inbox_receipts
            .lock()
            .expect("ephemeral receipts poisoned")
            .get(&(session, key.to_owned()))
        {
            return Ok(Some((*id, None)));
        }
        self.deps.db.inbox_receipt(&session, key)
    }

    pub(crate) async fn handle_session_queue_push(
        self: &Arc<Self>,
        connection_id: u64,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: SessionQueuePushParams = match serde_json::from_value(params) {
            Ok(params) => params,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    format!("invalid session/queue/push params: {error}"),
                );
            }
        };
        let input_items = match normalize_user_inputs(&params.input) {
            Ok(items) => items,
            Err(message) => {
                return self.error_response(request_id, ProtocolErrorCode::InvalidParams, message);
            }
        };
        if input_items.is_empty() {
            return self.error_response(
                request_id,
                ProtocolErrorCode::EmptyInput,
                "queue push input is empty",
            );
        }
        let legacy_session_id = params.session_id;
        let client_identity = params
            .client_user_message_id
            .clone()
            .unwrap_or_else(|| format!("queue:{}", params.idempotency_key));
        let event_key = PendingInputItem::human_admission_key(&client_identity);
        if let Some(reply) = self.queue_push_retry(legacy_session_id, &event_key, &request_id) {
            return reply;
        }

        if params.session_command == Some(true) {
            let Some(item) = InboxSessionCommand::admission_item(input_items, client_identity)
            else {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    "sessionCommand requires a single /compact or /refine text input",
                );
            };
            let Some(handle) = self.session(legacy_session_id).await else {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::SessionNotFound,
                    "session does not exist",
                );
            };
            let _gate = handle.lock_state_change().await;
            if let Some(reply) = self.queue_push_retry(legacy_session_id, &event_key, &request_id) {
                return reply;
            }
            let Some(reservation) = self
                .session_turn_reservation_snapshot(legacy_session_id)
                .await
            else {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::SessionNotFound,
                    "session does not exist",
                );
            };
            return match self
                .enqueue_native_inbox_input(&handle, &reservation, item)
                .await
            {
                Ok(entry) => serde_json::to_value(SuccessResponse {
                    id: request_id,
                    result: SessionQueuePushResult::Queued {
                        entry: Box::new(entry),
                    },
                })
                .expect("serialize session command queue response"),
                Err(error) => self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    error.to_string(),
                ),
            };
        }

        // Idle vs busy is decided by the shared admission path: it starts a
        // new turn when the session is idle and queues otherwise. The
        // request itself stays Native; the internal domain params are not a
        // second wire protocol.
        let mut accepted_turn = None;
        let response = self
            .handle_turn_start_with_queue_policy_and_client_message_id(
                Some(connection_id),
                request_id.clone(),
                TurnStartParams {
                    session_id: legacy_session_id,
                    input: input_items,
                    model: None,
                    model_binding_id: None,
                    reasoning_effort_selection: None,
                    sandbox: None,
                    approval_policy: None,
                    cwd: None,
                    execution_mode: TurnExecutionMode::default(),
                },
                TurnStartQueuePolicy::Queue,
                Some(
                    params
                        .client_user_message_id
                        .clone()
                        .unwrap_or_else(|| format!("queue:{}", params.idempotency_key)),
                ),
                &mut accepted_turn,
            )
            .await;
        if response.get("error").is_some() || response["result"]["outcome"] == "alreadyAccepted" {
            return response;
        }
        match response["result"]["disposition"].as_str() {
            Some("started") => {
                let Some(super::turn::TurnAdmissionSnapshot::Started(turn)) = accepted_turn else {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InternalError,
                        "started turn has no admission snapshot",
                    );
                };
                serde_json::to_value(SuccessResponse {
                    id: request_id,
                    result: SessionQueuePushResult::Started { turn },
                })
                .expect("serialize session/queue/push response")
            }
            Some("queued") => {
                #[cfg(test)]
                self.pause_turn_admission_response_for_test(legacy_session_id)
                    .await;
                let Some(super::turn::TurnAdmissionSnapshot::Queued(admitted)) = accepted_turn
                else {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InternalError,
                        "queued input has no admission snapshot",
                    );
                };
                // Preserve the original wire input/preview, but use admission-time
                // position and timestamp rather than a later mutable queue length.
                let entry = QueueEntry {
                    delivery: devo_protocol::native::host_message::HostMessageDelivery::FollowUp,
                    origin: None,
                    queue_item_id: admitted.queue_item_id,
                    position: admitted.position,
                    input: params.input.clone(),
                    preview: params
                        .input
                        .iter()
                        .find_map(|part| match part {
                            UserInput::Text { text } => Some(
                                text.lines()
                                    .next()
                                    .unwrap_or_default()
                                    .chars()
                                    .take(80)
                                    .collect(),
                            ),
                            _ => None,
                        })
                        .unwrap_or_default(),
                    enqueued_at: admitted.enqueued_at,
                    recovery_required: false,
                    delivery_locked: false,
                };
                serde_json::to_value(SuccessResponse {
                    id: request_id,
                    result: SessionQueuePushResult::Queued {
                        entry: Box::new(entry),
                    },
                })
                .expect("serialize session/queue/push response")
            }
            _ => self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                "unexpected turn/start outcome for queue push",
            ),
        }
    }

    pub(crate) async fn handle_session_queue_list(
        &self,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_turn::SessionQueueListParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid session/queue/list params: {error}"),
                    );
                }
            };
        let legacy_session_id = params.session_id;
        let Some(reservation) = self
            .session_turn_reservation_snapshot(legacy_session_id)
            .await
        else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };
        let (entries, revision) = {
            let queue = reservation
                .pending_turn_queue
                .lock()
                .expect("pending queue mutex poisoned");
            let entries = native_queue_entries(&queue);
            let revision = self
                .queue_snapshot_revision
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                + 1;
            (entries, revision)
        };
        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: SessionQueueListResult { entries, revision },
        })
        .expect("serialize session/queue/list response")
    }

    pub(crate) async fn handle_session_queue_update(
        self: &Arc<Self>,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: SessionQueueUpdateParams = match serde_json::from_value(params) {
            Ok(params) => params,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    format!("invalid session/queue/update params: {error}"),
                );
            }
        };
        let legacy_session_id = params.session_id;
        let Some(handle) = self.session(legacy_session_id).await else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };
        let Some(reservation) = self
            .session_turn_reservation_snapshot(legacy_session_id)
            .await
        else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };
        let pending_id = params.queue_item_id;

        // Resolve the replacement input up front (skill resolution can
        // fail before any state changes).
        let new_kind = match &params.input {
            Some(input) => {
                let input_items = match normalize_user_inputs(input) {
                    Ok(items) => items,
                    Err(message) => {
                        return self.error_response(
                            request_id,
                            ProtocolErrorCode::InvalidParams,
                            message,
                        );
                    }
                };
                if input_items.is_empty() {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::EmptyInput,
                        "queue update input is empty",
                    );
                }
                let workspace_root = reservation.summary.cwd.clone();
                let resolved = match reservation
                    .runtime_context
                    .resolve_input_items(&input_items, Some(workspace_root.as_path()))
                {
                    Ok(Some(resolved)) => resolved,
                    Ok(None) => {
                        return self.error_response(
                            request_id,
                            ProtocolErrorCode::EmptyInput,
                            "queue update input is empty",
                        );
                    }
                    Err(error) => {
                        return self.error_response(
                            request_id,
                            ProtocolErrorCode::InvalidParams,
                            format!("failed to resolve queue update input: {error}"),
                        );
                    }
                };
                let display_text =
                    super::super::items::render_input_items(&input_items).unwrap_or_default();
                Some(PendingInputKind::UserInput {
                    input: input_items,
                    display_text,
                    prompt_text: resolved.prompt_text,
                    prompt_messages: resolved.prompt_messages,
                    prompt_images: resolved.images,
                })
            }
            None => None,
        };

        let state_change_guard = handle.lock_state_change().await;
        let Some(reservation) = self
            .session_turn_reservation_snapshot(legacy_session_id)
            .await
        else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };
        let entry = {
            let mut queue = reservation
                .pending_turn_queue
                .lock()
                .expect("pending queue mutex poisoned");
            let Some(index) = queue.iter().position(|item| item.id == pending_id) else {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::QueueItemNotFound,
                    "queue item is no longer queued",
                );
            };
            if new_kind.is_some() && queue[index].host_message_origin().is_some() {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    "host notifications cannot be edited as human input",
                );
            }
            if super::queue_steer::is_parked_input(&queue[index]) {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::QueueItemNotFound,
                    "queue item is no longer waiting",
                );
            }
            let visible_index = queue
                .iter()
                .take(index)
                .filter(|item| !super::queue_steer::is_parked_input(item))
                .count();
            if params
                .position
                .is_some_and(|position| position != (visible_index + 1) as u32)
            {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    "strict FIFO does not permit queue reordering",
                );
            }
            let current = &queue[index];
            let mut updated = current.clone();
            if let Some(kind) = new_kind {
                updated.kind = kind;
            }
            if let Some(delivery) = params.delivery {
                if queue_delivery_locked(current)
                    || InboxSessionCommand::from_item(&updated).is_some()
                {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        "delivery can only be changed for queued human messages",
                    );
                }
                updated.set_delivery(delivery);
            }
            if !reservation.ephemeral {
                match self.deps.db.update_pending_content(
                    &legacy_session_id,
                    QueueType::Turn,
                    &updated,
                ) {
                    Ok(true) => {}
                    Ok(false) => {
                        return self.error_response(
                            request_id,
                            ProtocolErrorCode::QueueItemNotFound,
                            "queue item is no longer persisted",
                        );
                    }
                    Err(error) => {
                        return self.error_response(
                            request_id,
                            ProtocolErrorCode::InternalError,
                            format!("could not persist queue update: {error}"),
                        );
                    }
                }
            }
            let entry = native_queue_entry(visible_index, &updated);
            queue[index] = updated;
            entry
        };

        drop(state_change_guard);
        self.broadcast_queue_updated(
            legacy_session_id,
            QueueChange::Updated,
            entry.queue_item_id,
            None,
        )
        .await;
        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: SessionQueueUpdateResult { entry },
        })
        .expect("serialize session/queue/update response")
    }

    /// Admit steering to the destination FIFO after validating its target.
    /// An eligible boundary can transfer it to the running turn. A legitimate
    /// late steer keeps its position and can start a later turn.
    pub(crate) async fn handle_turn_steer(
        self: &Arc<Self>,
        connection_id: u64,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        self.handle_turn_steer_with_client_user_message_id(
            connection_id,
            request_id,
            params,
            /*client_user_message_id*/ None,
        )
        .await
    }

    pub(crate) async fn handle_turn_steer_with_client_user_message_id(
        self: &Arc<Self>,
        _connection_id: u64,
        request_id: serde_json::Value,
        params: serde_json::Value,
        client_user_message_id: Option<String>,
    ) -> serde_json::Value {
        let params: TurnSteerParams = match serde_json::from_value(params) {
            Ok(params) => params,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    format!("invalid turn/steer params: {error}"),
                );
            }
        };
        let client_user_message_id = client_user_message_id
            .or_else(|| params.client_user_message_id.clone())
            .unwrap_or_else(|| {
                let idempotency_key = &params.idempotency_key;
                format!("turn/steer:{idempotency_key}")
            });
        let input_items = match normalize_user_inputs(&params.input) {
            Ok(items) => items,
            Err(message) => {
                return self.error_response(request_id, ProtocolErrorCode::InvalidParams, message);
            }
        };
        if input_items.is_empty() {
            return self.error_response(
                request_id,
                ProtocolErrorCode::EmptyInput,
                "turn/steer input is empty",
            );
        }
        let Some(display_input) = crate::runtime::items::render_input_items(&input_items) else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::EmptyInput,
                "turn/steer input is empty",
            );
        };
        let legacy_session_id = params.session_id;
        let Some(handle) = self.session(legacy_session_id).await else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };
        if let Err(error) = handle.ensure_history().await {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                format!("failed to load turn history: {error}"),
            );
        }
        let Some(reservation) = self
            .session_turn_reservation_snapshot(legacy_session_id)
            .await
        else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };
        let mut item = if params.session_command == Some(true) {
            let Some(item) =
                InboxSessionCommand::admission_item(input_items, client_user_message_id)
            else {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    "sessionCommand requires a single /compact or /refine text input",
                );
            };
            item
        } else {
            let workspace_root = reservation.summary.cwd.clone();
            let resolved_input = match reservation
                .runtime_context
                .resolve_input_items(&input_items, Some(workspace_root.as_path()))
            {
                Ok(Some(resolved)) => resolved,
                Ok(None) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::EmptyInput,
                        "turn/steer input is empty",
                    );
                }
                Err(error) => {
                    let code = match error {
                        devo_core::SkillError::SkillNotFound { .. }
                        | devo_core::SkillError::AmbiguousSkillName { .. }
                        | devo_core::SkillError::SkillDisabled { .. } => {
                            ProtocolErrorCode::InvalidParams
                        }
                        devo_core::SkillError::SkillParseFailed { .. }
                        | devo_core::SkillError::SkillRootUnavailable { .. }
                        | devo_core::SkillError::DuplicateSkillId { .. } => {
                            ProtocolErrorCode::InternalError
                        }
                    };
                    return self.error_response(
                        request_id,
                        code,
                        format!("failed to resolve turn/steer input: {error}"),
                    );
                }
            };

            let now = chrono::Utc::now();
            PendingInputItem::new(
                PendingInputKind::UserInput {
                    input: input_items.clone(),
                    display_text: display_input.clone(),
                    prompt_text: resolved_input.prompt_text.clone(),
                    prompt_messages: resolved_input.prompt_messages.clone(),
                    prompt_images: resolved_input.images.clone(),
                },
                Some(serde_json::json!({
                    "clientUserMessageId": client_user_message_id.clone()
                })),
                now,
            )
        };

        let _gate = handle.lock_state_change().await;
        let Some(reservation) = self
            .session_turn_reservation_snapshot(legacy_session_id)
            .await
        else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::SessionNotFound,
                "session does not exist",
            );
        };
        use devo_protocol::native::turn::TurnStatus;
        // A legitimate late steer may arrive after a successor starts. Only the
        // target session's own active or retained terminal turn can authorize it.
        if reservation
            .active_turn
            .as_ref()
            .is_none_or(|turn| turn.turn_id() != params.expected_turn_id)
            && !matches!(
                handle.local_turn_status(params.expected_turn_id).await,
                Some(TurnStatus::Completed | TurnStatus::Failed | TurnStatus::Interrupted)
            )
        {
            return self.error_response(
                request_id,
                ProtocolErrorCode::ExpectedTurnMismatch,
                "expectedTurnId is not an active or completed turn in this session",
            );
        }
        item.set_delivery(devo_protocol::native::host_message::HostMessageDelivery::Steer);
        match self.human_input_receipt(legacy_session_id, &item.admission_key()) {
            Ok(Some((queue_item_id, turn_id))) => {
                return serde_json::json!({"id":request_id,"result":TurnSteerResult::AlreadyAccepted { queue_item_id, turn_id }});
            }
            Ok(None) => {}
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    error.to_string(),
                );
            }
        }
        match self
            .enqueue_native_inbox_input(&handle, &reservation, item)
            .await
        {
            Ok(entry) => serde_json::to_value(SuccessResponse {
                id: request_id,
                result: TurnSteerResult::DegradedToQueue { entry },
            })
            .expect("serialize turn/steer degraded response"),
            Err(error) => self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                error.to_string(),
            ),
        }
    }

    async fn enqueue_native_inbox_input(
        self: &Arc<Self>,
        handle: &crate::runtime::session_actor::SessionHandle,
        reservation: &crate::runtime::session_actor::snapshots::TurnReservationSnapshot,
        item: PendingInputItem,
    ) -> anyhow::Result<QueueEntry> {
        let legacy_session_id = handle.id();
        let admitted = self.persist_human_inbox_item(
            handle,
            reservation,
            &item,
            crate::runtime::inbox::InboxDestination::Waiting,
        )?;
        let entries = native_queue_entries(
            &reservation
                .pending_turn_queue
                .lock()
                .expect("pending turn queue mutex should not be poisoned"),
        );
        let entry = entries
            .iter()
            .find(|entry| entry.queue_item_id == item.id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("waiting input no longer present"))?;
        if admitted {
            self.broadcast_queue_updated(
                legacy_session_id,
                QueueChange::Added,
                entry.queue_item_id,
                None,
            )
            .await;
            let drain_runtime = Arc::clone(self);
            tokio::spawn(async move {
                drain_runtime.drain_queue_if_idle(legacy_session_id).await;
            });
        }
        Ok(entry)
    }

    /// Broadcasts one canonical `queue/updated` notification to connections
    /// subscribed to this session via the new subscription API.
    pub(crate) async fn broadcast_queue_updated(
        &self,
        session_id: SessionId,
        change: QueueChange,
        queue_item_id: ItemId,
        started_turn_id: Option<NativeTurnId>,
    ) {
        let session_id_string = session_id.to_string();
        let (entries, revision) = self
            .session_turn_reservation_snapshot(session_id)
            .await
            .map(|reservation| {
                let queue = reservation
                    .pending_turn_queue
                    .lock()
                    .expect("pending queue mutex poisoned");
                let entries = native_queue_entries(&queue);
                let revision = self
                    .queue_snapshot_revision
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                    + 1;
                (entries, revision)
            })
            .unwrap_or_default();
        let notification = ServerNotification::QueueUpdated {
            revision,
            session_id: NativeSessionId::from_string(session_id_string.clone()),
            change,
            queue_item_id,
            started_turn_id,
            queue: entries,
        };
        let params = serde_json::to_value(&notification)
            .expect("serialize queue/updated notification")
            .get("params")
            .cloned()
            .unwrap_or_default();
        let mut connections = self.connections.lock().await;
        for (connection_id, connection) in connections.iter_mut() {
            let subscribed = connection.event_selectors.iter().any(|selector| {
                matches!(
                    selector,
                    devo_protocol::native::event::StreamSelector::Session { session_id }
                        if session_id.as_str() == session_id_string
                )
            });
            if !subscribed {
                continue;
            }
            let event_seq = connection.next_seq();
            let frame = super::super::outbound::OutboundFrame::notification(
                *connection_id,
                "queue/updated".to_string(),
                event_seq,
                params.clone(),
            );
            let _ = super::super::outbound::enqueue_outbound_notification(
                &connection.outbound_tx,
                frame,
                super::super::outbound::OutboundDeliveryPolicy::Reliable,
                "connection_notifications",
            )
            .await;
        }
    }
}

/// Normalize Native `UserInput` for turn/queue admission: decode Image
/// data-URIs to LocalImage temp paths; reject unsupported audio.
pub(crate) fn normalize_user_inputs(input: &[UserInput]) -> Result<Vec<UserInput>, String> {
    let mut items = Vec::with_capacity(input.len());
    for part in input {
        let item = match part {
            UserInput::Image {
                uri,
                mime_type,
                detail,
            } => {
                let path =
                    super::image_input::write_data_uri_image_to_temp(uri, mime_type.as_deref())?;
                UserInput::LocalImage {
                    path,
                    detail: *detail,
                }
            }
            UserInput::Audio { uri, .. } => {
                return Err(format!("unsupported input modality for queue: {uri}"));
            }
            other => other.clone(),
        };
        items.push(item);
    }
    Ok(items)
}

pub(super) fn queue_delivery_locked(item: &PendingInputItem) -> bool {
    super::queue_steer::requires_queue_review(item)
        || item.host_message_origin().is_some()
        || !matches!(
            item.kind,
            PendingInputKind::UserInput { .. } | PendingInputKind::UserText { .. }
        )
        || InboxSessionCommand::from_item(item).is_some()
}

/// Builds the canonical queue view from the session's in-memory turn queue.
/// `queueItemId` is the stable pending-input id; `position` is 1-based in
/// current queue order; `preview` is the first 80 chars of the display text.
pub(crate) fn native_queue_entries(queue: &VecDeque<PendingInputItem>) -> Vec<QueueEntry> {
    queue
        .iter()
        .filter(|item| !super::queue_steer::is_parked_input(item))
        .enumerate()
        .map(|(index, item)| native_queue_entry(index, item))
        .collect()
}

pub(in crate::runtime) fn native_queue_entry(index: usize, item: &PendingInputItem) -> QueueEntry {
    let input: Vec<UserInput> = match &item.kind {
        PendingInputKind::UserText { text } => vec![UserInput::Text { text: text.clone() }],
        PendingInputKind::UserInput { input, .. } => input.clone(),
        _ => Vec::new(),
    };
    let display_text = match &item.kind {
        PendingInputKind::UserText { text } => text.as_str(),
        PendingInputKind::UserInput { display_text, .. } => display_text.as_str(),
        _ => "",
    };
    QueueEntry {
        delivery: item.delivery(),
        delivery_locked: queue_delivery_locked(item),
        origin: item.host_message_origin(),
        queue_item_id: item.id,
        position: (index + 1) as u32,
        input,
        preview: display_text
            .lines()
            .next()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect(),
        enqueued_at: item.created_at,
        recovery_required: false,
    }
}
