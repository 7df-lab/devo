//! Waiting input is ordered by admission. Human input and its delivery
//! attribute can be updated while waiting, subject to origin and command
//! restrictions. Events describe changes to the queue view, never execution.

use chrono::DateTime;
use chrono::Utc;
use schemars::JsonSchema;
use serde::Deserialize;
use serde::Serialize;
use ts_rs::TS;

use super::ids::ItemId;
use super::item::UserInput;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueueEntry {
    /// Stable admission-time identity shared with the eventual UserMessage.
    pub queue_item_id: ItemId,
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
    /// Reserved for compatibility with older snapshots. Uncertain legacy
    /// transfers are archived separately from the waiting queue.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recovery_required: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum QueueChange {
    Added,
    /// Includes in-place changes between follow-up and steering.
    Updated,
    /// Withdrawn or rejected without dispatch.
    Removed,
    /// Ownership transferred. For persistent ordinary input, the user item,
    /// parent and leaf are committed. Prompt inclusion and execution are separate.
    Dequeued,
}
