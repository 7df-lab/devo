use std::sync::{Arc, Mutex};

use devo_protocol::native::ids::{
    ItemId as NativeItemId, SessionId as NativeSessionId, TurnId as NativeTurnId,
};
use devo_protocol::native::item::Item;

use super::super::ServerRuntime;
use crate::runtime::session_actor::state::{LiveTextItem, LiveTextItems};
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

#[derive(Clone, Copy)]
pub(super) enum TextChannel {
    Assistant,
    Reasoning,
}

impl TextChannel {
    fn slot(self, items: &mut LiveTextItems) -> &mut Option<LiveTextItem> {
        match self {
            Self::Assistant => &mut items.assistant,
            Self::Reasoning => &mut items.reasoning,
        }
    }

    pub(super) async fn push_delta(
        self,
        runtime: &Arc<ServerRuntime>,
        live: &Mutex<LiveTextItems>,
        session_id: NativeSessionId,
        turn_id: NativeTurnId,
        text: String,
    ) {
        if matches!(self, Self::Assistant) && text.is_empty() {
            return;
        }
        // The event task is the only writer. Drop the guard for item creation
        // and publish the new prefix and cursor together before broadcasting.
        let existing = self
            .slot(&mut live.lock().expect("live text"))
            .as_mut()
            .map(|item| item.append(&text));
        let (item_id, chunk_index) = match existing {
            Some(cursor) => cursor,
            None => {
                let item = match self {
                    Self::Assistant => Item::AssistantMessage {
                        text: String::new(),
                    },
                    Self::Reasoning => Item::Reasoning {
                        text: String::new(),
                        provider_payload_ref: None,
                    },
                };
                let (id, seq) = runtime.start_native_item(session_id, turn_id, item).await;
                self.slot(&mut live.lock().expect("live text"))
                    .insert(LiveTextItem {
                        id,
                        seq,
                        text: String::new(),
                        next_chunk_index: 0,
                    })
                    .append(&text)
            }
        };
        let kind = match self {
            Self::Assistant => ItemDeltaKind::AgentMessageDelta,
            Self::Reasoning => ItemDeltaKind::ReasoningTextDelta,
        };
        let delta = item_delta_notification(kind, session_id, item_id, chunk_index, text);
        match self {
            Self::Assistant => {
                runtime
                    .broadcast_streaming_agent_message_delta(&delta)
                    .await
            }
            Self::Reasoning => runtime.broadcast_notification(delta).await,
        }
    }

    pub(super) async fn complete(
        self,
        runtime: &Arc<ServerRuntime>,
        live: &Mutex<LiveTextItems>,
        session_id: NativeSessionId,
        turn_id: NativeTurnId,
    ) {
        let item = self.slot(&mut live.lock().expect("live text")).take();
        if let Some(LiveTextItem { id, seq, text, .. }) = item {
            match self {
                Self::Assistant => {
                    complete_assistant_item(runtime, session_id, turn_id, id, seq, text).await
                }
                Self::Reasoning => {
                    complete_reasoning_item(runtime, session_id, turn_id, id, seq, text).await
                }
            }
        }
    }
}

impl LiveTextItem {
    fn append(&mut self, text: &str) -> (NativeItemId, u64) {
        let chunk_index = self.next_chunk_index;
        self.text.push_str(text);
        self.next_chunk_index = chunk_index.saturating_add(1);
        (self.id, chunk_index)
    }
}

pub(super) async fn complete_open_text_items(
    runtime: &Arc<ServerRuntime>,
    live: &Mutex<LiveTextItems>,
    session_id: NativeSessionId,
    turn_id: NativeTurnId,
) {
    for channel in [TextChannel::Reasoning, TextChannel::Assistant] {
        channel.complete(runtime, live, session_id, turn_id).await;
    }
}
