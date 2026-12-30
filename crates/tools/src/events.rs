//! Lightweight tool lifecycle events for local progress surfaces.
//!
//! These events describe execution progress only; canonical tool output still
//! flows through `ToolResult` / `ToolContent` so replay and model-visible
//! content stay separate from UI progress messages.

use serde::{Deserialize, Serialize};

/// Sender for streaming tool output progress during execution.
/// Each `String` is a text delta chunk. The sender is consumed when
/// execution completes (sender drops after handle() returns).
pub type ToolProgressSender = tokio::sync::mpsc::UnboundedSender<String>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(PartialEq))]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToolEvent {
    ToolCallBegin {
        tool_name: String,
        call_id: String,
    },
    ToolCallEnd {
        tool_name: String,
        call_id: String,
        duration_ms: u64,
    },
    ToolProgress {
        tool_name: String,
        call_id: String,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn lifecycle_events_use_the_complete_wire_shape_in_both_directions() {
        let events = vec![
            ToolEvent::ToolCallBegin {
                tool_name: "read".into(),
                call_id: "call-1".into(),
            },
            ToolEvent::ToolCallEnd {
                tool_name: "bash".into(),
                call_id: "call-2".into(),
                duration_ms: 1234,
            },
            ToolEvent::ToolProgress {
                tool_name: "webfetch".into(),
                call_id: "call-3".into(),
                message: "fetching...".into(),
            },
        ];
        let wire = serde_json::json!([
            {"type":"tool_call_begin", "tool_name":"read", "call_id":"call-1"},
            {"type":"tool_call_end", "tool_name":"bash", "call_id":"call-2", "duration_ms":1234},
            {"type":"tool_progress", "tool_name":"webfetch", "call_id":"call-3", "message":"fetching..."}
        ]);
        assert_eq!(serde_json::to_value(&events).unwrap(), wire);
        assert_eq!(
            serde_json::from_value::<Vec<ToolEvent>>(wire).unwrap(),
            events
        );
    }
}
