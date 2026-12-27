//! Shared queue removal for the Native client and the Python host bridge.

use std::sync::Arc;

use devo_protocol::native::host_message::HostMessageSource;
use devo_protocol::native::ids::{QueueItemId, SessionId};
use devo_protocol::native::queue::QueueChange;
use devo_protocol::native::rpc_turn::{SessionQueueRemoveParams, SessionQueueRemoveResult};
use devo_protocol::{PendingInputItem, ProtocolErrorCode, SuccessResponse};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::super::ServerRuntime;
use super::queue_steer::requires_queue_review;
use crate::db::QueueType;

pub(in crate::runtime) enum QueueRemovalAuthority<'a> {
    NativeClient,
    CurrentAgent(&'a CancellationToken),
}

/// Source and sender are persisted by the host, never extracted from body text.
pub(in crate::runtime) fn check_agent_queue_removal(
    session_id: SessionId,
    item: &PendingInputItem,
) -> Result<(), &'static str> {
    if requires_queue_review(item) {
        return Err("This input is no longer waiting and cannot be removed from the queue.");
    }
    if !item.host_message_origin().is_some_and(|origin| {
        origin.source == HostMessageSource::Agent && origin.sender == session_id.as_str()
    }) {
        return Err(
            "You can only remove pending input queued by this agent. Ask the user to remove this entry in the session queue UI.",
        );
    }
    Ok(())
}

impl ServerRuntime {
    pub(crate) async fn handle_session_queue_remove(
        self: &Arc<Self>,
        request_id: Value,
        params: Value,
    ) -> Value {
        let params: SessionQueueRemoveParams = match serde_json::from_value(params) {
            Ok(params) => params,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    format!("invalid session/queue/remove params: {error}"),
                );
            }
        };
        match self
            .remove_pending_queue_entry(
                params.session_id,
                params.queue_item_id,
                QueueRemovalAuthority::NativeClient,
            )
            .await
        {
            Ok(()) => serde_json::to_value(SuccessResponse {
                id: request_id,
                result: SessionQueueRemoveResult {},
            })
            .expect("serialize session/queue/remove response"),
            Err((code, error)) => self.error_response(request_id, code, error),
        }
    }

    pub(in crate::runtime) async fn remove_pending_queue_entry(
        self: &Arc<Self>,
        session_id: SessionId,
        pending_id: QueueItemId,
        authority: QueueRemovalAuthority<'_>,
    ) -> Result<(), (ProtocolErrorCode, String)> {
        let not_found = || {
            (
                ProtocolErrorCode::SessionNotFound,
                "session does not exist".to_string(),
            )
        };
        let handle = self.session(session_id).await.ok_or_else(not_found)?;
        let state_change_guard = handle.lock_state_change().await;
        let reservation = self
            .session_turn_reservation_snapshot(session_id)
            .await
            .ok_or_else(not_found)?;
        {
            // Claim and removal share the state gate. If a command has claimed
            // its durable row but kept a live placeholder, deleting only from
            // QueueType::Turn below also guards against removing that placeholder.
            let mut queue = reservation
                .pending_turn_queue
                .lock()
                .expect("pending turn queue mutex should not be poisoned");
            let index = queue
                .iter()
                .position(|item| item.id == pending_id)
                .ok_or_else(|| {
                    (
                        ProtocolErrorCode::QueueItemNotFound,
                        "queue item is no longer queued".to_string(),
                    )
                })?;
            let item = &queue[index];
            if let QueueRemovalAuthority::CurrentAgent(cancel_token) = authority {
                if cancel_token.is_cancelled() {
                    return Err((
                        ProtocolErrorCode::PolicyDenied,
                        "queue removal was interrupted".into(),
                    ));
                }
                check_agent_queue_removal(session_id, item)
                    .map_err(|error| (ProtocolErrorCode::PermissionDenied, error.to_string()))?;
            }
            if requires_queue_review(item) {
                return Err((
                    ProtocolErrorCode::QueueItemNotFound,
                    "queue item is no longer waiting".into(),
                ));
            }
            if !reservation.ephemeral {
                let removed = self
                    .deps
                    .db
                    .remove_pending_by_id(&session_id, QueueType::Turn, &pending_id)
                    .map_err(|error| {
                        (
                            ProtocolErrorCode::InternalError,
                            format!("could not persist queue removal: {error}"),
                        )
                    })?;
                if !removed {
                    return Err((
                        ProtocolErrorCode::QueueItemNotFound,
                        "queue item is no longer persisted".into(),
                    ));
                }
            }
            queue.remove(index).expect("checked queue index");
        }
        if let Some((parent_session_id, _)) = self.child_parent_and_path(session_id).await {
            self.complete_background_work(
                parent_session_id,
                format!("agent:{session_id}:queued:{pending_id}"),
                "Queued child input was removed before execution.".to_string(),
            );
        }
        drop(state_change_guard);
        self.broadcast_queue_updated(session_id, QueueChange::Removed, pending_id, None)
            .await;
        let runtime = Arc::clone(self);
        tokio::spawn(async move {
            runtime.drain_queue_if_idle(session_id).await;
        });
        Ok(())
    }
}
