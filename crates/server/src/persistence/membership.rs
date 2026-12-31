//! Versioned directory of logical sessions in a physical journal.
//! Startup may seed this cache only when its lenient scan decoded every row.
//! A miss uses the same strict validation as resume.

use super::*;

#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct JournalMembership {
    pub(super) sessions: HashSet<SessionId>,
    // Keep every header in journal order. Deletion needs historical edges,
    // including tombstoned children, while parent lookup uses the last header.
    #[serde(default)]
    pub(super) lineage: Vec<(SessionId, Option<SessionId>)>,
    pub(super) deleted: HashSet<SessionId>,
    pub(super) finished_children: HashMap<SessionId, ChildRegistration>,
    goal_sessions: HashSet<SessionId>,
}

#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct MembershipScan {
    pub(super) index: JournalMembership,
    children: child_recovery::ChildScan,
}

impl JournalMembership {
    pub(super) fn record_header(&mut self, session: &devo_protocol::native::session::Session) {
        self.sessions.insert(session.id);
        let parent = session.parent.as_ref().map(|parent| {
            let devo_protocol::native::session::SessionParent::Agent { session_id, .. } = parent;
            *session_id
        });
        self.lineage.push((session.id, parent));
    }
}

impl MembershipScan {
    pub(super) fn observe(&mut self, line: &RolloutLine) {
        self.children.observe(line);
        match line {
            RolloutLine::SessionMeta { session, .. } => {
                self.index.record_header(session);
            }
            RolloutLine::Internal {
                session_id,
                entry: InternalRecord::SessionDeleted { .. },
                ..
            } => {
                self.index.deleted.insert(*session_id);
            }
            RolloutLine::Internal {
                session_id,
                entry: InternalRecord::GoalState { .. },
                ..
            } => {
                self.index.goal_sessions.insert(*session_id);
            }
            _ => {}
        }
    }

    pub(super) fn finish(mut self) -> JournalMembership {
        self.index.finished_children = self.children.finished(&self.index.deleted);
        self.index
    }
}

impl RolloutStore {
    pub(crate) fn prepare_journal_histories(
        &self,
        path: &Path,
        stop: &tokio_util::sync::CancellationToken,
    ) {
        let Some(index) = self.projected_membership(path) else {
            return;
        };
        for &id in index.sessions.difference(&index.deleted) {
            if stop.is_cancelled() {
                break;
            }
            self.prepare_history(path, id, stop);
        }
    }

    /// Strict membership scan for one journal/session using the same fail-closed
    /// rollout visitor as resume. The facts are independent. A deleted
    /// session still has a header, so a resolver can find its tombstone
    /// before falling back to an older copy of the journal.
    pub(crate) fn journal_session_membership(
        &self,
        rollout_path: &Path,
        session_id: &devo_protocol::native::ids::SessionId,
    ) -> Result<(bool, bool)> {
        let index = self.journal_membership_index(rollout_path)?;
        let deleted = index.deleted.contains(session_id);
        Ok((index.sessions.contains(session_id), deleted))
    }

    /// A strict membership pass already validated every row. A negative
    /// result avoids rereading a large shared journal for an absent goal.
    pub(crate) fn journal_has_goal_records(
        &self,
        path: &Path,
        session_id: SessionId,
    ) -> Result<bool> {
        Ok(self
            .journal_membership_index(path)?
            .goal_sessions
            .contains(&session_id))
    }

    pub(super) fn journal_membership_index(
        &self,
        rollout_path: &Path,
    ) -> Result<Arc<JournalMembership>> {
        let shared = self.shared_journal(rollout_path)?;
        let stamp = journal_stamp(rollout_path);
        if let Some((version, index)) = shared
            .membership
            .lock()
            .expect("journal membership")
            .as_ref()
            && stamp.matches(*version)
        {
            return Ok(Arc::clone(index));
        }

        if let Some(index) = self.projected_membership(rollout_path) {
            return Ok(index);
        }
        let mut scan = MembershipScan::default();
        visit_rollout_lines(rollout_path, "journal membership", |line| {
            scan.observe(&line);
            Ok(())
        })?;
        let index = Arc::new(scan.finish());
        if stamp.cacheable() && stamp.matches(journal_stamp(rollout_path)) {
            *shared.membership.lock().expect("journal membership") =
                Some((stamp, Arc::clone(&index)));
        }
        Ok(index)
    }
}
