//! Rebuild the cold child roster during the journal membership pass. Only
//! terminal children with no outstanding controls can skip actor hydration.

use super::*;
use devo_protocol::native::item::ItemState;
use devo_protocol::native::session::SessionParent;
use devo_protocol::native::turn::TurnStatus;

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ChildRegistration {
    pub(crate) session_id: SessionId,
    pub(crate) parent_session_id: SessionId,
    pub(crate) agent_path: Option<String>,
    pub(crate) nickname: Option<String>,
    pub(crate) role: Option<String>,
    pub(crate) spawned_at: chrono::DateTime<Utc>,
    pub(crate) latest_status: Option<TurnStatus>,
}

#[derive(Hash, PartialEq, Eq, Clone, serde::Serialize, serde::Deserialize)]
enum Control {
    Approval(String),
    Question(String),
}

/// No transcript, question bodies or checkpoint payloads survive the scan.
#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct ChildScan {
    children: HashMap<SessionId, ChildRegistration>,
    waiting: HashMap<SessionId, HashSet<Control>>,
    needs_replay: HashSet<SessionId>,
}

impl ChildScan {
    pub(super) fn observe(&mut self, line: &RolloutLine) {
        match line {
            RolloutLine::SessionMeta {
                session, extras, ..
            } => {
                let Some(SessionParent::Agent {
                    session_id: parent,
                    role,
                }) = &session.parent
                else {
                    self.children.remove(&session.id);
                    return;
                };
                // Later cwd/ACP headers omit persistence extras. Keep the
                // original agent address even when the session title changes.
                let previous = self.children.remove(&session.id);
                let agent_path = extras
                    .as_ref()
                    .and_then(|e| e.agent_path.clone())
                    .or_else(|| previous.as_ref().and_then(|child| child.agent_path.clone()));
                let nickname = extras
                    .as_ref()
                    .and_then(|e| e.agent_nickname.clone())
                    .or_else(|| previous.as_ref().and_then(|child| child.nickname.clone()))
                    .or_else(|| session.title.clone());
                self.children.insert(
                    session.id,
                    ChildRegistration {
                        session_id: session.id,
                        parent_session_id: *parent,
                        agent_path,
                        nickname,
                        role: role.clone(),
                        spawned_at: session.created_at,
                        latest_status: previous.and_then(|child| child.latest_status),
                    },
                );
            }
            RolloutLine::Turn { turn, .. } => {
                if let Some(child) = self.children.get_mut(&turn.session_id) {
                    child.latest_status = Some(turn.status);
                }
            }
            RolloutLine::Item { item, .. } => {
                let (control, unanswered) = match &item.item {
                    NativeItem::Approval {
                        approval_id,
                        decision,
                        ..
                    } => (Control::Approval(approval_id.clone()), decision.is_none()),
                    NativeItem::UserInputRequest {
                        request_id,
                        answers,
                        ..
                    } => (Control::Question(request_id.clone()), answers.is_none()),
                    _ => return,
                };
                // Match the latest revision per request, as in interaction_items.
                // Nonterminal turns always replay, including decided approvals.
                let pending = self.waiting.entry(item.session_id).or_default();
                if item.state == ItemState::Waiting && unanswered {
                    pending.insert(control);
                } else {
                    pending.remove(&control);
                }
            }
            // A rollback can expose an earlier waiting revision. Leave all
            // branch semantics and decision reconciliation to normal replay.
            RolloutLine::SessionRollback { session_id, .. }
            | RolloutLine::Internal {
                session_id,
                entry: InternalRecord::TurnSuperseded(_),
                ..
            } => {
                self.needs_replay.insert(*session_id);
            }
            RolloutLine::SessionTitleUpdated {
                session_id, title, ..
            } => {
                if let Some(child) = self.children.get_mut(session_id)
                    && child.nickname.is_none()
                {
                    child.nickname = Some(title.clone());
                }
            }
            RolloutLine::Internal { .. }
            | RolloutLine::WorkspaceCheckpoint { .. }
            | RolloutLine::WorkspaceChange { .. }
            | RolloutLine::WorkspaceRestoreStarted { .. }
            | RolloutLine::WorkspaceRestoreCompleted { .. }
            | RolloutLine::CompactionSnapshot { .. } => {}
        }
    }

    pub(super) fn finished(
        mut self,
        deleted: &HashSet<SessionId>,
    ) -> HashMap<SessionId, ChildRegistration> {
        self.children.retain(|id, child| {
            !deleted.contains(id)
                && !self.needs_replay.contains(id)
                && self.waiting.get(id).is_none_or(HashSet::is_empty)
                && matches!(
                    child.latest_status,
                    Some(TurnStatus::Completed | TurnStatus::Failed | TurnStatus::Interrupted)
                )
        });
        self.children
    }
}

impl RolloutStore {
    /// Resolve all indexed siblings in a single validated snapshot per
    /// physical journal. Missing or stale evidence takes the full loader.
    pub(crate) fn finished_children(
        &self,
        parent: SessionId,
        children: &[SessionId],
        db: &Database,
    ) -> Result<HashMap<SessionId, (ChildRegistration, Option<PathBuf>)>> {
        let paths = db.list_rollout_paths()?;
        let mut groups = HashMap::<&PathBuf, Vec<SessionId>>::new();
        for id in children {
            if let Some(path) = paths.get(id) {
                groups.entry(path).or_default().push(*id);
            }
        }
        let mut finished = HashMap::new();
        for (path, ids) in groups {
            let index = match self.journal_membership_index(path) {
                Ok(index) => index,
                Err(error) => {
                    tracing::warn!(%error, path = %path.display(), "cannot read child roster for journal; falling back to full replay");
                    continue;
                }
            };
            for id in ids {
                if let Some(child) = index.finished_children.get(&id)
                    && child.parent_session_id == parent
                {
                    finished.insert(id, (child.clone(), self.session_dir_for(path, &id)));
                }
            }
        }
        Ok(finished)
    }
}
