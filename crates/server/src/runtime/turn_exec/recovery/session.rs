//! Best-effort recovery has one authority on the server. A client never
//! discards a saved turn and submits a second RPC to enact a fallback.
use super::*;
use crate::db::Database;
use crate::runtime::handlers::queue_steer::inbox_head_index;
use devo_protocol::native::rpc_turn::SessionRecoverParams;
use devo_protocol::native::turn::TurnStatus as NativeStatus;

#[derive(PartialEq, Eq)]
pub(super) enum RecoveryMode {
    Strict,
    BestEffort,
}

pub(super) struct RecoveryCommand {
    pub(super) key: String,
    pub(super) request_hash: [u8; 32],
    pub(super) generation: u64,
    pub(super) mode: RecoveryMode,
}

impl RecoveryCommand {
    pub(super) fn commit(
        &self,
        db: &Database,
        session_id: SessionId,
        result: &SessionRecoverResult,
        supersedes: Option<TurnId>,
    ) -> anyhow::Result<()> {
        match self.mode {
            RecoveryMode::Strict => db.release_inbox(session_id, supersedes),
            RecoveryMode::BestEffort => db.record_recover(
                session_id,
                &self.key,
                &self.request_hash,
                result,
                supersedes,
            ),
        }
    }
}

impl ServerRuntime {
    pub(crate) async fn handle_session_recover(
        self: &Arc<Self>,
        connection_id: u64,
        id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let result = async {
            let params: SessionRecoverParams = serde_json::from_value(params)?;
            self.recover_session(connection_id, params).await
        }
        .await;
        match result {
            Ok(result) => serde_json::json!({"id":id,"result":result}),
            Err(error) => {
                self.error_response(id, ProtocolErrorCode::InvalidParams, error.to_string())
            }
        }
    }

    async fn recover_session(
        self: &Arc<Self>,
        connection_id: u64,
        params: SessionRecoverParams,
    ) -> anyhow::Result<SessionRecoverResult> {
        ensure!(
            !params.idempotency_key.trim().is_empty(),
            "idempotency key is required"
        );
        let session_id = params.session_id;
        let command = RecoveryCommand {
            request_hash: Sha256::digest(serde_json::to_vec(&params)?).into(),
            key: params.idempotency_key,
            generation: self.input_interrupt_generation(session_id),
            mode: RecoveryMode::BestEffort,
        };
        let gate = self.recovery_gate(session_id).await;
        let mut receipts = gate.lock().await;
        let handle = self
            .session(session_id)
            .await
            .context("session unavailable")?;
        if let Some((hash, receipt)) = receipts.get(&command.key) {
            ensure!(
                *hash == command.request_hash,
                "conflicting recovery request"
            );
            return Ok(receipt.clone());
        }
        if let Some(receipt) =
            self.deps
                .db
                .recover_receipt(session_id, &command.key, &command.request_hash)?
        {
            return Ok(receipt);
        }
        ensure!(
            !self.active_turns.has_session(session_id).await,
            "turn already active"
        );
        let saved = self.saved_turn(session_id).await?;
        let initial = handle
            .turn_reservation_snapshot()
            .await
            .context("session unavailable")?;
        let supersedes = saved.as_ref().map(|saved| saved.recovery.turn_id);
        if let Some(saved) = saved {
            match saved.resolve_config(&initial) {
                Ok(config) => {
                    let resumed = self
                        .start_recovery(connection_id, saved, config, command)
                        .await?;
                    return Ok(SessionRecoverResult::Resumed {
                        turn: Box::new(resumed.turn),
                    });
                }
                Err(error) => {
                    tracing::warn!(%session_id,%error,"saved model unavailable, trying inbox")
                }
            }
        }

        let admission = handle.lock_state_change().await;
        let snapshot = handle
            .turn_reservation_snapshot()
            .await
            .context("session unavailable")?;
        ensure!(
            self.input_interrupt_generation(session_id) == command.generation
                && !self.active_turns.has_session(session_id).await
                && snapshot.active_turn.is_none()
                && snapshot
                    .latest_turn
                    .as_ref()
                    .map(crate::turn::RuntimeTurn::turn_id)
                    == initial
                        .latest_turn
                        .as_ref()
                        .map(crate::turn::RuntimeTurn::turn_id),
            "session changed before recovery"
        );
        let waiting = inbox_head_index(
            &snapshot
                .pending_turn_queue
                .lock()
                .expect("pending queue mutex poisoned"),
        )
        .is_some();
        if !waiting && supersedes.is_some() {
            bail!("saved turn cannot use its original model and there is no waiting input");
        }
        let outcome = if waiting {
            SessionRecoverResult::Queued
        } else {
            SessionRecoverResult::Nothing
        };
        if snapshot.ephemeral {
            receipts.insert(command.key.clone(), (command.request_hash, outcome.clone()));
        } else {
            command.commit(&self.deps.db, session_id, &outcome, supersedes)?;
        }
        if !waiting {
            return Ok(outcome);
        }
        self.resume_background_input(session_id);
        drop(admission);
        drop(receipts);
        self.broadcast_recovery_state(session_id).await;
        self.drain_queue_if_idle(session_id).await;
        Ok(SessionRecoverResult::Queued)
    }

    // The recovered attempt still owns the registry here. A user Stop or a
    // later attempt always wins over the failed attempt's fallback.
    pub(super) async fn finish_recovery(
        &self,
        session_id: SessionId,
        turn_id: TurnId,
        generation: u64,
    ) -> anyhow::Result<()> {
        let handle = self
            .session(session_id)
            .await
            .context("session unavailable")?;
        let _guard = handle.lock_state_change().await;
        let snapshot = handle
            .turn_reservation_snapshot()
            .await
            .context("session unavailable")?;
        if self.input_interrupt_generation(session_id) == generation
            && self.runtime_active_turn_id(session_id).await == Some(turn_id)
            && snapshot.latest_turn.is_some_and(|turn| {
                turn.turn_id() == turn_id && turn.native.status == NativeStatus::Failed
            })
            && inbox_head_index(
                &snapshot
                    .pending_turn_queue
                    .lock()
                    .expect("pending queue mutex poisoned"),
            )
            .is_some()
        {
            self.deps.db.release_inbox(session_id, Some(turn_id))?;
        }
        Ok(())
    }
}
