use std::collections::HashMap;
use std::sync::Arc;

use devo_protocol::native::ids::SessionId;
use devo_protocol::native::ids::TurnId;
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

use super::session_actor::state::{SessionStreamState, SpawnSnapshot};

/// Runtime coordination for an in-flight turn (cancel, abort, spawn/stream mirrors).
///
/// Durable session fields remain on `SessionActorState`; turn I/O runs on a
/// spawned task with a `TurnWorkingSet` and merges back through `MergeTurn`.
pub(crate) struct ActiveTurnExecution {
    pub turn: Option<devo_protocol::native::turn::Turn>,
    pub cancel_token: Option<CancellationToken>,
    pub abort_handle: Option<tokio::task::AbortHandle>,
    pub connection_id: Option<u64>,
    pub spawn_snapshots: HashMap<TurnId, Arc<SpawnSnapshot>>,
    pub stream: Option<Arc<tokio::sync::Mutex<SessionStreamState>>>,
    /// Turn owning the live user-text projection. Event deduplication uses provenance and ID.
    pub active_user_text_turn_id: Option<TurnId>,
    /// User text admitted to this turn; cleared when the turn becomes terminal.
    pub active_user_texts: Vec<String>,
    /// Explicit host goal activation retained until this turn finishes merging.
    goal_continuation_requested: bool,
}

/// Unified registry replacing the scattered `active_turn_*`, `active_tasks`,
/// `active_stream_states`, and `active_spawn_snapshots` maps.
#[derive(Default)]
pub(crate) struct ActiveTurnRegistry {
    turns: Mutex<HashMap<SessionId, ActiveTurnExecution>>,
    released: Notify,
}

impl ActiveTurnRegistry {
    /// Waits for this execution's admission to be released after its actor merge.
    /// A later turn must not extend the wait or be canceled by the caller.
    pub(crate) async fn wait_for_turn_release(&self, session_id: SessionId, turn_id: TurnId) {
        loop {
            let released = self.released.notified();
            tokio::pin!(released);
            // Register before reading the predicate so cleanup cannot be lost
            // between the registry read and the first poll of the notification.
            released.as_mut().enable();
            if self.active_turn_id(session_id).await != Some(turn_id) {
                return;
            }
            released.await;
        }
    }

    fn entry(_session_id: &SessionId) -> ActiveTurnExecution {
        ActiveTurnExecution {
            turn: None,
            cancel_token: None,
            abort_handle: None,
            connection_id: None,
            spawn_snapshots: HashMap::new(),
            stream: None,
            active_user_text_turn_id: None,
            active_user_texts: Vec::new(),
            goal_continuation_requested: false,
        }
    }

    pub(crate) async fn active_turn_id(&self, session_id: SessionId) -> Option<TurnId> {
        self.turns
            .lock()
            .await
            .get(&session_id)
            .and_then(|execution| execution.turn.as_ref().map(|turn| turn.id))
    }

    pub(crate) async fn active_turn(
        &self,
        session_id: SessionId,
    ) -> Option<devo_protocol::native::turn::Turn> {
        self.turns
            .lock()
            .await
            .get(&session_id)
            .and_then(|execution| execution.turn.clone())
    }

    /// Snapshot of in-flight turn ids for list enrichment (one lock).
    pub(crate) async fn active_turn_ids(&self) -> HashMap<SessionId, TurnId> {
        self.turns
            .lock()
            .await
            .iter()
            .filter_map(|(session_id, execution)| {
                execution.turn.as_ref().map(|turn| (*session_id, turn.id))
            })
            .collect()
    }

    pub(crate) async fn active_connection_id(&self, session_id: SessionId) -> Option<u64> {
        self.turns
            .lock()
            .await
            .get(&session_id)
            .and_then(|execution| execution.connection_id)
    }

    #[cfg(test)]
    pub(crate) async fn active_user_texts(
        &self,
        session_id: SessionId,
        turn_id: TurnId,
    ) -> Vec<String> {
        self.turns
            .lock()
            .await
            .get(&session_id)
            .filter(|execution| execution.active_user_text_turn_id == Some(turn_id))
            .map(|execution| execution.active_user_texts.clone())
            .unwrap_or_default()
    }

    /// Seeds text before turn task registration or records input accepted by a live turn.
    pub(crate) async fn add_active_user_text(
        &self,
        session_id: SessionId,
        turn_id: TurnId,
        text: String,
    ) {
        let mut turns = self.turns.lock().await;
        let execution = turns
            .entry(session_id)
            .or_insert_with(|| Self::entry(&session_id));
        if execution
            .turn
            .as_ref()
            .is_some_and(|turn| turn.id != turn_id)
        {
            return;
        }
        if execution.active_user_text_turn_id != Some(turn_id) {
            execution.active_user_text_turn_id = Some(turn_id);
            execution.active_user_texts.clear();
        }
        if !execution.active_user_texts.contains(&text) {
            execution.active_user_texts.push(text);
        }
    }

    pub(crate) async fn cancel_token(&self, session_id: SessionId) -> Option<CancellationToken> {
        self.turns
            .lock()
            .await
            .get(&session_id)
            .and_then(|execution| execution.cancel_token.clone())
    }

    pub(crate) async fn insert_cancel_token(
        &self,
        session_id: SessionId,
        token: CancellationToken,
    ) {
        self.turns
            .lock()
            .await
            .entry(session_id)
            .or_insert_with(|| Self::entry(&session_id))
            .cancel_token = Some(token);
    }

    pub(crate) async fn register_turn(
        &self,
        session_id: SessionId,
        turn: devo_protocol::native::turn::Turn,
    ) {
        let mut turns = self.turns.lock().await;
        let execution = turns
            .entry(session_id)
            .or_insert_with(|| Self::entry(&session_id));
        if execution.active_user_text_turn_id != Some(turn.id) {
            execution.active_user_text_turn_id = Some(turn.id);
            execution.active_user_texts.clear();
        }
        let changed = execution
            .turn
            .as_ref()
            .is_some_and(|previous| previous.id != turn.id);
        execution.turn = Some(turn);
        drop(turns);
        if changed {
            self.released.notify_waiters();
        }
    }

    /// Claims a session for an in-flight turn when no active execution exists.
    pub(crate) async fn try_claim_session(
        &self,
        session_id: SessionId,
        turn: devo_protocol::native::turn::Turn,
    ) -> bool {
        let mut turns = self.turns.lock().await;
        if turns.contains_key(&session_id) {
            return false;
        }
        let turn_id = turn.id;
        let execution = turns
            .entry(session_id)
            .or_insert_with(|| Self::entry(&session_id));
        execution.turn = Some(turn);
        execution.active_user_text_turn_id = Some(turn_id);
        execution.active_user_texts.clear();
        true
    }

    pub(crate) async fn set_abort_handle(
        &self,
        session_id: SessionId,
        abort_handle: tokio::task::AbortHandle,
    ) {
        if let Some(execution) = self.turns.lock().await.get_mut(&session_id) {
            execution.abort_handle = Some(abort_handle);
        }
    }

    pub(crate) async fn set_connection_id(&self, session_id: SessionId, connection_id: u64) {
        self.turns
            .lock()
            .await
            .entry(session_id)
            .or_insert_with(|| Self::entry(&session_id))
            .connection_id = Some(connection_id);
    }

    pub(crate) async fn abort_task(&self, session_id: SessionId) -> bool {
        let abort_handle = self
            .turns
            .lock()
            .await
            .get_mut(&session_id)
            .and_then(|execution| execution.abort_handle.take());
        if let Some(abort_handle) = abort_handle {
            abort_handle.abort();
            true
        } else {
            false
        }
    }

    pub(crate) async fn remove_cancel_token(&self, session_id: SessionId) {
        let mut turns = self.turns.lock().await;
        if let Some(execution) = turns.get_mut(&session_id) {
            execution.cancel_token = None;
            Self::maybe_remove_empty(&mut turns, &session_id);
        }
    }

    pub(crate) async fn remove_abort_handle(&self, session_id: SessionId) {
        let mut turns = self.turns.lock().await;
        if let Some(execution) = turns.get_mut(&session_id) {
            execution.abort_handle = None;
            Self::maybe_remove_empty(&mut turns, &session_id);
        }
    }

    /// Retains an explicit goal activation while a turn is still registered.
    /// Returns false once cleanup has made the session available for admission.
    pub(crate) async fn defer_goal_continuation(&self, session_id: SessionId) -> bool {
        let mut turns = self.turns.lock().await;
        let Some(execution) = turns
            .get_mut(&session_id)
            .filter(|entry| entry.turn.is_some())
        else {
            return false;
        };
        execution.goal_continuation_requested = true;
        true
    }

    /// Drops all runtime state for a session turn, including stream mirrors.
    /// Returns any explicit goal activation atomically with releasing admission.
    pub(crate) async fn clear_runtime_handles(&self, session_id: SessionId) -> bool {
        let activation = self
            .turns
            .lock()
            .await
            .remove(&session_id)
            .is_some_and(|execution| execution.goal_continuation_requested);
        self.released.notify_waiters();
        activation
    }

    pub(crate) async fn register_spawn_snapshot(
        &self,
        session_id: SessionId,
        turn_id: TurnId,
        snapshot: Arc<SpawnSnapshot>,
    ) {
        self.turns
            .lock()
            .await
            .entry(session_id)
            .or_insert_with(|| Self::entry(&session_id))
            .spawn_snapshots
            .insert(turn_id, snapshot);
    }

    pub(crate) async fn clear_spawn_snapshot(&self, session_id: SessionId, turn_id: TurnId) {
        let mut turns = self.turns.lock().await;
        if let Some(execution) = turns.get_mut(&session_id) {
            execution.spawn_snapshots.remove(&turn_id);
            Self::maybe_remove_empty(&mut turns, &session_id);
        }
    }

    pub(crate) async fn spawn_snapshot_for_session(
        &self,
        session_id: SessionId,
    ) -> Option<Arc<SpawnSnapshot>> {
        let turns = self.turns.lock().await;
        let execution = turns.get(&session_id)?;
        execution.spawn_snapshots.values().next().cloned()
    }

    pub(crate) async fn register_stream(
        &self,
        session_id: SessionId,
        stream: Arc<tokio::sync::Mutex<SessionStreamState>>,
    ) {
        self.turns
            .lock()
            .await
            .entry(session_id)
            .or_insert_with(|| Self::entry(&session_id))
            .stream = Some(stream);
    }

    pub(crate) async fn unregister_stream(&self, session_id: SessionId) {
        let mut turns = self.turns.lock().await;
        if let Some(execution) = turns.get_mut(&session_id) {
            execution.stream = None;
            Self::maybe_remove_empty(&mut turns, &session_id);
        }
    }

    pub(crate) async fn stream_state(
        &self,
        session_id: SessionId,
    ) -> Option<Arc<tokio::sync::Mutex<SessionStreamState>>> {
        self.turns
            .lock()
            .await
            .get(&session_id)
            .and_then(|execution| execution.stream.clone())
    }

    pub(crate) async fn remove_session(&self, session_id: SessionId) {
        self.turns.lock().await.remove(&session_id);
        self.released.notify_waiters();
    }

    pub(crate) async fn has_session(&self, session_id: SessionId) -> bool {
        self.turns.lock().await.contains_key(&session_id)
    }

    /// Route controls through the host connection, but always bind their
    /// lifetime to the exact execution that can consume the result.
    pub(crate) async fn interaction_owner(
        &self,
        session_id: SessionId,
        turn_id: TurnId,
    ) -> Result<CancellationToken, String> {
        self.turns
            .lock()
            .await
            .get(&session_id)
            .filter(|execution| {
                execution
                    .turn
                    .as_ref()
                    .is_some_and(|turn| turn.id == turn_id)
            })
            .and_then(|execution| execution.cancel_token.clone())
            .filter(|token| !token.is_cancelled())
            .ok_or_else(|| "interaction has no active owning turn".to_string())
    }

    pub(crate) async fn drop_connection_id(&self, connection_id: u64) {
        let mut turns = self.turns.lock().await;
        for execution in turns.values_mut() {
            if execution.connection_id == Some(connection_id) {
                execution.connection_id = None;
            }
        }
    }

    pub(crate) async fn copy_connection_from_parent(
        &self,
        child_session_id: SessionId,
        parent_session_id: SessionId,
    ) {
        let connection_id = self.active_connection_id(parent_session_id).await;
        if let Some(connection_id) = connection_id {
            self.set_connection_id(child_session_id, connection_id)
                .await;
        }
    }

    fn maybe_remove_empty(
        turns: &mut HashMap<SessionId, ActiveTurnExecution>,
        session_id: &SessionId,
    ) {
        let should_remove = turns.get(session_id).is_some_and(|execution| {
            execution.turn.is_none()
                && execution.cancel_token.is_none()
                && execution.abort_handle.is_none()
                && execution.connection_id.is_none()
                && execution.spawn_snapshots.is_empty()
                && execution.stream.is_none()
                && execution.active_user_text_turn_id.is_none()
                && execution.active_user_texts.is_empty()
                && !execution.goal_continuation_requested
        });
        if should_remove {
            turns.remove(session_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;
    use std::task::Poll;

    fn turn(session_id: SessionId) -> devo_protocol::native::turn::Turn {
        serde_json::from_value(serde_json::json!({
            "id": TurnId::new(), "sessionId": session_id, "sequence": 1,
            "kind": "regular", "status": "inProgress",
            "model": {"provider": "test", "model": "test-model"},
            "startedAt": chrono::Utc::now()
        }))
        .expect("test turn")
    }

    // Exhaust all 4^5 call orders from idle. Each call takes one registry lock,
    // so we check the serializations, not scheduler fairness or actor merge timing.
    #[tokio::test]
    async fn admission_and_deferred_goal_release_match_turn_history() {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        enum Action {
            Claim(usize),
            Defer,
            Release,
        }
        use Action::{Claim, Defer, Release};

        let session = SessionId::new();
        let turns = [turn(session), turn(session)];
        let actions = [Claim(0), Claim(1), Defer, Release];
        for mut index in 0..actions.len().pow(5) {
            let trace: [Action; 5] = std::array::from_fn(|_| {
                let action = actions[index % actions.len()];
                index /= actions.len();
                action
            });
            let registry = ActiveTurnRegistry::default();
            for (step, action) in trace.iter().copied().enumerate() {
                // The first claim since the last release owns the session.
                // Only activation requests *after* that claim count, once in total.
                let mut history = trace[..step]
                    .rsplit(|a| *a == Release)
                    .next()
                    .unwrap()
                    .iter();
                let owner = history.find_map(|a| match a {
                    Claim(i) => Some(turns[*i].id),
                    Defer | Release => None,
                });
                let (actual, expected) = match action {
                    Claim(i) => (
                        registry.try_claim_session(session, turns[i].clone()).await,
                        owner.is_none(),
                    ),
                    Defer => (
                        registry.defer_goal_continuation(session).await,
                        owner.is_some(),
                    ),
                    Release => (
                        registry.clear_runtime_handles(session).await,
                        history.as_slice().contains(&Defer),
                    ),
                };
                let next_owner = match action {
                    Claim(i) => owner.or(Some(turns[i].id)),
                    Defer => owner,
                    Release => None,
                };
                assert_eq!(
                    (actual, registry.active_turn_id(session).await),
                    (expected, next_owner),
                    "step {step} in {trace:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn user_input_requires_the_original_turn_and_a_live_cancellation_token() {
        let registry = ActiveTurnRegistry::default();
        let session = SessionId::new();
        let owner = turn(session);
        let id = owner.id;
        registry.register_turn(session, owner).await;
        assert!(registry.interaction_owner(session, id).await.is_err());
        let token = CancellationToken::new();
        registry.insert_cancel_token(session, token.clone()).await;
        assert!(registry.interaction_owner(session, id).await.is_ok());
        assert!(
            registry
                .interaction_owner(session, TurnId::new())
                .await
                .is_err()
        );
        token.cancel();
        assert!(registry.interaction_owner(session, id).await.is_err());
        registry.register_turn(session, turn(session)).await;
        registry
            .insert_cancel_token(session, CancellationToken::new())
            .await;
        assert!(registry.interaction_owner(session, id).await.is_err());
    }

    #[tokio::test]
    async fn release_wait_ignores_other_sessions_and_finishes_for_replaced_identity() {
        let registry = ActiveTurnRegistry::default();
        let session = SessionId::new();
        let original = turn(session);
        registry.register_turn(session, original.clone()).await;
        let wait = registry.wait_for_turn_release(session, original.id);
        tokio::pin!(wait);
        assert_eq!(futures::poll!(&mut wait), Poll::Pending);
        registry.clear_runtime_handles(SessionId::new()).await;
        assert_eq!(futures::poll!(&mut wait), Poll::Pending);
        registry.register_turn(session, original.clone()).await;
        assert_eq!(futures::poll!(&mut wait), Poll::Pending);
        let newer = turn(session);
        registry.register_turn(session, newer.clone()).await;
        assert_eq!(futures::poll!(&mut wait), Poll::Ready(()));
        assert_eq!(registry.active_turn(session).await, Some(newer));
    }

    #[tokio::test]
    async fn release_wait_observes_prior_cleanup_and_wakes_all_on_removal() {
        let registry = ActiveTurnRegistry::default();
        let session = SessionId::new();
        let original = turn(session);
        registry.register_turn(session, original.clone()).await;
        let first = registry.wait_for_turn_release(session, original.id);
        let second = registry.wait_for_turn_release(session, original.id);
        tokio::pin!(first, second);
        assert_eq!(futures::poll!(&mut first), Poll::Pending);
        assert_eq!(futures::poll!(&mut second), Poll::Pending);
        registry.remove_session(session).await;
        assert_eq!(futures::poll!(&mut first), Poll::Ready(()));
        assert_eq!(futures::poll!(&mut second), Poll::Ready(()));
        let after = registry.wait_for_turn_release(session, original.id);
        tokio::pin!(after);
        assert_eq!(futures::poll!(&mut after), Poll::Ready(()));
    }
}
