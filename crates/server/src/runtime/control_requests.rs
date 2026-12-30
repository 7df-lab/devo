use futures::StreamExt;
use futures::stream::FuturesUnordered;
use tokio_util::sync::CancellationToken;

use super::connection::ConnectionProtocol;
use super::*;

pub(super) struct PermissionControllerRequest {
    pub(super) acp_params: devo_protocol::AcpRequestPermissionParams,
    pub(super) native_method: String,
    pub(super) native_params: serde_json::Value,
    pub(super) ready: tokio::sync::oneshot::Sender<Result<(), String>>,
}

pub(super) struct UserInputControllerRequest {
    pub(super) params: serde_json::Value,
    pub(super) ready: tokio::sync::oneshot::Sender<Result<(), String>>,
}

/// Maps a native `ApprovalDecision` (L2-DES-APP-008 DD-8) into the
/// internal decision/scope tuple, the inverse direction of the ACP outcome
/// mapping in `approval.rs`.
pub(super) fn approval_decision_from_native(
    decision: &devo_protocol::native::item::ApprovalDecision,
) -> (ApprovalDecisionValue, ApprovalScopeValue) {
    use devo_protocol::native::item::{ApprovalDecisionKind, ApprovalScope};
    let decision_value = match decision.decision {
        ApprovalDecisionKind::Approved => ApprovalDecisionValue::Approve,
        ApprovalDecisionKind::Denied => ApprovalDecisionValue::Deny,
        ApprovalDecisionKind::Cancelled => ApprovalDecisionValue::Cancel,
    };
    let scope = match decision.scope {
        ApprovalScope::Once => ApprovalScopeValue::Once,
        ApprovalScope::Turn => ApprovalScopeValue::Turn,
        ApprovalScope::Session => ApprovalScopeValue::Session,
        ApprovalScope::PathPrefix => ApprovalScopeValue::PathPrefix,
        ApprovalScope::Host => ApprovalScopeValue::Host,
        ApprovalScope::Tool => ApprovalScopeValue::Tool,
        ApprovalScope::CommandPrefix => ApprovalScopeValue::CommandPrefix,
        ApprovalScope::CommandPrefixPersist => ApprovalScopeValue::CommandPrefixPersist,
        ApprovalScope::PathPrefixPersist => ApprovalScopeValue::PathPrefixPersist,
        ApprovalScope::HostPersist => ApprovalScopeValue::HostPersist,
    };
    (decision_value, scope)
}

fn decode_approval(
    response: serde_json::Value,
    expected: &str,
) -> Result<(ApprovalDecisionValue, ApprovalScopeValue), String> {
    let answer =
        serde_json::from_value::<devo_protocol::native::methods::ApprovalRespondParams>(response)
            .map_err(|error| format!("invalid native approval response: {error}"))?;
    if answer.request_id != expected {
        return Err("approval response targets another request".into());
    }
    Ok(approval_decision_from_native(&answer.decision))
}

fn decode_user_input(
    response: serde_json::Value,
    expected: &str,
) -> Result<RequestUserInputResponse, String> {
    let answer =
        serde_json::from_value::<devo_protocol::native::methods::UserInputRespondParams>(response)
            .map_err(|error| format!("invalid native user-input response: {error}"))?;
    if answer.request_id != expected {
        return Err("answer targets another request".into());
    }
    let answers = serde_json::from_value(answer.answers)
        .map_err(|error| format!("invalid native user-input answers: {error}"))?;
    Ok(RequestUserInputResponse { answers })
}

impl ServerRuntime {
    pub(super) async fn reissue_pending_control_requests(
        self: &Arc<Self>,
        connection_id: u64,
        requests: Vec<devo_protocol::native::event::PendingControlRequest>,
    ) -> Vec<devo_protocol::native::event::PendingControlRequest> {
        use super::session_interactive::ControlReply;
        use devo_protocol::native::event::ControlRequestKind;

        let mut answerable = Vec::new();
        for request in requests {
            let Some((lifetime, reply)) = self.session_interactive.controller(&request) else {
                continue;
            };
            let method = match request.kind {
                ControlRequestKind::ApprovalCommand => "approval/command/request",
                ControlRequestKind::ApprovalFileChange => "approval/fileChange/request",
                ControlRequestKind::ApprovalPermission => "approval/permission/request",
                ControlRequestKind::UserInput => "userInput/request",
                ControlRequestKind::GoalCompletion => continue,
            };
            let params =
                serde_json::to_value(&request.item.item).expect("serialize waiting control");
            let (enqueued_tx, mut enqueued_rx) = tokio::sync::mpsc::unbounded_channel();
            let runtime = Arc::clone(self);
            let request_id = request.request_id.clone();
            tokio::spawn(async move {
                let Ok(response) = runtime
                    .send_request_to_connection_cancellable_with_enqueue_signal(
                        connection_id,
                        method,
                        params,
                        lifetime.clone(),
                        enqueued_tx,
                    )
                    .await
                else {
                    return;
                };
                if lifetime.is_cancelled() {
                    return;
                }
                let answer = if method == "userInput/request" {
                    let Ok(answer) = decode_user_input(response, &request_id) else {
                        return;
                    };
                    ControlReply::UserInput(answer)
                } else {
                    let Ok((decision, scope)) = decode_approval(response, &request_id) else {
                        return;
                    };
                    ControlReply::Approval(decision, scope)
                };
                // This sender belongs to exactly one live tool invocation.
                // A controller may never grant permission or start a turn.
                let _ = reply.try_send(answer);
            });
            if enqueued_rx.recv().await.is_some()
                && self.session_interactive.controller(&request).is_some()
            {
                answerable.push(request);
            }
        }
        answerable
    }

    /// Sends the same logical approval request to every connection controlling
    /// the session. The first syntactically valid decision wins; transport
    /// failures and malformed responses do not prevent another controller from
    /// answering. Dropping the remaining futures ignores late ACP JSON-RPC
    /// responses: a response cannot itself be answered with an
    /// `CONTROL_REQUEST_ALREADY_RESOLVED` error.
    ///
    /// Mixed-surface fan-out (L2-DES-APP-008 DD-8): native-surface
    /// connections receive the Native request; ACP-surface connections
    /// receive the ACP permission request. Both responses map to the same
    /// internal decision tuple.
    pub(super) async fn request_permission_from_controllers(
        &self,
        host_session_id: SessionId,
        owner_connection_id: Option<u64>,
        request: PermissionControllerRequest,
        cancel_token: CancellationToken,
    ) -> Result<(ApprovalDecisionValue, ApprovalScopeValue), String> {
        let connection_ids = self
            .controlling_connection_ids(host_session_id, owner_connection_id)
            .await;
        if connection_ids.is_empty() {
            let error = "no client connection is available for permission request".to_string();
            let live_connections = {
                let connections = self.connections.lock().await;
                connections
                    .iter()
                    .map(|(connection_id, connection)| {
                        (
                            *connection_id,
                            connection
                                .event_selectors
                                .iter()
                                .map(|selector| {
                                    match selector {
                                    devo_protocol::native::event::StreamSelector::Session {
                                        session_id,
                                    } => format!("session:{}", session_id.as_str()),
                                    devo_protocol::native::event::StreamSelector::SessionsByCwd {
                                        cwd,
                                    } => format!("cwd:{}", cwd.display()),
                                    devo_protocol::native::event::StreamSelector::BackgroundTask {
                                        item_id,
                                    } => format!("task:{item_id}"),
                                }
                                })
                                .collect::<Vec<_>>(),
                        )
                    })
                    .collect::<Vec<_>>()
            };
            tracing::warn!(
                host_session_id = %host_session_id,
                owner_connection_id,
                ?live_connections,
                "permission request found no controlling connection"
            );
            let _ = request.ready.send(Err(error.clone()));
            return Err(error);
        }

        let acp_params = serde_json::to_value(request.acp_params)
            .expect("serialize ACP permission request params");
        let mut pending = FuturesUnordered::new();
        let (enqueued_tx, mut enqueued_rx) = tokio::sync::mpsc::unbounded_channel();
        for connection_id in connection_ids {
            let native = match self.connection_protocol(connection_id).await {
                Some(ConnectionProtocol::Native) => true,
                Some(ConnectionProtocol::Acp) => false,
                None => continue,
            };
            let (method, params) = if native {
                (request.native_method.clone(), request.native_params.clone())
            } else {
                (
                    devo_protocol::ACP_SESSION_REQUEST_PERMISSION_METHOD.to_string(),
                    acp_params.clone(),
                )
            };
            let request_cancel_token = cancel_token.clone();
            let request_enqueued_tx = enqueued_tx.clone();
            pending.push(async move {
                let result = self
                    .send_request_to_connection_cancellable_with_enqueue_signal(
                        connection_id,
                        &method,
                        params,
                        request_cancel_token,
                        request_enqueued_tx,
                    )
                    .await;
                (native, result)
            });
        }
        drop(enqueued_tx);

        let mut last_error = None;
        let mut first_response = None;
        let mut request_ready = Some(request.ready);
        let mut enqueued_open = true;
        loop {
            tokio::select! {
                enqueued = enqueued_rx.recv(), if enqueued_open => {
                    match enqueued {
                        Some(()) => {
                            if let Some(request_ready) = request_ready.take() {
                                let _ = request_ready.send(Ok(()));
                            }
                            break;
                        }
                        None => enqueued_open = false,
                    }
                }
                response = pending.next() => {
                    let Some(response) = response else {
                        let error = last_error.unwrap_or_else(|| {
                            "all permission controllers disconnected before request delivery"
                                .to_string()
                        });
                        if let Some(request_ready) = request_ready.take() {
                            let _ = request_ready.send(Err(error.clone()));
                        }
                        return Err(error);
                    };
                    if response.1.is_ok() {
                        if let Some(request_ready) = request_ready.take() {
                            let _ = request_ready.send(Ok(()));
                        }
                        first_response = Some(response);
                        break;
                    }
                    last_error = response.1.err();
                }
            }
        }

        loop {
            let response = match first_response.take() {
                Some(response) => Some(response),
                None => pending.next().await,
            };
            let Some((native, response)) = response else {
                break;
            };
            let response = match response {
                Ok(response) => response,
                Err(error) => {
                    last_error = Some(error);
                    continue;
                }
            };
            let decision = if native {
                decode_approval(
                    response,
                    request.native_params["approvalId"]
                        .as_str()
                        .unwrap_or_default(),
                )
            } else {
                match serde_json::from_value::<devo_protocol::AcpRequestPermissionResponse>(
                    response,
                ) {
                    Ok(response) => {
                        super::approval::approval_decision_from_acp_outcome(response.outcome)
                    }
                    Err(error) => Err(format!(
                        "invalid session/request_permission response: {error}"
                    )),
                }
            };
            match decision {
                Ok(decision) => return Ok(decision),
                Err(error) => last_error = Some(error),
            }
        }

        Err(last_error.unwrap_or_else(|| "all permission controllers disconnected".to_string()))
    }

    /// Fan-out for native `userInput/request` (L2-DES-APP-008 DD-8):
    /// sends the waiting-state question payload to every controlling
    /// connection; the first valid `UserInputRespondParams` answer wins.
    pub(super) async fn request_user_input_from_native_controllers(
        &self,
        session_id: SessionId,
        owner_connection_id: Option<u64>,
        request: UserInputControllerRequest,
        cancel_token: CancellationToken,
    ) -> Result<devo_protocol::RequestUserInputResponse, String> {
        let connection_ids = self
            .controlling_connection_ids(session_id, owner_connection_id)
            .await;
        let mut pending = FuturesUnordered::new();
        let (enqueued_tx, mut enqueued_rx) = tokio::sync::mpsc::unbounded_channel();
        for connection_id in connection_ids {
            if self.connection_protocol(connection_id).await != Some(ConnectionProtocol::Native) {
                continue;
            }
            let params = request.params.clone();
            let request_cancel_token = cancel_token.clone();
            let request_enqueued_tx = enqueued_tx.clone();
            pending.push(async move {
                self.send_request_to_connection_cancellable_with_enqueue_signal(
                    connection_id,
                    "userInput/request",
                    params,
                    request_cancel_token,
                    request_enqueued_tx,
                )
                .await
            });
        }
        drop(enqueued_tx);

        let mut request_ready = Some(request.ready);
        let mut first_response = None;
        let mut enqueued_open = true;
        let mut last_error = None;
        loop {
            tokio::select! {
                enqueued = enqueued_rx.recv(), if enqueued_open => {
                    match enqueued {
                        Some(()) => {
                            if let Some(request_ready) = request_ready.take() {
                                let _ = request_ready.send(Ok(()));
                            }
                            break;
                        }
                        None => enqueued_open = false,
                    }
                }
                response = pending.next() => {
                    let Some(response) = response else {
                        let error = "no Native user-input controller is available".to_string();
                        if let Some(request_ready) = request_ready.take() {
                            let _ = request_ready.send(Err(error.clone()));
                        }
                        return Err(error);
                    };
                    if response.is_ok() {
                        if let Some(request_ready) = request_ready.take() {
                            let _ = request_ready.send(Ok(()));
                        }
                        first_response = Some(response);
                        break;
                    }
                }
            }
        }

        loop {
            let response = match first_response.take() {
                Some(response) => Some(response),
                None => pending.next().await,
            };
            let Some(response) = response else {
                break;
            };
            let Ok(response) = response else {
                continue;
            };
            match decode_user_input(
                response,
                request.params["requestId"].as_str().unwrap_or_default(),
            ) {
                Ok(answer) => return Ok(answer),
                Err(error) => last_error = Some(error),
            }
        }
        Err(last_error.unwrap_or_else(|| "no Native user-input controller answered".to_string()))
    }

    /// Reconnect only to a live tool when the client subscribed before opening.
    pub(super) async fn reissue_pending_controls_if_subscribed(
        self: &Arc<Self>,
        connection_id: u64,
        session_id: &devo_protocol::native::ids::SessionId,
    ) {
        use devo_protocol::native::event::StreamSelector;
        let subscribed = self
            .event_subscriptions
            .lock()
            .await
            .values()
            .any(|subscription| {
                subscription.connection_id == connection_id
                    && subscription.selectors.iter().any(|selector| {
                        matches!(
                            selector,
                            StreamSelector::Session {
                                session_id: subscribed_id
                            } if subscribed_id.as_str() == session_id.as_str()
                        )
                    })
            });
        if !subscribed {
            return;
        }
        let pending = self.pending_control_requests(&[StreamSelector::Session {
            session_id: *session_id,
        }]);
        self.reissue_pending_control_requests(connection_id, pending)
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn approval_and_user_input_reject_stale_answers_even_under_a_new_transport_id() {
        // The transport has already selected the current JSON-RPC request.
        // A payload copied from a previous execution must still fail.
        let approval = json!({
            "requestId":"expired",
            "decision":{"decision":"approved","scope":"session","decidedAt":chrono::Utc::now()}
        });
        let question = json!({
            "requestId":"expired", "answers":{"choice":{"answers":["A"]}}
        });
        assert!(decode_approval(approval.clone(), "expired").is_ok());
        assert!(decode_user_input(question.clone(), "expired").is_ok());
        assert!(decode_approval(approval, "current").is_err());
        assert!(decode_user_input(question, "current").is_err());
    }
}
