use std::collections::HashMap;

use super::*;
use chrono::Utc;
use devo_protocol::native::ids::{
    ItemId as NativeItemId, SessionId as NativeSessionId, TurnId as NativeTurnId,
};
use devo_protocol::native::item::{
    ApprovalDecision, ApprovalDecisionKind, ApprovalDecisionSource, ApprovalScope, ApprovalTarget,
    FileChangeEntry, Item, ItemEnvelope, ItemState, UserQuestion, UserQuestionOption,
};

impl ServerRuntime {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn persist_completed_approval_item(
        &self,
        session_id: NativeSessionId,
        turn_id: NativeTurnId,
        item_id: NativeItemId,
        seq: u64,
        approval_id: &str,
        request: &devo_core::tools::ToolPermissionRequest,
        decision: ApprovalDecisionKind,
        source: ApprovalDecisionSource,
    ) {
        let now = Utc::now();
        let item = approval_envelope(
            item_id,
            session_id,
            turn_id,
            seq,
            1,
            now,
            now,
            ItemState::Completed,
            approval_id,
            request,
            &[],
            Some(ApprovalDecision {
                decision,
                scope: ApprovalScope::Once,
                decision_source: source,
                decided_at: now,
            }),
        );
        self.persist_native_active_turn_item(item).await;
    }

    pub(super) async fn persist_file_change_item(
        &self,
        session_id: NativeSessionId,
        turn_id: NativeTurnId,
        item_id: NativeItemId,
        seq: u64,
        call_id: String,
        changes: &[FileChangeEntry],
    ) {
        let now = Utc::now();
        let item = ItemEnvelope {
            id: item_id,
            session_id,
            turn_id,
            seq,
            revision: 2,
            created_at: now,
            updated_at: now,
            state: ItemState::Completed,
            item: Item::FileChange {
                call_id,
                changes: changes.to_vec(),
                sandbox: None,
            },
            parent_id: None,
        };
        self.persist_native_active_turn_item(item).await;
    }

    /// Resolve Native session/turn ids for interaction-item persistence.
    /// Prefers the live turn-inline snapshot.
    pub(super) async fn native_session_turn_ids(
        &self,
        session_id: SessionId,
        turn_id: TurnId,
    ) -> (NativeSessionId, NativeTurnId) {
        if let Some(stream) = self.active_stream_state(session_id).await {
            let stream = stream.lock().await;
            if let Some(inline) = stream.turn_inline.as_ref()
                && inline.turn_id == turn_id
            {
                return (inline.summary.native.id, inline.turn_id);
            }
        }
        (session_id, turn_id)
    }

    /// Persist a Native item for the active turn.
    async fn persist_native_active_turn_item(&self, item: ItemEnvelope) -> bool {
        let session_id = item.session_id;
        let rollout_path = if let Some(stream) = self.active_stream_state(session_id).await {
            let stream = stream.lock().await;
            stream
                .turn_inline
                .as_ref()
                .and_then(|inline| inline.rollout_path.clone())
        } else {
            None
        };
        let rollout_path = match rollout_path {
            Some(path) => path,
            None => {
                let Some(handle) = self.session(session_id).await else {
                    tracing::warn!(
                        session_id = %session_id,
                        "interaction item session id is not addressable for persistence"
                    );
                    return false;
                };
                let Some(path) = handle.rollout_path().await.flatten() else {
                    return false;
                };
                path
            }
        };
        match self
            .rollout_store
            .append_canonical_item_at(&rollout_path, item)
        {
            Ok(()) => true,
            Err(error) => {
                tracing::warn!(
                    session_id = %session_id,
                    error = %error,
                    "failed to persist canonical interaction item"
                );
                false
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn approval_envelope(
    item_id: NativeItemId,
    session_id: NativeSessionId,
    turn_id: NativeTurnId,
    seq: u64,
    revision: u32,
    created_at: chrono::DateTime<Utc>,
    updated_at: chrono::DateTime<Utc>,
    state: ItemState,
    approval_id: &str,
    request: &devo_core::tools::ToolPermissionRequest,
    available_scopes: &[String],
    decision: Option<ApprovalDecision>,
) -> ItemEnvelope {
    ItemEnvelope {
        id: item_id,
        session_id,
        turn_id,
        seq,
        revision,
        created_at,
        updated_at,
        state,
        item: Item::Approval {
            approval_id: approval_id.to_owned(),
            target_item_id: None,
            action_summary: request.action_summary.clone(),
            justification: request.justification.clone().unwrap_or_default(),
            resource: Some(format!("{:?}", request.resource)),
            available_scopes: available_scopes.to_vec(),
            command_pattern: request.command_pattern.clone(),
            command_prefix: request.command_prefix.clone(),
            target: request
                .path
                .as_ref()
                .map(|path| ApprovalTarget::Path { path: path.clone() })
                .or_else(|| {
                    request
                        .host
                        .clone()
                        .map(|host| ApprovalTarget::Host { host })
                })
                .or_else(|| {
                    request
                        .target
                        .clone()
                        .map(|command| ApprovalTarget::Command { command })
                }),
            decision,
        },
        parent_id: None,
    }
}

/// A process restart loses every receiver. Close only the last revision
/// of each interaction in this session, including old shared child journals.
pub(super) fn expired_controls(session: SessionId, items: &[ItemEnvelope]) -> Vec<ItemEnvelope> {
    let mut latest = HashMap::new();
    for item in items {
        if item.session_id == session
            && matches!(
                item.item,
                Item::UserInputRequest { .. } | Item::Approval { .. }
            )
        {
            latest.insert(item.id, item);
        }
    }
    let mut interrupted = latest
        .into_values()
        .filter(|item| item.state == ItemState::Waiting)
        .map(|item| ItemEnvelope {
            state: ItemState::Interrupted,
            revision: item.revision + 1,
            updated_at: Utc::now(),
            ..item.clone()
        })
        .collect::<Vec<_>>();
    interrupted.sort_by_key(|item| item.seq);
    interrupted
}

pub(super) fn native_questions(
    questions: &[devo_protocol::RequestUserInputQuestion],
) -> Vec<UserQuestion> {
    questions
        .iter()
        .map(|question| UserQuestion {
            id: question.id.clone(),
            header: question.header.clone(),
            question: question.question.clone(),
            is_other: question.is_other,
            is_secret: question.is_secret,
            options: question.options.as_ref().map(|options| {
                options
                    .iter()
                    .map(|option| UserQuestionOption {
                        label: option.label.clone(),
                        description: option.description.clone(),
                    })
                    .collect()
            }),
        })
        .collect()
}

#[cfg(test)]
pub(super) fn core_item_id_from_native(
    native: &devo_protocol::native::ids::ItemId,
) -> Option<devo_core::ItemId> {
    // Opaque IDs are shared; any non-empty string form is accepted.
    Some(*native)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;
    use uuid::Uuid;

    fn waiting_envelope(
        request_id: &str,
        session_id: SessionId,
        turn_id: TurnId,
        revision: u32,
        state: ItemState,
        answers: Option<serde_json::Value>,
    ) -> ItemEnvelope {
        let now = Utc::now();
        // test fixture: bare UUID wire form via from_legacy_uuid
        ItemEnvelope {
            id: NativeItemId::new(),
            session_id,
            turn_id,
            seq: u64::from(revision),
            revision,
            created_at: now,
            updated_at: now,
            state,
            item: Item::UserInputRequest {
                request_id: request_id.to_string(),
                target_item_id: None,
                questions: vec![UserQuestion {
                    id: "environment".into(),
                    header: "Environment".into(),
                    question: "Where should this run?".into(),
                    is_other: false,
                    is_secret: false,
                    options: None,
                }],
                answers,
            },
            parent_id: None,
        }
    }

    #[test]
    fn restart_expires_only_the_last_waiting_revision_in_this_session() {
        let session = SessionId::new();
        let turn = TurnId::new();
        let question = waiting_envelope("q1", session, turn, 1, ItemState::Waiting, None);
        let answered = ItemEnvelope {
            state: ItemState::Completed,
            revision: 2,
            ..question.clone()
        };
        let other = waiting_envelope("q1", SessionId::new(), turn, 1, ItemState::Waiting, None);
        let second = waiting_envelope("q1", session, turn, 1, ItemState::Waiting, None);
        let mut history = vec![question, answered, other, second.clone()];
        let expired = expired_controls(session, &history);
        assert_eq!(expired.len(), 1);
        assert_eq!(
            expired[0],
            ItemEnvelope {
                state: ItemState::Interrupted,
                revision: 2,
                updated_at: expired[0].updated_at,
                ..second
            }
        );
        history.extend(expired);
        assert_eq!(expired_controls(session, &history), Vec::new());
    }

    #[test]
    fn core_item_id_from_native_accepts_legacy_and_prefixed_ids() {
        let legacy = Uuid::now_v7();
        let legacy_id = NativeItemId::from_legacy_uuid(legacy);
        let core_id = super::core_item_id_from_native(&legacy_id).expect("legacy uuid");
        assert_eq!(core_id, legacy_id);
        assert!(super::core_item_id_from_native(&NativeItemId::new()).is_some());
    }
}
