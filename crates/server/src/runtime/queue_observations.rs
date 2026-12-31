use super::{
    Arc, Context, Duration, Result, ServerRuntime, SessionId, history_request, json_result,
};
use pretty_assertions::assert_eq;

pub(super) async fn queue_list(
    runtime: &Arc<ServerRuntime>,
    connection_id: u64,
    session_id: SessionId,
) -> Vec<devo_protocol::native::queue::QueueEntry> {
    let response = history_request(
        runtime,
        connection_id,
        1,
        "session/queue/list",
        serde_json::json!({ "sessionId": session_id.to_string() }),
    )
    .await;
    let result: devo_protocol::native::rpc_turn::SessionQueueListResult =
        json_result(&response, "rpc");
    result.entries
}

pub(super) async fn session_turns_json(
    runtime: &Arc<ServerRuntime>,
    connection_id: u64,
    session_id: SessionId,
) -> Vec<serde_json::Value> {
    let response = history_request(
        runtime,
        connection_id,
        90,
        "session/turns/list",
        serde_json::json!({ "sessionId": session_id.to_string() }),
    )
    .await;
    response["result"]["data"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

/// A momentarily idle registry between two deliveries does not imply that
/// the queue drained. Wait for the visible terminal turns and empty FIFO.
pub(super) async fn wait_for_queue_drain(
    runtime: &Arc<ServerRuntime>,
    connection_id: u64,
    session_id: SessionId,
    completed_regular_turns: usize,
) -> Result<Vec<serde_json::Value>> {
    // Use the same startup allowance as wait_turn_idle. This includes
    // executing the follow-ups, separate from the deadline for the push RPC.
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let turns = session_turns_json(runtime, connection_id, session_id).await;
            let completed = turns
                .iter()
                .filter(|turn| turn["kind"] == "regular" && turn["status"] == "completed")
                .count();
            if completed >= completed_regular_turns
                && queue_list(runtime, connection_id, session_id)
                    .await
                    .is_empty()
            {
                assert_eq!(completed, completed_regular_turns, "{turns:?}");
                return turns;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .with_context(|| {
        format!(
            "expected {completed_regular_turns} completed turns and an empty queue for {session_id}"
        )
    })
}
