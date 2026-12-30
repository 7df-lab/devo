use devo_protocol::native::ids::{ItemId as NativeItemId, TurnId as NativeTurnId};
use devo_protocol::native::usage::TurnUsage;

/// Inputs captured at turn-start time and handed to the background turn executor.
pub(crate) struct ExecuteTurnRequest {
    /// Runtime session that owns the turn and receives emitted items, usage, and status updates.
    pub(crate) session_id: devo_core::SessionId,
    /// Native-first turn state checked out with the execution working set.
    pub(crate) turn: crate::turn::RuntimeTurn,
    /// Resolved model, provider, reasoning, tool, web, and token-budget settings for this turn.
    pub(crate) turn_config: devo_core::TurnConfig,
    /// Materialized message to incorporate into the next prompt checkpoint.
    pub(crate) input_item_id: Option<devo_protocol::ItemId>,
    /// Native resolved prompt text. Visible turns push this as the user-role message when the
    /// input resolver did not return structured `input_messages`.
    pub(crate) input: String,
    /// Structured user-role messages produced by input resolution, such as expanded skill content.
    /// When non-empty, these are pushed instead of the single `input` string.
    pub(crate) input_messages: Vec<String>,
    /// Base64-encoded image parts resolved from local image inputs.
    pub(crate) input_images: Vec<devo_protocol::PromptImagePart>,
    /// Controls whether this executor emits/pushes a visible user message or runs hidden work such
    /// as goal continuation, and carries the hidden goal context when needed.
    pub(crate) input_mode: super::super::TurnInputMode,
}

pub(super) struct PendingToolCall {
    pub(super) item_id: Option<NativeItemId>,
    pub(super) item_seq: Option<u64>,
    pub(super) input: serde_json::Value,
    pub(super) display_kind: ToolDisplayKind,
    pub(super) command: String,
    /// When the tool call started; reported when the turn aborts mid-tool so
    /// the model knows how long the interrupted call had been running.
    pub(super) started_at: std::time::Instant,
}

pub(crate) struct TurnEventStreamSummary {
    /// Usage from the most recent individual model invocation.
    pub(crate) latest_query_usage: Option<TurnUsage>,
    pub(crate) stop_reason: Option<devo_core::StopReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ToolDisplayKind {
    CommandExecution,
    Generic,
}

impl ToolDisplayKind {
    pub(super) fn for_tool_name(name: &str) -> Self {
        if super::tool_display::is_unified_exec_tool(name) {
            Self::CommandExecution
        } else {
            Self::Generic
        }
    }

    pub(super) fn is_command_execution(self) -> bool {
        self == Self::CommandExecution
    }
}

pub(super) struct ToolStartItem {
    pub(super) native_item: devo_protocol::native::item::Item,
}

pub(crate) struct TurnQueryOutcome {
    pub(crate) result: Result<(), devo_core::AgentError>,
    pub(crate) session_total_input_tokens: usize,
    pub(crate) session_total_output_tokens: usize,
    pub(crate) session_total_tokens: usize,
    pub(crate) session_total_cache_creation_tokens: usize,
    pub(crate) session_total_cache_read_tokens: usize,
    pub(crate) session_last_input_tokens: usize,
    pub(crate) session_prompt_token_estimate: usize,
}

impl TurnQueryOutcome {
    pub(super) fn from_session(
        state: &devo_core::SessionState,
        result: Result<(), devo_core::AgentError>,
    ) -> Self {
        Self {
            result,
            session_total_input_tokens: state.total_input_tokens,
            session_total_output_tokens: state.total_output_tokens,
            session_total_tokens: state.total_tokens,
            session_total_cache_creation_tokens: state.total_cache_creation_tokens,
            session_total_cache_read_tokens: state.total_cache_read_tokens,
            session_last_input_tokens: state.last_input_tokens,
            session_prompt_token_estimate: state.prompt_token_estimate,
        }
    }
}

pub(super) struct QueuedTurnInput {
    pub(super) turn_id: NativeTurnId,
    pub(super) original: devo_protocol::PendingInputItem,
    pub(super) host_origin: Option<devo_protocol::native::host_message::HostMessageOrigin>,
    pub(super) user_message: devo_protocol::native::item::Item,
    pub(super) display_input: String,
    pub(super) input_text: String,
    pub(super) input_messages: Vec<String>,
    pub(super) input_images: Vec<devo_protocol::PromptImagePart>,
    pub(super) model_selection: Option<String>,
    pub(super) subagent_usage_owner: Option<(devo_core::SessionId, Option<NativeTurnId>)>,
}
