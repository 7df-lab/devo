use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use devo_protocol::ApprovalScopeValue;
#[cfg(test)]
use devo_protocol::PendingInputItem;
use devo_protocol::ThreadGoal;
use devo_protocol::native::ids::SessionId;
use tokio::sync::mpsc;
use tokio::sync::oneshot;

use devo_safety::PermissionMode;

use super::commands::{ApprovalCheckpointSnapshot, SessionCommand};
use super::snapshots::{
    HookContextSnapshot, PendingQueueSnapshot, PersistItemPrep, QueuedTurnInputData,
    ShellExecContextSnapshot, ShutdownDeferredSnapshot, TitleGenerationContext,
    TurnPersistenceSnapshot, TurnReservationSnapshot,
};
use super::state::{ApprovalCacheSnapshot, DeferredItems, SessionActorState, SpawnSnapshot};
use super::turn_working::TurnWorkingSet;
use crate::execution::PendingApproval;
use crate::execution::PersistedTurnItem;
use crate::runtime::turn_exec::ExecuteTurnRequest;
use crate::runtime_session_summary::RuntimeSessionSummary;
use crate::turn::RuntimeTurn;
use devo_core::SessionTitleState;
use devo_core::TurnConfig;
use devo_core::TurnId;

#[path = "deferred.rs"]
mod deferred;
use deferred::DeferredHistory;
const SESSION_MAILBOX_CAPACITY: usize = 64;

#[derive(Clone)]
pub(crate) struct SessionHandle {
    history: Option<Arc<DeferredHistory>>,
    session_id: SessionId,
    lifetime: tokio_util::sync::CancellationToken,
    tx: mpsc::Sender<SessionCommand>,
    max_turns: Option<u32>,
    state_change_gate: Arc<tokio::sync::Mutex<()>>,
    /// Under the admission gate, a changed epoch prevents a failed header
    /// from undoing an intervening Send, even after that waiter is removed.
    pub(in crate::runtime) human_admissions: Arc<std::sync::atomic::AtomicU64>,
    /// One transient FIFO owner. Admission and Stop never acquire this permit.
    pub(in crate::runtime) inbox_delivery: Arc<tokio::sync::Semaphore>,
    /// Orders tree parent selection and publication across concurrent item writers.
    pub(in crate::runtime) transcript_writer: Arc<tokio::sync::Mutex<()>>,
    closed_queue_steer_turn: Arc<std::sync::Mutex<Option<TurnId>>>,
}

impl SessionHandle {
    pub(crate) fn lifetime_token(&self) -> tokio_util::sync::CancellationToken {
        self.lifetime.clone()
    }

    pub(crate) fn id(&self) -> SessionId {
        self.session_id
    }

    pub(crate) fn max_turns(&self) -> Option<u32> {
        self.max_turns
    }

    #[cfg(test)]
    pub(crate) async fn enqueue_pending_turn_input(&self, item: PendingInputItem) {
        let _ = self
            .send(SessionCommand::EnqueuePendingTurnInput { item })
            .await;
    }

    pub(crate) fn spawn(
        session_id: SessionId,
        state: SessionActorState,
        runtime: Arc<crate::runtime::ServerRuntime>,
    ) -> Self {
        let max_turns = state.max_turns;
        let (tx, rx) = mpsc::channel(SESSION_MAILBOX_CAPACITY);
        let history = state.deferred_history.then(|| {
            Arc::new(DeferredHistory {
                runtime: Arc::downgrade(&runtime),
                path: state
                    .rollout_path
                    .clone()
                    .expect("deferred session must be durable"),
                installed: tokio::sync::OnceCell::new(),
            })
        });
        let handle = Self {
            history,
            session_id,
            lifetime: tokio_util::sync::CancellationToken::new(),
            tx,
            max_turns,
            state_change_gate: Arc::new(tokio::sync::Mutex::new(())),
            human_admissions: Arc::default(),
            inbox_delivery: Arc::new(tokio::sync::Semaphore::new(/*permits*/ 1)),
            transcript_writer: Arc::default(),
            closed_queue_steer_turn: Arc::default(),
        };
        tokio::spawn(super::actor_loop::run_session_actor(state, rx, runtime));
        handle
    }

    /// Load a deferred transcript before taking an admission gate when a
    /// subsequent ownership check needs retained turns from that transcript.
    pub(crate) async fn ensure_history(&self) -> anyhow::Result<()> {
        if let Some(history) = &self.history
            && history.installed.get().is_none()
        {
            history
                .installed
                .get_or_try_init(|| futures::FutureExt::boxed(history.install(self)))
                .await?;
        }
        Ok(())
    }

    async fn send(&self, command: SessionCommand) -> bool {
        if DeferredHistory::required_for(&command)
            && let Err(error) = self.ensure_history().await
        {
            tracing::error!(session_id=%self.session_id,%error,"failed to restore deferred session history");
            return false;
        }
        self.tx.send(command).await.is_ok()
    }

    /// Serializes idle-session state changes that must not overlap turn
    /// admission, such as two-phase rollback commit and message edit.
    pub(crate) async fn lock_state_change(&self) -> tokio::sync::OwnedMutexGuard<()> {
        Arc::clone(&self.state_change_gate).lock_owned().await
    }

    /// Called under the admission gate before finalization begins.
    pub(crate) fn close_queue_steer(&self, turn_id: TurnId) {
        *self
            .closed_queue_steer_turn
            .lock()
            .expect("queue steer mutex poisoned") = Some(turn_id);
    }

    /// Reopens a new execution attempt of the same turn under the admission gate.
    pub(crate) fn reopen_queue_steer(&self, turn_id: TurnId) {
        let mut closed = self
            .closed_queue_steer_turn
            .lock()
            .expect("queue steer mutex poisoned");
        if *closed == Some(turn_id) {
            *closed = None;
        }
    }

    pub(crate) fn queue_steer_closed(&self, turn_id: TurnId) -> bool {
        *self
            .closed_queue_steer_turn
            .lock()
            .expect("queue steer mutex poisoned")
            == Some(turn_id)
    }

    /// Non-blocking enqueue for fire-and-forget updates from turn streams.
    /// Prefer this over `send().await` when the caller is on a path the actor
    /// might still be waiting on (legacy stream↔mailbox deadlock avoidance).
    fn try_send(&self, command: SessionCommand) -> bool {
        self.tx.try_send(command).is_ok()
    }

    /// Checks out a turn working copy (short mailbox), runs the turn on this
    /// task, then merges results. The actor mailbox stays free during query I/O.
    pub(crate) async fn execute_turn(
        &self,
        runtime: Arc<crate::runtime::ServerRuntime>,
        request: ExecuteTurnRequest,
    ) {
        let session_id = request.session_id;
        let checkout_started = std::time::Instant::now();
        let Some(working) = self.checkout_turn_working_set(request.turn.clone()).await else {
            return;
        };
        tracing::info!(
            session_id = %session_id,
            checkout_ms = checkout_started.elapsed().as_millis() as u64,
            "turn task: working set checked out from actor"
        );
        let should_auto_continue_goal =
            super::turn::execute_turn_task(working, Arc::clone(&runtime), request).await;
        // Sync helper: keeps the spawn's Send check outside this async fn's
        // opaque type so follow-up → execute_turn cannot form a rustc cycle.
        crate::runtime::turn_exec::spawn_post_turn_scheduling(
            runtime,
            session_id,
            should_auto_continue_goal,
        );
    }

    pub(crate) async fn checkout_turn_working_set(
        &self,
        turn: RuntimeTurn,
    ) -> Option<TurnWorkingSet> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::CheckoutTurnWorkingSet {
                turn,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn merge_turn(&self, working: TurnWorkingSet) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::MergeTurn {
                working: Box::new(working),
                reply: reply_tx,
            })
            .await
        {
            return;
        }
        let _ = reply_rx.await;
    }

    pub(crate) async fn summary(&self) -> Option<RuntimeSessionSummary> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetSummary { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn native_session(&self) -> Option<devo_protocol::native::session::Session> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetNativeSession { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn spawn_snapshot(&self) -> Option<SpawnSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetSpawnSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    /// Full persisted transcript including the active turn's items so far
    /// (live-observation read path; the fork snapshot excludes the in-flight
    /// turn by design).
    pub(crate) async fn transcript_items(&self) -> Option<Vec<PersistedTurnItem>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetTranscriptItems { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn approval_cache_snapshot(&self) -> Option<ApprovalCacheSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetApprovalCacheSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn set_active_goal(&self, goal: Option<ThreadGoal>) {
        let _ = self.send(SessionCommand::SetActiveGoal { goal }).await;
    }

    pub(crate) async fn parent_session_id(&self) -> Option<Option<SessionId>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetParentSessionId { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    /// Look up execution owned by this actor, excluding inherited fork history.
    pub(crate) async fn local_turn_status(
        &self,
        turn_id: TurnId,
    ) -> Option<devo_protocol::native::turn::TurnStatus> {
        let (reply, result) = oneshot::channel();
        if !self
            .send(SessionCommand::GetLocalTurnStatus { turn_id, reply })
            .await
        {
            return None;
        }
        result.await.ok().flatten()
    }

    pub(crate) async fn turn_reservation_snapshot(&self) -> Option<TurnReservationSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetTurnReservationSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn hook_context_snapshot(&self) -> Option<HookContextSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetHookContextSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn turn_persistence_snapshot(&self) -> Option<TurnPersistenceSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetTurnPersistenceSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn persist_turn_line(
        &self,
        runtime: Arc<crate::runtime::ServerRuntime>,
        turn: RuntimeTurn,
    ) -> anyhow::Result<()> {
        let _writer = self.transcript_writer.lock().await;
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::PersistTurnLine {
                runtime,
                turn,
                reply: reply_tx,
            })
            .await
        {
            anyhow::bail!("session actor shut down");
        }
        if reply_rx.await.context("persist turn reply dropped")?? {
            self.send(SessionCommand::SessionContextRecorded).await;
        }
        Ok(())
    }

    pub(crate) async fn shell_exec_context(
        &self,
        cwd: std::path::PathBuf,
    ) -> Option<ShellExecContextSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetShellExecContext {
                cwd,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn title_generation_context(&self) -> Option<TitleGenerationContext> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetTitleGenerationContext { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn pending_queue_snapshot(&self) -> Option<PendingQueueSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetPendingQueueSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn pop_queued_turn_input(
        &self,
        require_idle_session: bool,
    ) -> Option<Option<QueuedTurnInputData>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::PopQueuedTurnInput {
                require_idle_session,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn active_turn_id(&self) -> Option<Option<TurnId>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetActiveTurnId { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn mark_active_turn_waiting_approval(
        &self,
        turn_id: TurnId,
    ) -> Option<RuntimeTurn> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::MarkActiveTurnWaitingApproval {
                turn_id,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok().flatten()
    }

    pub(crate) async fn approval_checkpoint_snapshot(&self) -> Option<ApprovalCheckpointSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetApprovalCheckpointSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok().flatten()
    }

    pub(crate) async fn rollout_path(&self) -> Option<Option<std::path::PathBuf>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetRolloutPath { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn prepare_persist_item(&self, turn_id: TurnId) -> Option<PersistItemPrep> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::PreparePersistItem {
                turn_id,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn take_shutdown_deferred_snapshot(&self) -> Option<ShutdownDeferredSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::TakeShutdownDeferredSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn prepare_inbox_delivery(
        &self,
        turn_id: TurnId,
    ) -> Option<(u64, PersistItemPrep)> {
        let (reply, result) = oneshot::channel();
        self.send(SessionCommand::PrepareInboxDelivery { turn_id, reply })
            .await;
        result.await.ok().flatten()
    }

    pub(crate) async fn publish_inbox_delivery(
        &self,
        item: PersistedTurnItem,
        history: Option<crate::session::SessionHistoryEntry>,
        epoch: u64,
    ) {
        self.send(SessionCommand::PublishInboxDelivery {
            item,
            history,
            epoch,
        })
        .await;
    }

    pub(crate) async fn allocate_item_seq(&self) -> Option<u64> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::AllocateItemSeq { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn append_persisted_item(&self, item: PersistedTurnItem) {
        let _ = self
            .send(SessionCommand::AppendPersistedItem { item })
            .await;
    }

    pub(crate) async fn append_history_item(&self, item: crate::session::SessionHistoryEntry) {
        let _ = self.send(SessionCommand::AppendHistoryItem { item }).await;
    }

    pub(crate) async fn take_deferred_items(&self) -> DeferredItems {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::TakeDeferredItems { reply: reply_tx })
            .await
        {
            return DeferredItems::default();
        }
        reply_rx.await.unwrap_or_default()
    }

    #[allow(dead_code)]
    pub(crate) async fn touch_last_activity(&self) {
        let _ = self.send(SessionCommand::TouchLastActivity).await;
    }

    pub(crate) async fn apply_approval_scope(
        &self,
        scope: ApprovalScopeValue,
        pending: PendingApproval,
    ) {
        let _ = self
            .send(SessionCommand::ApplyApprovalScope { scope, pending })
            .await;
    }

    pub(crate) async fn replace_state(
        &self,
        state: SessionActorState,
        kernel_policy: super::KernelReplacementPolicy,
    ) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .send(SessionCommand::ReplaceState {
                state: Box::new(state),
                kernel_policy,
                reply: reply_tx,
            })
            .await
        {
            let _ = reply_rx.await;
        }
    }

    pub(crate) async fn update_summary(&self, summary: RuntimeSessionSummary) {
        let _ = self.send(SessionCommand::UpdateSummary { summary }).await;
    }

    pub(crate) async fn set_first_user_input_if_unset(
        &self,
        text: String,
    ) -> Option<Option<String>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::SetFirstUserInputIfUnset {
                text,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn update_title(
        &self,
        title: String,
        title_state: SessionTitleState,
    ) -> Option<Option<RuntimeSessionSummary>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::UpdateTitle {
                title,
                title_state,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn begin_runtime_turn(&self, turn: RuntimeTurn, turn_config: TurnConfig) {
        let _ = self
            .send(SessionCommand::BeginActiveTurn { turn, turn_config })
            .await;
    }

    pub(crate) async fn clear_active_turn_if_matches(&self, turn_id: TurnId) -> Option<bool> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::ClearActiveTurnIfMatches {
                turn_id,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn set_runtime_session_idle(&self, latest_turn: Option<RuntimeTurn>) {
        let _ = self
            .send(SessionCommand::SetSessionIdle { latest_turn })
            .await;
    }

    pub(crate) async fn activate_runtime_queued_turn(
        &self,
        turn: RuntimeTurn,
        turn_config: TurnConfig,
    ) {
        let _ = self
            .send(SessionCommand::ActivateQueuedTurn { turn, turn_config })
            .await;
    }

    pub(crate) async fn update_core_permission_mode(&self, permission_mode: PermissionMode) {
        let _ = self
            .send(SessionCommand::UpdateCorePermissionMode { permission_mode })
            .await;
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) async fn update_rollout_path(&self, rollout_path: PathBuf) {
        let _ = self
            .send(SessionCommand::UpdateRolloutPath { rollout_path })
            .await;
    }

    pub(crate) async fn set_transcript_leaf(
        &self,
        leaf_id: Option<devo_protocol::native::ids::ItemId>,
        epoch: u64,
        scoped_item_ids: Option<Vec<devo_protocol::native::ids::ItemId>>,
        compaction_snapshot: Option<devo_core::CompactionSnapshotLine>,
    ) {
        let _ = self
            .send(SessionCommand::SetTranscriptLeaf {
                leaf_id,
                epoch,
                scoped_item_ids,
                compaction_snapshot,
            })
            .await;
    }

    pub(crate) async fn refresh_usage(&self) {
        let _ = self.tx.send(SessionCommand::RefreshUsage).await;
    }

    pub(crate) fn try_touch_last_activity(&self) -> bool {
        self.try_send(SessionCommand::TouchLastActivity)
    }

    pub(crate) async fn interrupt_active_turn(&self) -> Option<Option<RuntimeTurn>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::InterruptActiveTurn { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn export_runtime_session(&self) -> Option<crate::execution::RuntimeSession> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::ExportRuntimeSession { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn update_session_workspace(
        &self,
        cwd: PathBuf,
        runtime_context: Arc<crate::session_context::SessionRuntimeContext>,
    ) {
        let _ = self
            .send(SessionCommand::UpdateSessionWorkspace {
                cwd,
                runtime_context,
            })
            .await;
    }

    pub(crate) async fn set_archived(
        &self,
        archived: bool,
    ) -> Option<devo_protocol::native::session::Session> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::SetArchived {
                archived,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn update_session_model_settings(
        &self,
        model: Option<String>,
        model_binding_id: Option<String>,
        reasoning_effort_selection: Option<String>,
    ) -> Option<RuntimeSessionSummary> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::UpdateSessionModelSettings {
                model,
                model_binding_id,
                reasoning_effort_selection,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn apply_permission_profile(
        &self,
        profile: devo_safety::RuntimePermissionProfile,
    ) -> bool {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::ApplyPermissionProfile {
                profile,
                reply: reply_tx,
            })
            .await
        {
            return false;
        }
        reply_rx.await.is_ok()
    }

    /// Best-effort permission-profile notification for the persist-first
    /// settings write path ( Phase 2): the change is already
    /// durable, so the actor must not be waited on. Mailbox FIFO still
    /// guarantees the actor applies it before the next turn checkout, so the
    /// next turn always sees the new profile.
    pub(crate) fn notify_permission_profile(&self, profile: devo_safety::RuntimePermissionProfile) {
        let (reply_tx, _reply_rx) = oneshot::channel();
        let _ = self.try_send(SessionCommand::ApplyPermissionProfile {
            profile,
            reply: reply_tx,
        });
    }

    /// Best-effort sandbox-profile notification; same ordering argument as
    /// [`Self::notify_permission_profile`].
    pub(crate) fn notify_sandbox_profile(&self, profile: String) {
        let (reply_tx, _reply_rx) = oneshot::channel();
        let _ = self.try_send(SessionCommand::ApplySandboxProfile {
            profile,
            reply: reply_tx,
        });
    }

    /// Best-effort effective-context-window notification; same ordering
    /// argument as [`Self::notify_permission_profile`].
    pub(crate) fn notify_effective_context_window(&self, limit: usize) {
        let (reply_tx, _reply_rx) = oneshot::channel();
        let _ = self.try_send(SessionCommand::ApplyEffectiveContextWindow {
            limit,
            reply: reply_tx,
        });
    }

    /// Best-effort model/settings notification (model and effort);
    /// same ordering argument as [`Self::notify_permission_profile`].
    pub(crate) fn notify_session_model_settings(
        &self,
        model: Option<String>,
        model_binding_id: Option<String>,
        reasoning_effort_selection: Option<String>,
    ) {
        let (reply_tx, _reply_rx) = oneshot::channel();
        let _ = self.try_send(SessionCommand::UpdateSessionModelSettings {
            model,
            model_binding_id,
            reasoning_effort_selection,
            reply: reply_tx,
        });
    }

    /// Best-effort native-session settings notification (auto-refine,
    /// python cell first-wait); same ordering argument as
    /// [`Self::notify_permission_profile`]. Without this, a settings write
    /// is durable but the live actor keeps the previous values until
    /// rehydration — the post-turn auto-refine interval check and next-turn
    /// python wait would silently use stale settings.
    pub(crate) fn notify_native_session_settings(
        &self,
        auto_refine_enabled: Option<bool>,
        auto_refine_turn_interval: Option<u32>,
        python_cell_first_wait_ms: Option<u64>,
        web_search: Option<devo_protocol::native::session::WebSearchChoice>,
    ) {
        let (reply_tx, _reply_rx) = oneshot::channel();
        let _ = self.try_send(SessionCommand::UpdateNativeSessionSettings {
            auto_refine_enabled,
            auto_refine_turn_interval,
            python_cell_first_wait_ms,
            web_search,
            reply: reply_tx,
        });
    }

    /// Applies a new sandbox profile to the session. Returns `None` when the
    /// session actor is gone, `Some(Err(..))` when the profile name is invalid
    /// (state is left unchanged), and `Some(Ok(name))` with the canonical
    /// profile name on success.
    pub(crate) async fn apply_sandbox_profile(
        &self,
        profile: String,
    ) -> Option<Result<String, String>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::ApplySandboxProfile {
                profile,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn set_session_title_user_rename(
        &self,
        title: String,
    ) -> Option<RuntimeSessionSummary> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::SetSessionTitleUserRename {
                title,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn set_tool_registry(
        &self,
        tool_registry: Option<Arc<devo_core::tools::ToolRegistry>>,
    ) -> bool {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::SetToolRegistry {
                tool_registry,
                reply: reply_tx,
            })
            .await
        {
            return false;
        }
        reply_rx.await.is_ok()
    }

    pub(crate) async fn replace_mcp_server_tools(
        &self,
        server_id: devo_core::McpServerId,
        tools: Vec<devo_core::McpToolInfo>,
        manager: Arc<dyn devo_core::McpManager>,
    ) -> bool {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::ReplaceMcpServerTools {
                server_id,
                tools,
                manager,
                reply: reply_tx,
            })
            .await
        {
            return false;
        }
        reply_rx.await.is_ok()
    }

    pub(crate) async fn runtime_context(
        &self,
    ) -> Option<Arc<crate::session_context::SessionRuntimeContext>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetRuntimeContext { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn resume_snapshot(&self) -> Option<super::snapshots::SessionResumeSnapshot> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::GetResumeSnapshot { reply: reply_tx })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    pub(crate) async fn try_begin_runtime_turn(
        &self,
        turn: RuntimeTurn,
        turn_config: TurnConfig,
    ) -> Option<bool> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if !self
            .send(SessionCommand::TryBeginActiveTurn {
                turn,
                turn_config,
                reply: reply_tx,
            })
            .await
        {
            return None;
        }
        reply_rx.await.ok()
    }

    async fn shutdown_actor(&self) -> Option<Arc<devo_kernel::KernelSession>> {
        self.lifetime.cancel();
        devo_core::tools::host_bash::cancel_session(self.session_id.as_str());
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .send(SessionCommand::Shutdown { reply: reply_tx })
            .await
        {
            reply_rx.await.ok().flatten()
        } else {
            None
        }
    }

    /// Permanently discard a deleted session without waiting for its Python cell.
    pub(crate) async fn shutdown_for_delete(&self) {
        if let Some(kernel) = self.shutdown_actor().await
            && tokio::time::timeout(std::time::Duration::from_millis(500), kernel.shutdown())
                .await
                .is_err()
        {
            kernel.terminate().await;
        }
        let _ = crate::runtime::kernel_host::take_bash_notices(self.session_id.as_str());
    }

    pub(crate) async fn shutdown(&self) {
        if let Some(kernel) = self.shutdown_actor().await
            && let Err(error) = kernel.shutdown().await
        {
            tracing::warn!(
                session_id = %self.session_id,
                %error,
                "graceful kernel shutdown failed"
            );
        }
        // Notices refer to handles and output owned by the just-stopped REPL;
        // never carry them into a newly loaded kernel for the same session.
        let _ = crate::runtime::kernel_host::take_bash_notices(self.session_id.as_str());
    }
}
