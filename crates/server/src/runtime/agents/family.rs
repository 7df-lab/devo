//! Family membership is defined by session links. Display names can contain
//! slashes, and children of different parents can have identical nicknames.
use super::*;
use serde_json::Value;

impl ServerRuntime {
    /// Resuming a child directly restores the link to its parent without
    /// necessarily loading the parent actor. Resolve only that immediate
    /// parent for a report or observation, leaving other ancestors cold.
    pub(in crate::runtime) async fn restore_family_parent(
        self: &Arc<Self>,
        session_id: SessionId,
    ) -> Result<Option<SessionId>, String> {
        let Some((parent, _)) = self.child_parent_and_path(session_id).await else {
            return Ok(None);
        };
        if self.session(parent).await.is_none() {
            self.get_or_load_parent_session(parent)
                .await
                .map_err(|error| format!("restore parent {parent}: {error}"))?;
        }
        Ok(Some(parent))
    }

    pub(in crate::runtime) async fn observe_family_summaries(
        self: &Arc<Self>,
        session_id: SessionId,
    ) -> Result<Vec<Value>, String> {
        // Resume loads only the requested session and its immediate children.
        // Restore this coordinator's own workers and peers on first use.
        self.restore_direct_children(session_id).await?;
        if let Some(parent) = self.restore_family_parent(session_id).await? {
            self.restore_direct_children(parent).await?;
        }
        // Take one consistent snapshot of the family edges. Each coordinator
        // owns a separate direct-child registry, including nested agents.
        let mut members = vec![(session_id, "self")];
        {
            let registries = self.agent_registries.lock().await;
            if let Some((parent, siblings)) = registries
                .iter()
                .find(|(_, registry)| registry.child_to_parent.contains_key(&session_id))
            {
                members.push((*parent, "parent"));
                members.extend(
                    siblings
                        .children_of(parent)
                        .into_iter()
                        .filter(|id| *id != session_id)
                        .map(|id| (id, "sibling")),
                );
            }
            if let Some(children) = registries.get(&session_id) {
                members.extend(
                    children
                        .children_of(&session_id)
                        .into_iter()
                        .map(|id| (id, "child")),
                );
            }
        }
        let mut summaries = Vec::with_capacity(members.len());
        for (id, relationship) in members {
            summaries.push(self.observe_summary_for(id, relationship).await);
        }
        Ok(summaries)
    }
}

/// Prefer exact addresses over convenience suffixes. Preserve ties so callers
/// reject ambiguous targets instead of guessing where to send a message.
pub(in crate::runtime) fn matching_family_agents(
    candidates: impl IntoIterator<Item = Value>,
    target: &str,
) -> Vec<Value> {
    #[derive(PartialEq, Eq, PartialOrd, Ord)]
    enum Match {
        Suffix,
        CaseInsensitive,
        Exact,
        SessionId,
    }
    let mut best = Match::Suffix;
    let mut matches = Vec::new();
    let suffix = target.to_ascii_lowercase();
    for agent in candidates {
        let id = agent["sessionId"].as_str().unwrap_or_default();
        let name = agent["sessionName"].as_str().unwrap_or_default();
        let path = agent["agentPath"].as_str().unwrap_or_default();
        let quality = if id.eq_ignore_ascii_case(target) {
            Match::SessionId
        } else if name == target || path == target {
            Match::Exact
        } else if name.eq_ignore_ascii_case(target) || path.eq_ignore_ascii_case(target) {
            Match::CaseInsensitive
        } else if path.ends_with(target) || id.to_ascii_lowercase().ends_with(&suffix) {
            Match::Suffix
        } else {
            continue;
        };
        if quality > best {
            matches.clear();
            best = quality;
        } else if quality < best {
            continue;
        }
        matches.push(agent);
    }
    matches
}
