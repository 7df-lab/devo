use std::sync::Arc;

use super::super::*;

impl ServerRuntime {
    /// Native `session/interrupt` is the one Devo interrupt command. It
    /// resolves the requested work scope and delegates to the existing turn
    /// cancellation or command termination application services.
    pub(crate) async fn handle_session_interrupt(
        self: &Arc<Self>,
        connection_id: u64,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_session::SessionInterruptParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid session/interrupt params: {error}"),
                    );
                }
            };

        let interrupted = match params.scope {
            devo_protocol::native::rpc_session::SessionInterruptScope::Session { session_id } => {
                self.interrupt_session_scope(connection_id, request_id.clone(), session_id)
                    .await
            }
            devo_protocol::native::rpc_session::SessionInterruptScope::Recovery {
                session_id,
                expected_turn_id,
                recovery_revision,
            } => self
                .cancel_saved_turn(session_id, Some(expected_turn_id), Some(recovery_revision))
                .await
                .map_err(|error| (ProtocolErrorCode::InternalError, error.to_string())),
            devo_protocol::native::rpc_session::SessionInterruptScope::Task { item_id } => {
                let response = self
                    .handle_native_task_interrupt(
                        connection_id,
                        request_id.clone(),
                        serde_json::json!({ "itemId": item_id.as_str() }),
                    )
                    .await;
                if response.get("error").is_some() {
                    return response;
                }
                Ok(true)
            }
            devo_protocol::native::rpc_session::SessionInterruptScope::Command { process_id } => {
                let response = self
                    .handle_command_exec_terminate(
                        connection_id,
                        request_id.clone(),
                        serde_json::json!({ "process_id": process_id }),
                    )
                    .await;
                if response.get("error").is_some() {
                    return response;
                }
                Ok(true)
            }
        };

        let interrupted = match interrupted {
            Ok(interrupted) => interrupted,
            Err((code, message)) => return self.error_response(request_id, code, message),
        };
        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: devo_protocol::native::rpc_session::SessionInterruptResult { interrupted },
        })
        .expect("serialize session/interrupt response")
    }

    async fn interrupt_session_scope(
        self: &Arc<Self>,
        connection_id: u64,
        request_id: serde_json::Value,
        session_id: devo_protocol::native::ids::SessionId,
    ) -> std::result::Result<bool, (ProtocolErrorCode, String)> {
        // Param is already a Native session id.
        if self.session(session_id).await.is_none() {
            return Err((
                ProtocolErrorCode::SessionNotFound,
                "session does not exist".to_string(),
            ));
        }

        // Serialize cancellation of an idle wait with Goal turn admission. If
        // admission won, its runtime handle is visible before we choose what to
        // interrupt; if cancellation won, the barrier stays suspended.
        let (interrupted_wait, active_turn_id, pause_result) = {
            let handle = self.session(session_id).await.ok_or_else(|| {
                (
                    ProtocolErrorCode::SessionNotFound,
                    "session does not exist".to_string(),
                )
            })?;
            let _guard = handle.lock_state_change().await;
            let snapshot = handle.turn_reservation_snapshot().await.ok_or_else(|| {
                (
                    ProtocolErrorCode::SessionNotFound,
                    "session unavailable".to_string(),
                )
            })?;
            self.suspend_background_input(session_id);
            let active_turn_id = self.runtime_active_turn_id(session_id).await;
            if let Some(turn_id) = active_turn_id {
                handle.close_queue_steer(turn_id);
                self.signal_active_turn_interrupt(session_id).await;
            }
            let pause = if snapshot.ephemeral {
                Ok(())
            } else {
                self.deps.db.pause_inbox(session_id, active_turn_id)
            };
            (
                self.cancel_background_goal_wait(session_id),
                active_turn_id,
                pause,
            )
        };
        let interrupted_turn = if let Some(turn_id) = active_turn_id {
            let response = self.stop_live_turn(request_id, session_id, turn_id).await;
            if response.get("error").is_some() {
                return Err((
                    ProtocolErrorCode::InternalError,
                    "failed to interrupt active session turn".to_string(),
                ));
            }
            true
        } else {
            false
        };
        let task_count = self
            .command_exec_manager
            .terminate_session(
                session_id,
                crate::runtime::command_exec::SessionCommandOwner::Connection(connection_id),
            )
            .await;
        pause_result.map_err(|error| {
            (
                ProtocolErrorCode::InternalError,
                format!("Stopped locally, but could not persist the inbox pause: {error}"),
            )
        })?;
        Ok(interrupted_wait || interrupted_turn || task_count > 0)
    }
}
