use std::collections::VecDeque;
use std::path::PathBuf;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};
use ts_rs::TS;

use crate::native::item::UserInput;
use crate::{ItemId, SessionId, TurnId, TurnStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TurnFailureReason {
    MaxTurnRequests,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS, Default)]
#[serde(rename_all = "snake_case")]
pub enum TurnExecutionMode {
    #[default]
    Regular,
}

fn is_default_turn_execution_mode(mode: &TurnExecutionMode) -> bool {
    *mode == TurnExecutionMode::Regular
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct TurnStartParams {
    pub session_id: SessionId,
    /// Canonical Native user input.
    pub input: Vec<UserInput>,
    /// Legacy model selector retained for compatibility with older clients.
    /// New clients should send [`Self::model_binding_id`] instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Provider model binding selected for this turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_binding_id: Option<String>,
    #[serde(default, alias = "thinking", skip_serializing_if = "Option::is_none")]
    pub reasoning_effort_selection: Option<String>,
    pub sandbox: Option<String>,
    pub approval_policy: Option<String>,
    pub cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "is_default_turn_execution_mode")]
    pub execution_mode: TurnExecutionMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS, Default)]
#[serde(rename_all = "snake_case")]
pub enum TurnInputDisposition {
    #[default]
    Started,
    Queued,
    Steered,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "disposition", rename_all = "snake_case")]
pub enum TurnStartResult {
    Started {
        turn_id: TurnId,
        status: TurnStatus,
        accepted_at: DateTime<Utc>,
    },
    Queued {
        active_turn_id: TurnId,
        queued_input_id: ItemId,
        status: TurnStatus,
        accepted_at: DateTime<Utc>,
    },
}

impl TurnStartResult {
    pub fn turn_id(&self) -> Option<TurnId> {
        match self {
            Self::Started { turn_id, .. } => Some(*turn_id),
            Self::Queued { .. } => None,
        }
    }

    pub fn active_turn_id(&self) -> TurnId {
        match self {
            Self::Started { turn_id, .. } => *turn_id,
            Self::Queued { active_turn_id, .. } => *active_turn_id,
        }
    }

    pub fn disposition(&self) -> TurnInputDisposition {
        match self {
            Self::Started { .. } => TurnInputDisposition::Started,
            Self::Queued { .. } => TurnInputDisposition::Queued,
        }
    }

    pub fn status(&self) -> TurnStatus {
        match self {
            Self::Started { status, .. } | Self::Queued { status, .. } => status.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct TurnInterruptParams {
    pub session_id: SessionId,
    pub turn_id: TurnId,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct TurnInterruptResult {
    pub turn_id: TurnId,
    pub status: TurnStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TurnKind {
    #[default]
    Regular,
    Review,
    ManualCompaction,
    Other(String),
}

impl<'de> Deserialize<'de> for TurnKind {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = serde_json::Value::deserialize(deserializer)?;
        match value {
            serde_json::Value::String(text) => Ok(match text.as_str() {
                "regular" => Self::Regular,
                "review" => Self::Review,
                "manual_compaction" => Self::ManualCompaction,
                other => Self::Other(other.to_string()),
            }),
            serde_json::Value::Object(object) if object.len() == 1 => {
                let Some((kind, payload)) = object.into_iter().next() else {
                    return Err(D::Error::custom("expected a turn kind object"));
                };
                match kind.as_str() {
                    "other" => match payload {
                        serde_json::Value::String(text) => Ok(Self::Other(text)),
                        _ => Err(D::Error::custom(
                            "expected string payload for other turn kind",
                        )),
                    },
                    "regular" => Ok(Self::Regular),
                    "review" => Ok(Self::Review),
                    "manual_compaction" => Ok(Self::ManualCompaction),
                    other => Err(D::Error::unknown_variant(
                        other,
                        &["regular", "review", "manual_compaction", "other"],
                    )),
                }
            }
            serde_json::Value::Object(_) => {
                Err(D::Error::custom("expected a single-field turn kind object"))
            }
            _ => Err(D::Error::custom("expected a turn kind string")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SteerInputRecord {
    pub item_id: ItemId,
    pub received_at: DateTime<Utc>,
    pub input: Vec<UserInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ActiveTurnSteeringState {
    pub turn_id: TurnId,
    pub turn_kind: TurnKind,
    pub pending_inputs: VecDeque<SteerInputRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PendingInputItem {
    #[serde(default)]
    pub id: ItemId,
    pub kind: PendingInputKind,
    pub metadata: Option<serde_json::Value>,
    pub created_at: DateTime<Utc>,
}

impl PendingInputItem {
    /// Delivery policy within the single ordered session inbox. Legacy entries
    /// are follow-ups; host provenance retains its independently recorded policy.
    pub fn delivery(&self) -> crate::native::host_message::HostMessageDelivery {
        self.metadata
            .as_ref()
            .and_then(|m| m.get("inboxDelivery"))
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .or_else(|| self.host_message_origin().map(|origin| origin.delivery))
            .unwrap_or(crate::native::host_message::HostMessageDelivery::FollowUp)
    }

    pub fn set_delivery(&mut self, delivery: crate::native::host_message::HostMessageDelivery) {
        let metadata = self.metadata.get_or_insert_with(|| serde_json::json!({}));
        if let Some(object) = metadata.as_object_mut() {
            object.insert(
                "inboxDelivery".into(),
                serde_json::to_value(delivery).expect("delivery serializes"),
            );
        }
    }

    pub fn human_admission_key(client_user_message_id: &str) -> String {
        serde_json::to_string(&("human", client_user_message_id))
            .expect("input identity serializes")
    }

    /// May also be present on a host event for compatibility. In that case
    /// the host origin, never the client ID, determines its identity.
    pub fn client_user_message_id(&self) -> Option<&str> {
        let metadata = self.metadata.as_ref()?;
        metadata
            .get("clientUserMessageId")
            .or_else(|| metadata.get("client_user_message_id"))
            .and_then(serde_json::Value::as_str)
    }

    pub fn admission_key(&self) -> String {
        if let Some(origin) = self.host_message_origin() {
            return origin.admission_key();
        }
        self.client_user_message_id()
            .map_or_else(|| format!("input:{}", self.id), Self::human_admission_key)
    }

    /// Read host-owned provenance from a durable pending entry. Native input RPCs
    /// build metadata themselves and cannot set this field from client payloads.
    pub fn host_message_origin(&self) -> Option<crate::native::host_message::HostMessageOrigin> {
        self.metadata
            .as_ref()?
            .get("host_message_origin")
            .cloned()
            .and_then(|value| serde_json::from_value(value).ok())
    }

    pub fn new(
        kind: PendingInputKind,
        metadata: Option<serde_json::Value>,
        created_at: DateTime<Utc>,
    ) -> Self {
        Self {
            id: ItemId::new(),
            kind,
            metadata,
            created_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PromptImagePart {
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PendingInputKind {
    UserText {
        text: String,
    },
    UserInput {
        input: Vec<UserInput>,
        display_text: String,
        prompt_text: String,
        #[serde(default)]
        prompt_messages: Vec<String>,
        #[serde(default)]
        prompt_images: Vec<PromptImagePart>,
    },
    ToolCallBlockedByHook {
        tool_use_id: String,
        reason: String,
    },
    BudgetLimitSteering,
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use pretty_assertions::assert_eq;
    use serde_json::json;

    use super::*;

    #[test]
    fn turn_start_preserves_independent_selectors_and_omits_regular_mode() {
        let session_id = SessionId::new();
        for model in [None, Some("glm-4.5")] {
            for binding in [None, Some("glm-zai")] {
                let params = TurnStartParams {
                    session_id,
                    input: vec![UserInput::Text {
                        text: "hello".into(),
                    }],
                    model: model.map(str::to_owned),
                    model_binding_id: binding.map(str::to_owned),
                    reasoning_effort_selection: None,
                    sandbox: None,
                    approval_policy: None,
                    cwd: None,
                    execution_mode: TurnExecutionMode::Regular,
                };
                let mut wire = json!({
                    "session_id": session_id.to_string(),
                    "input": [{ "type": "text", "text": "hello" }],
                    "sandbox": null, "approval_policy": null, "cwd": null
                });
                if let Some(model) = model {
                    wire["model"] = json!(model);
                }
                if let Some(binding) = binding {
                    wire["model_binding_id"] = json!(binding);
                }
                assert_eq!(serde_json::to_value(&params).unwrap(), wire);
                assert_eq!(
                    serde_json::from_value::<TurnStartParams>(wire).unwrap(),
                    params
                );
            }
        }
    }

    #[test]
    fn turn_start_params_reject_removed_research_execution_mode() {
        let json = json!({
            "session_id": SessionId::new(),
            "input": [{ "type": "text", "text": "research this" }],
            "model": null,
            "thinking": null,
            "sandbox": null,
            "approval_policy": null,
            "cwd": null,
            "execution_mode": "research"
        });

        let error = serde_json::from_value::<TurnStartParams>(json)
            .expect_err("removed research mode must be rejected");

        assert!(error.to_string().contains("unknown variant `research`"));
    }

    #[test]
    fn pending_input_items_preserve_tagged_payloads_and_optional_metadata() {
        let created_at = Utc::now();
        for (kind, wire) in [
            (
                PendingInputKind::UserText {
                    text: "hello".into(),
                },
                json!({"type": "user_text", "text": "hello"}),
            ),
            (
                PendingInputKind::ToolCallBlockedByHook {
                    tool_use_id: "tool-1".into(),
                    reason: "blocked by safety".into(),
                },
                json!({"type": "tool_call_blocked_by_hook", "tool_use_id": "tool-1", "reason": "blocked by safety"}),
            ),
            (
                PendingInputKind::BudgetLimitSteering,
                json!({"type": "budget_limit_steering"}),
            ),
        ] {
            for metadata in [None, Some(json!({"source": "tui"}))] {
                let item = PendingInputItem::new(kind.clone(), metadata.clone(), created_at);
                let expected = json!({
                    "id": item.id.to_string(), "kind": wire, "metadata": metadata,
                    "created_at": created_at
                });
                assert_eq!(serde_json::to_value(&item).unwrap(), expected);
                let restored: PendingInputItem = serde_json::from_value(expected.clone()).unwrap();
                assert_eq!(
                    std::mem::discriminant(&restored.kind),
                    std::mem::discriminant(&kind)
                );
                assert_eq!(serde_json::to_value(restored).unwrap(), expected);
            }
        }
    }

    #[test]
    fn turn_kind_accepts_both_unknown_encodings_and_writes_the_legacy_object() {
        let kind = TurnKind::Other("shell_command".into());
        let canonical = json!({"other": "shell_command"});
        for wire in [json!("shell_command"), canonical.clone()] {
            assert_eq!(serde_json::from_value::<TurnKind>(wire).unwrap(), kind);
        }
        assert_eq!(serde_json::to_value(kind).unwrap(), canonical);
    }

    #[test]
    fn turn_kind_default_is_regular() {
        assert_eq!(TurnKind::default(), TurnKind::Regular);
    }
}
