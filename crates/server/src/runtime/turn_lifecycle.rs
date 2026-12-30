use std::sync::Arc;

use devo_protocol::native::ids::SessionId;
use tokio_util::sync::CancellationToken;

use crate::turn::RuntimeTurn;

use super::ServerRuntime;

impl ServerRuntime {
    /// Registers cancellation, metadata, and optional connection ownership for a
    /// turn that is about to run on a background task.
    pub(crate) async fn register_active_runtime_turn_execution(
        &self,
        session_id: SessionId,
        turn: RuntimeTurn,
        connection_id: Option<u64>,
    ) -> CancellationToken {
        if let Some((parent_session_id, _)) = self.child_parent_and_path(session_id).await {
            self.register_background_work(
                parent_session_id,
                format!("agent:{session_id}:{}", turn.native.id),
            );
        }
        // A newly admitted user/queued turn establishes a fresh continuation
        // boundary. Old post-turn schedulers must not undo an idle interrupt.
        self.enable_background_goal_wait(session_id);
        let cancel_token = CancellationToken::new();
        self.active_turns
            .insert_cancel_token(session_id, cancel_token.clone())
            .await;
        self.register_runtime_active_turn(session_id, turn).await;
        if let Some(connection_id) = connection_id {
            self.active_turns
                .set_connection_id(session_id, connection_id)
                .await;
        }
        cancel_token
    }

    pub(crate) async fn attach_active_turn_abort_handle(
        &self,
        session_id: SessionId,
        abort_handle: tokio::task::AbortHandle,
    ) {
        self.active_turns
            .set_abort_handle(session_id, abort_handle)
            .await;
    }

    /// Drop the abort handle so an interrupt cannot kill terminalization mid-flight.
    ///
    /// Cancellation via the turn token remains active; only hard abort is detached.
    pub(crate) async fn detach_active_turn_abort(&self, session_id: SessionId) {
        self.active_turns.remove_abort_handle(session_id).await;
    }

    /// Cancels the active turn for `session_id` without clearing the full
    /// runtime handle (used while waiting for terminal status).
    ///
    /// Does not abort the join handle: the turn task must run
    /// `finalize_executed_turn` + `MergeTurn` after seeing the cancel token.
    /// Callers that need hard abort after a timed-out wait use
    /// `ActiveTurnRegistry::abort_task` on the orphan path.
    pub(crate) async fn signal_active_turn_interrupt(&self, session_id: SessionId) {
        if let Some(cancel_token) = self.active_turns.cancel_token(session_id).await {
            cancel_token.cancel();
        }
    }

    pub(crate) async fn spawn_active_runtime_turn_task<F>(
        self: &Arc<Self>,
        session_id: SessionId,
        turn: RuntimeTurn,
        connection_id: Option<u64>,
        task: F,
    ) where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        self.register_active_runtime_turn_execution(session_id, turn, connection_id)
            .await;
        drop(
            self.spawn_registered_active_turn_task(session_id, task)
                .await,
        );
    }

    /// Serialize launch with the timeout path that takes an orphaned turn.
    /// The journal owns the input either way. Only a still-active owner may
    /// publish TurnStarted and install the task's abort handle.
    pub(super) async fn launch_materialized_turn(
        self: &Arc<Self>,
        handle: &super::session_actor::SessionHandle,
        request: super::turn_exec::ExecuteTurnRequest,
    ) {
        use devo_protocol::native::event::ServerNotification;

        let session_id = request.session_id;
        let turn_id = request.turn.turn_id();
        let gate = handle.lock_state_change().await;
        if self.runtime_active_turn_id(session_id).await != Some(turn_id)
            || handle
                .turn_reservation_snapshot()
                .await
                .and_then(|snapshot| snapshot.active_turn)
                .is_none_or(|turn| turn.turn_id() != turn_id)
        {
            return;
        }
        let runtime = Arc::clone(self);
        let (published, ready) = tokio::sync::oneshot::channel();
        drop(
            self.spawn_registered_active_turn_task(session_id, async move {
                runtime
                    .broadcast_notification(ServerNotification::session_status_changed(
                        session_id,
                        super::SessionStatus::Active,
                        Some(turn_id),
                    ))
                    .await;
                runtime
                    .broadcast_notification(ServerNotification::TurnStarted {
                        turn: Box::new(request.turn.native.clone()),
                    })
                    .await;
                let _ = published.send(());
                runtime.execute_turn(request).await;
            })
            .await,
        );
        drop(gate);
        let _ = ready.await;
    }

    /// Spawns work after its cancellation token and turn metadata are registered.
    /// Queued turns register during admission, before publishing `turn/started`.
    /// The registry retains the abort handle for interrupt timeout recovery.
    pub(crate) async fn spawn_registered_active_turn_task<F>(
        self: &Arc<Self>,
        session_id: SessionId,
        task: F,
    ) -> tokio::task::JoinHandle<()>
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let runtime = Arc::clone(self);
        let join_handle = tokio::spawn(task);
        runtime
            .attach_active_turn_abort_handle(session_id, join_handle.abort_handle())
            .await;
        join_handle
    }
}
