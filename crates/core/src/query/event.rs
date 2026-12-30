//! Public observation surface for the query loop.
//!
//! Callers (CLI/UI/server) subscribe to a single `QueryEvent` stream covering
//! model deltas, tool progress, compaction, and provider retries.

use std::sync::Arc;

use futures::future::BoxFuture;
use tokio_util::sync::CancellationToken;

use crate::response_item::ResponseItem;
use crate::tools::ToolContent;
use devo_protocol::ModelRequest;
use devo_protocol::StopReason;
use devo_protocol::native::event::ModelQueryRetryPhase;
use devo_provider::ModelProviderSDK;

/// Events emitted during a query for the caller (CLI/UI) to observe.
#[derive(Debug, Clone)]
pub enum QueryEvent {
    /// Provider request retry status.
    ProviderRetryStatus(ProviderRetryStatus),
    /// Provider retries were exhausted; terminal failure follows.
    ProviderQueryFailed {
        attempt: usize,
        max_attempts: usize,
        message: String,
    },
    /// Context compaction is about to begin.
    ContextCompactionStarted,
    /// Context compaction replaced the current prompt history.
    ContextCompactionCompleted {
        /// Full compacted history (summary + preserved suffix), including tool
        /// pairs. Prompt reconstruction preserves every retained variant.
        compacted_items: Vec<ResponseItem>,
    },
    /// Context compaction did not replace the current prompt history.
    ContextCompactionFailed {
        /// Human-readable reason the compaction did not complete.
        message: String,
    },
    /// Assembled request context estimate (before / between model legs).
    ///
    /// Emitted after each prompt build so UIs can refresh context occupancy
    /// when tools finish and the next request is assembled — not only at
    /// turn end.
    ContextEstimate {
        breakdown: crate::RawContextBreakdown,
    },
    /// Incremental text from the assistant.
    TextDelta(String),
    /// The current response ended and steering will continue the same turn.
    /// Close its message before rendering the next provider response.
    ModelResponseCompleted,
    /// Incremental reasoning text from the assistant.
    ReasoningDelta(String),
    /// Current reasoning block completed.
    ReasoningCompleted,
    /// Incremental token usage update from the provider stream.
    /// TODO: Review the mechanism from the OpenAI API / Anthropic API documentation.
    UsageDelta { usage: devo_protocol::Usage },
    /// The assistant started a tool call.
    ToolUseStart {
        /// Stable provider-issued tool use identifier.
        id: String,
        /// Tool name selected by the model.
        name: String,
        /// Fully decoded tool input payload, when available.
        input: serde_json::Value,
    },
    /// Incremental tool-call input JSON from the provider stream.
    ToolUseInputDelta {
        /// Stable provider-issued tool use identifier.
        id: String,
        /// Partial JSON fragment to append to the in-flight tool input.
        partial_json: String,
    },
    /// A locally executed tool has passed permission checks and started running.
    ToolExecutionStart {
        /// Stable provider-issued tool use identifier.
        id: String,
    },
    /// Incremental output delta from a running tool.
    ToolProgress {
        tool_use_id: String,
        progress: crate::tools::ToolProgress,
    },
    /// A tool call completed.
    ToolResult {
        tool_use_id: String,
        tool_name: String,
        input: serde_json::Value,
        content: ToolContent,
        display_content: Option<String>,
        is_error: bool,
        /// Human-readable summary for client-side rendering (e.g. "bash: npm run dev").
        summary: String,
    },
    /// A turn is complete (model stopped generating).
    TurnComplete { stop_reason: StopReason },
    /// Token usage update.
    Usage { usage: devo_protocol::Usage },
}

/// Async sink for streaming `QueryEvent`s out of the core query loop.
///
/// The type is intentionally erased so `query()` can accept callbacks from tests, the server
/// runtime, and tool-progress plumbing without knowing their concrete future types:
///
/// - `Arc`: shared, cheap-to-clone ownership. The same callback is cloned into model-stream and
///   tool-progress paths that may outlive the immediate stack frame.
/// - `dyn Fn(QueryEvent)`: dynamic callback interface. Callers provide any closure that accepts one
///   event and can be invoked repeatedly.
/// - `BoxFuture<'static, ()>`: boxed async work returned by the callback. Boxing hides the
///   closure's concrete future type behind one trait-object shape; `'static` prevents borrowed
///   stack data from escaping into spawned or delayed event paths.
/// - `Send + Sync`: the callback can be shared and awaited across Tokio tasks and worker threads.
///
/// Awaiting this future is what lets callers use bounded async channels for backpressure instead of
/// the old synchronous callback bridge.
pub type EventCallback = Arc<dyn Fn(QueryEvent) -> BoxFuture<'static, ()> + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderRetryStatus {
    pub provider: String,
    pub model: String,
    pub attempt: usize,
    /// Total attempts allowed by the retry policy (carried into the
    /// canonical `model/queryRetrying` notification).
    pub max_attempts: usize,
    pub backoff_ms: u64,
    pub phase: ModelQueryRetryPhase,
    pub message: String,
}

/// Host callback that hands off eligible input at safe model-request boundaries.
pub type InboxBoundary = Arc<dyn Fn() -> BoxFuture<'static, anyhow::Result<()>> + Send + Sync>;

#[derive(Clone, Default)]
pub struct QueryOptions {
    /// Optional, single review pass after tool work in a one-shot request.
    /// The host supplies the review instructions. Normal interactive turns omit this.
    pub completion_review: Option<&'static str>,
    /// Deliver the FIFO steer prefix at a safe model boundary.
    pub inbox_boundary: Option<InboxBoundary>,
    /// Human-authored prompt parts for the running turn, as resolved by the host.
    pub turn_user_inputs: Vec<crate::Message>,
    /// Input identities newly added to the prompt, beyond any restored checkpoint.
    /// A single input can contribute several prompt parts (text, images, etc.).
    pub incorporated_input_ids: Vec<devo_protocol::native::ids::ItemId>,
    /// Resolved input parts appended during recovery, protected from compaction.
    pub uncheckpointed_user_inputs: Vec<crate::Message>,
    /// Host-derived ancestry for this turn; never copy the parent's prompt identity.
    pub agent_identity: crate::AgentPromptIdentity,
    pub output_store: Option<Arc<devo_tools::output_store::OutputStore>>,
    /// Acknowledged journal for durable sessions; absent for ephemeral callers.
    pub journal: Option<Arc<dyn crate::durable_execution::ToolIntentJournal>>,
    pub cancel_token: Option<CancellationToken>,
    /// Graceful host request: finish after the current durable tool batch.
    pub end_turn_requested: Option<Arc<std::sync::atomic::AtomicBool>>,
    /// Optional provider used only for compaction summaries. Servers use this
    /// seam to attach Compaction metering without misclassifying the main
    /// streaming query as compaction overhead.
    pub compaction_provider: Option<Arc<dyn ModelProviderSDK>>,
    /// Live settings override channel for the running turn (
    /// Phase 4). The query loop re-reads it once per iteration so a mid-turn
    /// settings change applies at the next model call or compaction check.
    pub live_settings: Option<SharedLiveTurnSettings>,
    /// Host goal changes visible at the next model-request boundary. The
    /// shared outer `None` keeps the turn-start goal; `Some(None)` clears it.
    pub live_goal: Option<SharedLiveGoal>,
    /// Slot written before each provider attempt so in-turn callers (auto-review)
    /// can reuse the request prefix for prompt-cache hits. Ephemeral live Python
    /// observations are excluded: later auxiliary calls must not replay them.
    pub last_model_request: Option<SharedLastModelRequest>,
    /// Continual Harness digest (after skills, before goal). Empty/None skips.
    /// Host loads via `devo_harness::HarnessDigestInjector` at turn start.
    pub harness_digest: Option<String>,
    /// Retained terminal output from managed work, injected before goal context.
    /// This is tool data, not user input or a durable conversation message.
    pub background_work_results: Option<String>,
    /// Enabled server IDs. An unavailable catalog retains the last known IDs.
    pub mcp_server_names: Option<Vec<String>>,
}

/// Live per-session settings shared with a running turn. The server writes
/// overrides through the settings channel; every field starts as `None`,
/// meaning "keep the turn-start value". Callers outside tests should treat
/// writes as rare, user-driven events.
#[derive(Debug, Clone, Default)]
pub struct LiveTurnSettings {
    /// Replacement turn configuration for model/effort changes, applied at
    /// the next iteration boundary.
    pub turn_config: Option<crate::session::TurnConfig>,
    /// Auto-compaction token limit override, applied at the next compaction
    /// check (mirrors the session-level `ApplyEffectiveContextWindow`
    /// semantics: both the context window and the compact limit move).
    pub auto_compact_token_limit: Option<usize>,
    /// Python cell first-wait override (ms). Decision point: next `ipython`
    /// cell wait after the patch applies ( DD-6).
    pub python_cell_first_wait_ms: Option<u64>,
    /// Bumped by the writer on every change; the loop re-applies only when
    /// the generation advances.
    pub generation: u64,
}

/// Shared handle to a turn's live settings override.
pub type SharedLiveTurnSettings = Arc<std::sync::Mutex<LiveTurnSettings>>;

/// Goal override shared with a checked-out turn. An unset outer option means
/// no host change; a set option replaces or clears the turn's goal context.
pub type SharedLiveGoal = Arc<std::sync::Mutex<Option<Option<devo_protocol::ThreadGoal>>>>;

/// Shared handle to the reusable provider prefix, excluding live Python observations.
pub type SharedLastModelRequest = Arc<std::sync::Mutex<Option<ModelRequest>>>;

impl std::fmt::Debug for QueryOptions {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("QueryOptions")
            .field("agent_identity", &self.agent_identity)
            .field("cancel_token", &self.cancel_token)
            .field(
                "compaction_provider",
                &self
                    .compaction_provider
                    .as_ref()
                    .map(|provider| provider.name()),
            )
            .field(
                "live_settings",
                &self.live_settings.as_ref().map(|_| "<shared>"),
            )
            .field(
                "last_model_request",
                &self.last_model_request.as_ref().map(|_| "<shared>"),
            )
            .field("live_goal", &self.live_goal.as_ref().map(|_| "<shared>"))
            .field(
                "harness_digest",
                &self
                    .harness_digest
                    .as_ref()
                    .map(|d| if d.is_empty() { "<empty>" } else { "<set>" }),
            )
            .finish()
    }
}

pub(crate) async fn emit_query_event(on_event: &Option<EventCallback>, event: QueryEvent) {
    if let Some(callback) = on_event {
        callback(event).await;
    }
}
