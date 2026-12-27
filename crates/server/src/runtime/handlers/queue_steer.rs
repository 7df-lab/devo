//! Identity-based queue transfer. Admission is single-use, not exactly-once
//! execution: a crash can leave an uncertain claim that must not replay.
use std::collections::VecDeque;
use std::sync::Arc;

use devo_core::PendingInputItem;
use devo_protocol::native::rpc_turn::{SessionQueueRetryParams, SessionQueueSteerParams};
use serde_json::{Value, json};

use super::super::*;

pub(crate) fn requires_queue_review(item: &PendingInputItem) -> bool {
    item.metadata
        .as_ref()
        .is_some_and(|metadata| metadata["queueSteerRecoveryRequired"] == true)
}

/// Uncertain claims are not waiting work and must not replay.
pub(in crate::runtime) fn is_parked_input(item: &PendingInputItem) -> bool {
    requires_queue_review(item)
}

pub(in crate::runtime) fn inbox_head_index(queue: &VecDeque<PendingInputItem>) -> Option<usize> {
    queue.iter().position(|item| !is_parked_input(item))
}

pub(crate) fn hold_for_review(item: &mut PendingInputItem) {
    let mut metadata = match item.metadata.take() {
        Some(Value::Object(object)) => object,
        None => serde_json::Map::new(),
        Some(value) => serde_json::Map::from_iter([("queueSteerOriginalMetadata".into(), value)]),
    };
    metadata.insert("queueSteerRecoveryRequired".into(), json!(true));
    item.metadata = Some(Value::Object(metadata));
}

impl ServerRuntime {
    pub(crate) async fn handle_session_queue_steer(
        self: &Arc<Self>,
        request_id: Value,
        params: Value,
    ) -> Value {
        let params: SessionQueueSteerParams = match serde_json::from_value(params) {
            Ok(params) => params,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    format!("invalid session/queue/steer params: {error}"),
                );
            }
        };
        let _ = params;
        self.error_response(
            request_id,
            ProtocolErrorCode::InvalidParams,
            "queue delivery mode is fixed at admission; strict FIFO does not permit promotion",
        )
    }

    pub(crate) async fn handle_session_queue_retry(
        self: &Arc<Self>,
        request_id: Value,
        params: Value,
    ) -> Value {
        if let Err(error) = serde_json::from_value::<SessionQueueRetryParams>(params) {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                format!("invalid session/queue/retry params: {error}"),
            );
        }
        self.error_response(
            request_id,
            ProtocolErrorCode::InvalidParams,
            "queue retry is no longer supported; waiting input dispatches automatically",
        )
    }
}
