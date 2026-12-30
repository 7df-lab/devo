//! A control is actionable only while its original tool is listening.
//! The persisted item describes the wait. It is never a continuation.

use std::collections::HashMap;
use std::path::PathBuf;

use chrono::Utc;
use devo_protocol::native::event::{ControlRequestKind, PendingControlRequest, ServerNotification};
use devo_protocol::native::ids::{SessionId, TurnId};
use devo_protocol::native::item::{Item, ItemEnvelope, ItemState};
use devo_protocol::native::wire_projector::item_lifecycle_server_notification;
use devo_protocol::{ApprovalDecisionValue, ApprovalScopeValue, RequestUserInputResponse};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::ServerRuntime;

pub(super) enum ControlReply {
    Approval(ApprovalDecisionValue, ApprovalScopeValue),
    UserInput(RequestUserInputResponse),
}

struct Pending {
    host: SessionId,
    request: PendingControlRequest,
    reply: mpsc::Sender<ControlReply>,
    lifetime: CancellationToken,
    rollout: Option<PathBuf>,
}

impl Pending {
    fn live(&self) -> bool {
        !self.lifetime.is_cancelled() && !self.reply.is_closed()
    }

    fn visible_in(&self, session: SessionId) -> bool {
        self.live() && (self.host == session || self.request.item.session_id == session)
    }
}

/// Each new wait has a fresh opaque id even if a provider repeats a tool call
/// id during recovery. Only a live tool can commit a decision or apply a grant.
#[derive(Default)]
pub(crate) struct SessionInteractiveLanes {
    inner: std::sync::Mutex<HashMap<String, Pending>>,
}

impl SessionInteractiveLanes {
    pub(super) fn pending_snapshot(&self, session: SessionId) -> Vec<PendingControlRequest> {
        self.inner
            .lock()
            .expect("interactive lanes poisoned")
            .values()
            .filter(|pending| pending.visible_in(session))
            .map(|pending| pending.request.clone())
            .collect()
    }

    pub(super) fn controller(
        &self,
        request: &PendingControlRequest,
    ) -> Option<(CancellationToken, mpsc::Sender<ControlReply>)> {
        let lanes = self.inner.lock().expect("interactive lanes poisoned");
        let pending = lanes.get(&request.request_id)?;
        (pending.live() && pending.request == *request)
            .then(|| (pending.lifetime.clone(), pending.reply.clone()))
    }

    pub(super) fn has_pending_interactive(&self, session: SessionId) -> bool {
        self.inner
            .lock()
            .expect("interactive lanes poisoned")
            .values()
            .any(|pending| pending.visible_in(session))
    }

    pub(super) fn has_pending_approval_for_session(
        &self,
        host: SessionId,
        owner: SessionId,
    ) -> bool {
        self.inner
            .lock()
            .expect("interactive lanes poisoned")
            .values()
            .any(|pending| {
                pending.live()
                    && pending.host == host
                    && pending.request.item.session_id == owner
                    && matches!(pending.request.item.item, Item::Approval { .. })
            })
    }
}

impl ServerRuntime {
    /// Persist before publishing. There is no cancellation point between
    /// appending the waiting revision and registering its owner.
    pub(super) async fn register_control(
        &self,
        host: SessionId,
        kind: ControlRequestKind,
        item: ItemEnvelope,
        lifetime: CancellationToken,
    ) -> Result<mpsc::Receiver<ControlReply>, String> {
        let request_id = match &item.item {
            Item::Approval { approval_id, .. } => approval_id.clone(),
            Item::UserInputRequest { request_id, .. } => request_id.clone(),
            _ => return Err("expected a user interaction".to_string()),
        };
        let rollout = self.session_rollout_path(item.session_id).await;
        if rollout.is_none()
            && !self
                .session_summary_snapshot(item.session_id)
                .await
                .is_some_and(|summary| summary.ephemeral)
        {
            return Err("interaction history unavailable".to_string());
        }
        if lifetime.is_cancelled() {
            return Err("turn interrupted before interaction".to_string());
        }
        if let Some(path) = &rollout {
            self.rollout_store
                .append_canonical_item_at(path, item.clone())
                .map_err(|e| format!("persist waiting interaction: {e}"))?;
        }

        let (reply, responses) = mpsc::channel(1);
        let request = PendingControlRequest {
            request_id: request_id.clone(),
            kind,
            item,
        };
        self.session_interactive
            .inner
            .lock()
            .expect("interactive lanes poisoned")
            .insert(
                request_id,
                Pending {
                    host,
                    request,
                    reply,
                    lifetime,
                    rollout,
                },
            );
        Ok(responses)
    }

    /// The first owner to remove the wait wins. Cancellation observed before
    /// that point forbids both a persisted answer and a permission grant.
    pub(super) async fn finish_control(
        &self,
        request_id: &str,
        response: Option<Item>,
    ) -> Result<(), String> {
        let Some(mut pending) = self
            .session_interactive
            .inner
            .lock()
            .expect("interactive lanes poisoned")
            .remove(request_id)
        else {
            return Err("interaction expired".to_string());
        };
        let cancelled = pending.lifetime.is_cancelled();
        pending.lifetime.cancel();
        let item = &mut pending.request.item;
        item.state = ItemState::Interrupted;
        item.revision += 1;
        item.updated_at = Utc::now();
        let original = if let Some(response) = response.filter(|_| !cancelled) {
            item.state = ItemState::Completed;
            Some(std::mem::replace(&mut item.item, response))
        } else {
            None
        };
        let result = pending
            .rollout
            .as_ref()
            .map(|path| {
                self.rollout_store
                    .append_canonical_item_at(path, item.clone())
            })
            .transpose();
        if let Err(error) = &result {
            tracing::error!(%request_id, %error, "failed to close interaction");
            item.state = ItemState::Interrupted;
            if let Some(original) = original {
                item.item = original;
            }
        }
        self.broadcast_notification(item_lifecycle_server_notification(
            item, /*completed*/ true,
        ))
        .await;
        self.broadcast_notification(ServerNotification::ServerRequestResolved {
            session_id: item.session_id,
            request_id: request_id.to_owned(),
            turn_id: Some(item.turn_id),
        })
        .await;
        if cancelled {
            return Err("interaction interrupted".to_string());
        }
        result.map_err(|e| format!("persist interaction result: {e}"))?;
        Ok(())
    }

    pub(super) async fn interrupt_controls(&self, owner: SessionId, turn: TurnId) {
        self.interrupt_matching_controls(|_, item| {
            item.session_id == owner && item.turn_id == turn
        })
        .await;
    }

    pub(super) async fn interrupt_session_controls(&self, session: SessionId) {
        self.interrupt_matching_controls(|host, item| {
            host == session || item.session_id == session
        })
        .await;
    }

    async fn interrupt_matching_controls(
        &self,
        matches: impl Fn(SessionId, &ItemEnvelope) -> bool,
    ) {
        let ids = self
            .session_interactive
            .inner
            .lock()
            .expect("interactive lanes poisoned")
            .iter()
            .filter(|(_, pending)| matches(pending.host, &pending.request.item))
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        for id in ids {
            let _ = self.finish_control(&id, /*response*/ None).await;
        }
    }
}
