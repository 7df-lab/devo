use std::sync::Arc;

use devo_protocol::native::ids::{
    ItemId as NativeItemId, SessionId as NativeSessionId, TurnId as NativeTurnId,
};
use devo_protocol::native::item::Item;

use super::super::ServerRuntime;
use crate::runtime::session_actor::state::SessionStreamState;
use crate::{ItemDeltaKind, item_delta_notification};

pub(super) async fn complete_reasoning_item(
    runtime: &Arc<ServerRuntime>,
    session_id: NativeSessionId,
    turn_id: NativeTurnId,
    item_id: NativeItemId,
    item_seq: u64,
    text: String,
) {
    runtime
        .complete_native_item(
            session_id,
            turn_id,
            item_id,
            item_seq,
            Item::Reasoning {
                text,
                provider_payload_ref: None,
            },
        )
        .await;
}

pub(super) async fn complete_assistant_item(
    runtime: &Arc<ServerRuntime>,
    session_id: NativeSessionId,
    turn_id: NativeTurnId,
    item_id: NativeItemId,
    item_seq: u64,
    text: String,
) {
    if text.trim().is_empty() {
        return;
    }
    runtime
        .complete_native_item(
            session_id,
            turn_id,
            item_id,
            item_seq,
            Item::AssistantMessage { text },
        )
        .await;
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn push_assistant_text_delta(
    runtime: &Arc<ServerRuntime>,
    event_stream: &Arc<tokio::sync::Mutex<SessionStreamState>>,
    session_id: NativeSessionId,
    turn_id: NativeTurnId,
    assistant_item_id: &mut Option<NativeItemId>,
    assistant_item_seq: &mut Option<u64>,
    assistant_text: &mut String,
    assistant_delta_seq: &mut u64,
    text: String,
) {
    if text.is_empty() {
        return;
    }
    let (item_id, item_seq) = match (*assistant_item_id, *assistant_item_seq) {
        (Some(item_id), Some(item_seq)) => (item_id, item_seq),
        (None, None) => {
            let (item_id, item_seq) = runtime
                .start_native_item(
                    session_id,
                    turn_id,
                    Item::AssistantMessage {
                        text: String::new(),
                    },
                )
                .await;
            *assistant_item_id = Some(item_id);
            *assistant_item_seq = Some(item_seq);
            // A new item restarts the canonical delta chunk counter (DD-2).
            *assistant_delta_seq = 0;
            (item_id, item_seq)
        }
        _ => return,
    };
    assistant_text.push_str(&text);
    let chunk_index = *assistant_delta_seq;
    *assistant_delta_seq = (*assistant_delta_seq).saturating_add(1);
    let notification = item_delta_notification(
        ItemDeltaKind::AgentMessageDelta,
        session_id,
        item_id,
        chunk_index,
        text,
    );
    // Fast path: avoid per-token registry scans and wait_agent buffer contention.
    runtime
        .broadcast_streaming_agent_message_delta(&notification)
        .await;
    // Deferred assistant text is written once when the event stream drains.
    let _ = (event_stream, item_seq);
}
