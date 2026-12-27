//! Params/result types for turn/queue/task/agent methods.
//! Truth source: `devo-api-design/01-native-api.md` §4.3/§4.6.

use schemars::JsonSchema;
use serde::Deserialize;
use serde::Serialize;
use ts_rs::TS;

use super::host_message::HostMessageDelivery;
use super::ids::ItemId;
use super::ids::QueueItemId;
use super::ids::SessionId;
use super::ids::TurnId;
use super::item::ItemEnvelope;
use super::item::UserInput;
use super::queue::QueueEntry;
use super::turn::Turn;

// ── turn/start ──

/// Starts a new turn when the session is idle and has no queued input or saved
/// recovery. Admit follow-ups through `session/queue/push` or continue a saved
/// turn through `turn/resume`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartParams {
    pub session_id: SessionId,
    pub input: Vec<UserInput>,
    /// Domain-level dedup key for the materialized user message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_user_message_id: Option<String>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartResult {
    pub turn: Turn,
}

// ── turn/steer ──

/// Admits steer input to the session FIFO. The eligible head prefix takes
/// effect at the next model-request boundary; a preceding follow-up blocks it
/// until a later turn. Admission is not proof of model consumption. This is distinct
/// from the TUI `/btw` side question, which does not modify the main turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnSteerParams {
    pub session_id: SessionId,
    /// Precondition guard against steering the wrong turn.
    pub expected_turn_id: TurnId,
    pub input: Vec<UserInput>,
    /// Opt in to an editable `/compact` or `/refine` command. Commands wait
    /// for the idle FIFO head even when submitted as steering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_command: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_user_message_id: Option<String>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TurnSteerResult {
    AlreadyAccepted {
        queue_item_id: QueueItemId,
        turn_id: Option<TurnId>,
    },
    Injected {
        #[schemars(rename = "itemId")]
        #[ts(rename = "itemId")]
        item_id: ItemId,
    },
    /// Accepted into the FIFO, pending a safe boundary. The legacy outcome name
    /// is retained; entry.delivery still identifies steer versus follow-up.
    DegradedToQueue { entry: QueueEntry },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnReadParams {
    pub session_id: SessionId,
    pub turn_id: TurnId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnReadResult {
    pub turn: Turn,
}

/// A saved turn can be recoverable without any live execution task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecovery {
    pub turn_id: TurnId,
    pub revision: u64,
    pub attempt: u32,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecoveryReadParams {
    pub session_id: SessionId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecoveryReadResult {
    pub recovery: Option<TurnRecovery>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnResumeParams {
    pub session_id: SessionId,
    pub expected_turn_id: TurnId,
    pub recovery_revision: u64,
    pub idempotency_key: String,
    /// Optional user direction to apply before the first resumed model request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Vec<UserInput>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnResumeResult {
    pub turn: Turn,
    pub attempt: u32,
}

// ── session/queue/* ──

/// Legacy promotion request retained for wire compatibility.
/// Strict FIFO servers reject it: delivery mode is fixed at admission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueSteerParams {
    pub session_id: SessionId,
    pub queue_item_id: QueueItemId,
    pub expected_turn_id: TurnId,
}

/// Legacy promotion outcomes; current strict FIFO servers return InvalidParams.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SessionQueueSteerResult {
    Accepted {
        #[schemars(rename = "queueItemId")]
        #[ts(rename = "queueItemId")]
        queue_item_id: QueueItemId,
        #[schemars(rename = "turnId")]
        #[ts(rename = "turnId")]
        turn_id: TurnId,
    },
    KeptQueued {
        entry: QueueEntry,
    },
}

/// Explicitly release held recovery input after reviewing possible prior effects.
/// The server assigns a fresh queue identity; this request is never auto-retried.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueRetryParams {
    pub session_id: SessionId,
    pub queue_item_id: QueueItemId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SessionQueueRetryResult {}

/// If the session is idle the input immediately executes as a new turn
/// (`started`); otherwise it is queued as an editable pre-item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueuePushParams {
    pub session_id: SessionId,
    pub input: Vec<UserInput>,
    /// Opt in to an editable `/compact` or `/refine` command. Commands wait
    /// for the idle FIFO head even when submitted as steering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_command: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_user_message_id: Option<String>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SessionQueuePushResult {
    AlreadyAccepted {
        queue_item_id: QueueItemId,
        turn_id: Option<TurnId>,
    },
    Started {
        turn: Box<Turn>,
    },
    Queued {
        entry: Box<QueueEntry>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueListParams {
    pub session_id: SessionId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueListResult {
    #[serde(default)]
    pub revision: u64,
    pub entries: Vec<QueueEntry>,
}

/// Patch a queued entry without changing its identity or FIFO position.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueUpdateParams {
    pub session_id: SessionId,
    pub queue_item_id: QueueItemId,
    /// If present, replaces the input wholesale.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Vec<UserInput>>,
    /// If present, must match the entry's current position.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<u32>,
    /// Change how a queued human message is delivered when it reaches the head.
    /// This does not promote it or bypass any earlier entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<HostMessageDelivery>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueUpdateResult {
    pub entry: QueueEntry,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueRemoveParams {
    pub session_id: SessionId,
    pub queue_item_id: QueueItemId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionQueueRemoveResult {}

/// Starts a background task (L2-DES-APP-008 DD-7, unified task model). The
/// kind discriminates the backing: `process` is an OS process/pty inheriting
/// the session sandbox; `agent` is a child session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TaskStartParams {
    Process {
        #[schemars(rename = "sessionId")]
        #[ts(rename = "sessionId")]
        session_id: SessionId,
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<std::path::PathBuf>,
        #[schemars(rename = "idempotencyKey")]
        #[ts(rename = "idempotencyKey")]
        idempotency_key: String,
    },
    Agent {
        #[schemars(rename = "sessionId")]
        #[ts(rename = "sessionId")]
        session_id: SessionId,
        input: Vec<super::item::UserInput>,
        /// Context fork depth for the child session (e.g. `"all"`), matching
        /// the legacy spawn semantics.
        #[schemars(rename = "forkTurns")]
        #[ts(rename = "forkTurns")]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fork_turns: Option<String>,
        #[schemars(rename = "maxTurns")]
        #[ts(rename = "maxTurns")]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_turns: Option<u32>,
        /// Tool access policy for the child agent.
        #[schemars(rename = "toolPolicy")]
        #[ts(rename = "toolPolicy")]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_policy: Option<crate::AgentToolPolicy>,
        /// Ephemeral agents are not persisted (transient Q&A flows).
        #[serde(default)]
        ephemeral: bool,
        #[schemars(rename = "idempotencyKey")]
        #[ts(rename = "idempotencyKey")]
        idempotency_key: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskStartResult {
    pub item_id: ItemId,
}

/// Background tasks are addressed by their item id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskReadParams {
    pub item_id: ItemId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskReadResult {
    pub item: ItemEnvelope,
    /// Tail of captured output for quick display; full output streams on the
    /// `task:<item-id>` stream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tail: Option<String>,
}

/// Lists the session's background tasks (processes and agents, DD-7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskListParams {
    pub session_id: SessionId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskListResult {
    pub tasks: Vec<ItemEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskWriteStdinParams {
    pub item_id: ItemId,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskWriteStdinResult {}

/// Resizes a process task's pty (DD-7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskResizeParams {
    pub item_id: ItemId,
    pub rows: u16,
    pub cols: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskResizeResult {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskInterruptParams {
    pub item_id: ItemId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskInterruptResult {}

// ── agent/* ──

/// Sub-agents are created by tools/internal orchestration only; there is no
/// public `agent/spawn`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentListResult {
    /// `SubAgent` items linking to the agent sessions.
    pub agents: Vec<ItemEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentReadParams {
    pub item_id: ItemId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentReadResult {
    pub item: ItemEnvelope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recent_progress: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessageParams {
    pub item_id: ItemId,
    pub input: Vec<UserInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessageResult {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentCancelParams {
    pub item_id: ItemId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentCancelResult {}
