//! Session input queue: pre-item entries that have not materialized into a
//! user message and do not belong to any turn. Because they are pre-items they
//! are freely editable; the "persisted messages are immutable" rule does not
//! apply.
//!
//! Truth source: `devo-api-design/01-native-api.md` §4.3.

use chrono::DateTime;
use chrono::Utc;
use schemars::JsonSchema;
use serde::Deserialize;
use serde::Serialize;
use ts_rs::TS;

use super::ids::QueueItemId;
use super::item::UserInput;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueueEntry {
    pub queue_item_id: QueueItemId,
    /// Host-owned provenance for queued notifications; not editable user input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin: Option<super::host_message::HostMessageOrigin>,
    pub position: u32,
    #[serde(default)]
    pub delivery: super::host_message::HostMessageDelivery,
    /// Delivery is read-only, for example for an opted-in session command.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub delivery_locked: bool,
    /// Full editable content; `session/queue/update` replaces it wholesale.
    pub input: Vec<UserInput>,
    /// Short single-line preview for list rendering.
    pub preview: String,
    pub enqueued_at: DateTime<Utc>,
    /// Admission happened before a crash, but consumption is uncertain.
    /// Never auto-drain; explicit retry or discard requires user review.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recovery_required: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum QueueChange {
    Added,
    Updated,
    Removed,
    /// Promoted out of the queue into the running turn as a steer.
    Promoted,
    /// Dequeued to start its own new turn.
    Drained,
}
