//! Goal lifecycle handlers — create, pause, resume, complete, cancel, clear.
//!
//! Implements L3-BEH-SERVER-004 client protocol surface.
#![allow(dead_code)]

use devo_protocol::GoalCreateParams;
use devo_protocol::GoalSetParams;
use devo_protocol::SessionId;
use devo_protocol::validate_thread_goal_objective;
use devo_protocol::validate_thread_goal_token_budget;
use serde::{Deserialize, Serialize};

use crate::goal::{Goal, GoalAction, GoalError, GoalMutation, GoalStatus};
#[cfg(test)]
use crate::goal::{GoalBudget, GoalId, GoalUsage};

// ── Goal State Store (in-memory placeholder) ───────────────────────

/// In-memory goal store for a single session.
#[derive(Debug, Clone, Default)]
pub struct GoalStore {
    pub active_goal: Option<Goal>,
}

impl GoalStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self) -> Option<&Goal> {
        self.active_goal.as_ref()
    }

    pub fn get_mut(&mut self) -> Option<&mut Goal> {
        self.active_goal.as_mut()
    }

    pub fn create(&mut self, params: GoalCreateParams) -> Result<Goal, GoalError> {
        if self.active_goal.is_some() && !params.replace_existing {
            return Err(GoalError::AlreadyActive);
        }
        let goal = Goal::from_create_params(params)?;
        let result = goal.clone();
        self.active_goal = Some(goal);
        Ok(result)
    }

    /// Legacy v1 wire `goal/set`: ThreadGoalStatus is converted at this
    /// boundary only. Native in-place edits use [`Self::patch`].
    pub fn set(&mut self, params: GoalSetParams) -> Result<Goal, GoalError> {
        self.patch(
            params.objective,
            params.status.map(crate::goal::goal_status_from_thread),
            params.token_budget,
            /*allow_create*/ true,
            params.session_id,
        )
    }

    /// In-place goal edit on live `GoalStatus` (Native `session/goal/update`).
    /// When `allow_create` is false, missing goals fail with NotFound.
    pub fn patch(
        &mut self,
        objective: Option<String>,
        status: Option<GoalStatus>,
        token_budget: Option<i64>,
        allow_create: bool,
        session_id: SessionId,
    ) -> Result<Goal, GoalError> {
        validate_thread_goal_token_budget(token_budget).map_err(GoalError::InvalidObjective)?;

        if let Some(objective) = objective.as_deref() {
            let objective = objective.trim();
            validate_thread_goal_objective(objective).map_err(GoalError::InvalidObjective)?;

            if let Some(goal) = self.active_goal.as_mut() {
                goal.objective = objective.to_string();
                apply_goal_update(goal, status, token_budget);
                goal.updated_at = chrono::Utc::now();
                return Ok(goal.clone());
            }

            if !allow_create {
                return Err(GoalError::NotFound("current".to_string()));
            }

            let mut goal = Goal::from_create_params(GoalCreateParams {
                session_id,
                objective: objective.to_string(),
                token_budget,
                replace_existing: false,
            })?;
            if let Some(status) = status {
                goal.status = status;
                apply_goal_budget_limit(&mut goal);
            }
            let result = goal.clone();
            self.active_goal = Some(goal);
            return Ok(result);
        }

        let Some(goal) = self.active_goal.as_mut() else {
            return Err(GoalError::NotFound("current".to_string()));
        };
        if status.is_none() && token_budget.is_none() {
            return Err(GoalError::InvalidTransition);
        }
        apply_goal_update(goal, status, token_budget);
        goal.updated_at = chrono::Utc::now();
        Ok(goal.clone())
    }

    pub fn mutate(&mut self, mutation: GoalMutation) -> Result<Goal, GoalError> {
        if self.active_goal.is_none() {
            return Err(GoalError::NotFound(mutation.goal_id.to_string()));
        }
        let mut goal = self.active_goal.take().unwrap();

        if goal.goal_id != mutation.goal_id {
            self.active_goal = Some(goal);
            return Err(GoalError::NotFound(mutation.goal_id.to_string()));
        }

        match mutation.action {
            GoalAction::Pause => {
                if goal.status != GoalStatus::Active {
                    self.active_goal = Some(goal);
                    return Err(GoalError::InvalidTransition);
                }
                goal.status = GoalStatus::Paused;
            }
            GoalAction::Resume => {
                if goal.status != GoalStatus::Paused && goal.status != GoalStatus::Blocked {
                    self.active_goal = Some(goal);
                    return Err(GoalError::InvalidTransition);
                }
                goal.status = GoalStatus::Active;
            }
            GoalAction::Complete { summary } => {
                if goal.status.is_terminal() {
                    self.active_goal = Some(goal);
                    return Err(GoalError::InvalidTransition);
                }
                goal.status = GoalStatus::Completed;
                goal.verification_summary = summary;
            }
            GoalAction::Fail { reason } => {
                if goal.status.is_terminal() {
                    self.active_goal = Some(goal);
                    return Err(GoalError::InvalidTransition);
                }
                goal.status = GoalStatus::Failed;
                goal.blocker_summary = Some(reason);
            }
            GoalAction::Block { reason } => {
                if goal.status != GoalStatus::Active {
                    self.active_goal = Some(goal);
                    return Err(GoalError::InvalidTransition);
                }
                goal.status = GoalStatus::Blocked;
                goal.blocker_summary = Some(reason);
            }
            GoalAction::Cancel => {
                if goal.status.is_terminal() {
                    self.active_goal = Some(goal);
                    return Err(GoalError::InvalidTransition);
                }
                goal.status = GoalStatus::Canceled;
            }
            GoalAction::Clear => {
                self.active_goal = None;
                return Ok(goal);
            }
        }
        goal.updated_at = chrono::Utc::now();
        let result = goal.clone();
        self.active_goal = Some(goal);
        Ok(result)
    }

    pub fn set_status(&mut self, status: GoalStatus) -> Result<Goal, GoalError> {
        let Some(goal) = self.active_goal.as_mut() else {
            return Err(GoalError::NotFound("current".to_string()));
        };
        goal.status = status;
        goal.updated_at = chrono::Utc::now();
        Ok(goal.clone())
    }

    pub fn clear(&mut self) -> bool {
        self.active_goal.take().is_some()
    }
}

fn apply_goal_update(goal: &mut Goal, status: Option<GoalStatus>, token_budget: Option<i64>) {
    if let Some(token_budget) = token_budget {
        goal.budget.token_budget = Some(token_budget);
    }
    if let Some(status) = status {
        goal.status = status;
    }
    apply_goal_budget_limit(goal);
}

fn apply_goal_budget_limit(goal: &mut Goal) {
    if goal.status == GoalStatus::Active
        && goal
            .budget
            .token_budget
            .is_some_and(|budget| goal.usage.tokens_used >= budget)
    {
        goal.status = GoalStatus::BudgetLimited;
    }
}

// ── Handler Params / Results ───────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalPauseParams {
    pub session_id: SessionId,
    pub goal_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalResumeParams {
    pub session_id: SessionId,
    pub goal_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalCompleteParams {
    pub session_id: SessionId,
    pub goal_id: String,
    #[serde(default)]
    pub verification_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalClearParams {
    pub session_id: SessionId,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalActionResult {
    pub goal_id: String,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalStatusResult {
    pub goal: Option<GoalProjection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalProjection {
    pub goal_id: String,
    pub objective: String,
    pub status: String,
    pub turns_used: u32,
    pub tokens_used: i64,
    pub progress_summary: Option<String>,
}

impl From<&Goal> for GoalProjection {
    fn from(g: &Goal) -> Self {
        Self {
            goal_id: g.goal_id.to_string(),
            objective: g.objective.clone(),
            status: format!("{:?}", g.status).to_lowercase(),
            turns_used: g.usage.turns_used,
            tokens_used: g.usage.tokens_used,
            progress_summary: g.progress_summary.clone(),
        }
    }
}

// ── Tests ───────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use GoalStatus::{
        Active, Blocked, BudgetLimited, Canceled, Cleared, Completed, Failed, Paused, UsageLimited,
    };
    use pretty_assertions::assert_eq;

    const TERMINAL: [GoalStatus; 6] = [
        BudgetLimited,
        UsageLimited,
        Completed,
        Failed,
        Canceled,
        Cleared,
    ];

    /// Verifies: kernel `goal.create` refuses to displace a pending goal
    /// (active/paused/blocked/limited) — the SKILL contract — and replaces a
    /// terminal goal.
    #[tokio::test]
    async fn kernel_goal_create_guard() -> anyhow::Result<()> {
        let data_root = tempfile::tempdir()?;
        let runtime = crate::test_support::TestRuntime::noop()
            .db_file("kernel_goal_create_guard.db")
            .runtime(data_root.path());
        let sid = SessionId::new();
        {
            let mut stores = runtime.goal_stores.lock().await;
            stores
                .entry(sid)
                .or_insert_with(GoalStore::new)
                .create(GoalCreateParams {
                    session_id: sid,
                    objective: "first goal".into(),
                    token_budget: None,
                    replace_existing: true,
                })?;
        }
        let reply = runtime
            .host_goal_create(
                sid.as_ref(),
                &serde_json::json!({ "objective": "second goal" }),
            )
            .await;
        assert_eq!(reply["status"], "error");
        assert!(
            reply["error"]
                .as_str()
                .is_some_and(|e| e.contains("pending")),
            "expected pending refusal, got {reply}"
        );
        Ok(())
    }

    fn make_params() -> GoalCreateParams {
        GoalCreateParams {
            session_id: SessionId::new(),
            objective: "Refactor auth".into(),
            token_budget: Some(100_000),
            replace_existing: false,
        }
    }

    #[test]
    fn duplicate_creation_and_stale_mutations_preserve_the_current_goal() {
        let mut store = GoalStore::new();
        let params = make_params();
        let goal = store.create(params.clone()).unwrap();
        assert_eq!(goal.status, GoalStatus::Active);
        assert_eq!(store.get(), Some(&goal));
        assert!(matches!(
            store.create(params),
            Err(GoalError::AlreadyActive)
        ));
        assert_eq!(store.get(), Some(&goal));
        let stale_id = GoalId::new();
        let stale = GoalMutation {
            goal_id: stale_id,
            action: GoalAction::Clear,
        };
        assert!(
            matches!(store.mutate(stale), Err(GoalError::NotFound(id)) if id == stale_id.to_string())
        );
        assert_eq!(store.get(), Some(&goal));
        assert!(store.clear());
        assert_eq!(store.get(), None);
        assert!(!store.clear());
    }

    #[test]
    fn mutations_follow_the_goal_transition_table() {
        use GoalAction::{Block, Cancel, Clear, Complete, Fail, Pause, Resume};

        // All nine stored states, all seven actions. Clear removes the record
        // even when no further lifecycle transitions are legal.
        let live = [Active, Paused, Blocked];
        let block = Block {
            reason: "waiting".into(),
        };
        let fail = Fail {
            reason: "failed".into(),
        };
        let verified = Complete {
            summary: Some("verified".into()),
        };
        let transitions: [(GoalAction, &[GoalStatus], GoalStatus); 7] = [
            (Pause, &[Active], Paused),
            (Resume, &[Paused, Blocked], Active),
            (block, &[Active], Blocked),
            (Complete { summary: None }, &live, Completed),
            (verified, &live, Completed),
            (fail, &live, Failed),
            (Cancel, &live, Canceled),
        ];
        let mut before = Goal::from_create_params(make_params()).unwrap();
        before.usage.tokens_used = 1_500;
        let goal_id = before.goal_id;
        for source in live.into_iter().chain(TERMINAL) {
            before.status = source;
            assert_eq!(source.is_terminal(), TERMINAL.contains(&source));
            let initial = GoalStore {
                active_goal: Some(before.clone()),
            };
            for (action, allowed, destination) in &transitions {
                let mut store = initial.clone();
                let result = store.mutate(GoalMutation {
                    goal_id,
                    action: action.clone(),
                });
                if !allowed.contains(&source) {
                    assert!(
                        matches!(result, Err(GoalError::InvalidTransition)),
                        "{source:?} {action:?}"
                    );
                    assert_eq!(store.get(), Some(&before), "{source:?} {action:?}");
                    continue;
                }
                let changed = result.unwrap();
                let mut expected = Goal {
                    status: *destination,
                    updated_at: changed.updated_at,
                    ..before.clone()
                };
                match action {
                    Block { reason } | Fail { reason } => {
                        expected.blocker_summary = Some(reason.clone())
                    }
                    Complete { summary } => expected.verification_summary = summary.clone(),
                    Pause | Resume | Cancel | Clear => {}
                }
                assert_eq!(changed, expected, "{source:?} {action:?}");
                assert_eq!(store.get(), Some(&expected));
            }
            let mut store = initial;
            let clear = GoalMutation {
                goal_id,
                action: Clear,
            };
            assert_eq!(store.mutate(clear).unwrap(), before);
            assert_eq!(store.get(), None);
        }
    }

    #[test]
    fn direct_status_updates_can_reactivate_terminal_goals() {
        let mut store = GoalStore::new();
        let mut original = store.create(make_params()).unwrap();
        let goal_id = original.goal_id;
        for (action, status) in [
            (GoalAction::Pause, Paused),
            (GoalAction::Resume, Active),
            (GoalAction::Complete { summary: None }, Completed),
        ] {
            let changed = store.mutate(GoalMutation { goal_id, action }).unwrap();
            assert_eq!(changed.status, status);
            assert_eq!(store.get(), Some(&changed));
        }
        let completed = store.get().cloned();
        let pause = GoalMutation {
            goal_id,
            action: GoalAction::Pause,
        };
        assert!(matches!(
            store.mutate(pause),
            Err(GoalError::InvalidTransition)
        ));
        assert_eq!(store.get(), completed.as_ref());
        for status in TERMINAL {
            assert_eq!(store.set_status(status).unwrap().status, status);
            let restored = store.set_status(GoalStatus::Active).unwrap();
            original.updated_at = restored.updated_at;
            assert_eq!(restored, original);
            assert_eq!(store.get(), Some(&original));
        }
    }

    #[test]
    fn goal_set_updates_objective_without_resetting_usage() {
        let mut store = GoalStore::new();
        let session_id = store.create(make_params()).unwrap().session_id;
        let goal = store.active_goal.as_mut().expect("goal");
        goal.usage.tokens_used = 1_500;
        goal.usage.time_used_seconds = 42;
        let before = goal.clone();

        let updated = store
            .set(GoalSetParams {
                session_id,
                objective: Some("Refactor auth and payments".into()),
                status: Some(devo_protocol::ThreadGoalStatus::Paused),
                token_budget: Some(80_000),
            })
            .expect("set");

        let expected = Goal {
            objective: "Refactor auth and payments".into(),
            status: GoalStatus::Paused,
            budget: GoalBudget {
                token_budget: Some(80_000),
                ..GoalBudget::default()
            },
            updated_at: updated.updated_at,
            ..before
        };
        assert_eq!(updated, expected);
        assert_eq!(store.get(), Some(&expected));
    }

    #[test]
    fn goal_projection_from_goal() {
        let goal = Goal {
            usage: GoalUsage {
                turns_used: 3,
                tokens_used: 1500,
                time_used_seconds: 0,
            },
            progress_summary: Some("making progress".into()),
            ..Goal::from_create_params(make_params()).unwrap()
        };
        let proj = GoalProjection::from(&goal);
        assert_eq!(proj.turns_used, 3);
        assert_eq!(proj.tokens_used, 1500);
        assert_eq!(proj.progress_summary.as_deref(), Some("making progress"));
        assert_eq!(proj.goal_id, goal.goal_id.to_string());
        assert_eq!(proj.objective, goal.objective);
    }
}
