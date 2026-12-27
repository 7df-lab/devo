//! Load conversation payloads outside the actor mailbox. Metadata, queue
//! inspection and recovery probes use the small durable actor head.
use super::*;
use crate::runtime::ServerRuntime;

pub(super) struct DeferredHistory {
    pub(super) runtime: std::sync::Weak<ServerRuntime>,
    pub(super) path: PathBuf,
    pub(super) installed: tokio::sync::OnceCell<()>,
}

impl DeferredHistory {
    pub(super) fn required_for(command: &SessionCommand) -> bool {
        // Unknown commands must see a complete actor. Only explicitly
        // history-independent operations may bypass activation.
        !matches!(
            command,
            SessionCommand::GetSummary { .. }
                | SessionCommand::GetNativeSession { .. }
                | SessionCommand::GetApprovalCacheSnapshot { .. }
                | SessionCommand::GetCollaborationMode { .. }
                | SessionCommand::GetParentSessionId { .. }
                | SessionCommand::GetTurnReservationSnapshot { .. }
                | SessionCommand::GetHookContextSnapshot { .. }
                | SessionCommand::GetTurnPersistenceSnapshot { .. }
                | SessionCommand::GetShellExecContext { .. }
                | SessionCommand::GetTitleGenerationContext { .. }
                | SessionCommand::GetPendingQueueSnapshot { .. }
                | SessionCommand::GetActiveTurnId { .. }
                | SessionCommand::GetRolloutPath { .. }
                | SessionCommand::TakeShutdownDeferredSnapshot { .. }
                | SessionCommand::GetRuntimeContext { .. }
                | SessionCommand::RefreshUsage
                | SessionCommand::Shutdown { .. }
        )
    }

    pub(super) async fn install(&self, handle: &SessionHandle) -> anyhow::Result<()> {
        let runtime = self.runtime.upgrade().context("session is closing")?;
        let id = handle.session_id;
        runtime.usage_ledger.load_session(id)?;
        let store = runtime.rollout_store();
        let mut archive = match store
            .projected_runtime(&self.path, id, &runtime.deps)
            .await?
        {
            Some((session, _)) => session,
            None => {
                store
                    .load_session_from_rollout_for_session(
                        &self.path,
                        id,
                        &runtime.deps,
                        /*history*/ None,
                    )
                    .await?
            }
        };
        for turn in archive.turns_by_id.values_mut() {
            turn.native.usage = Some(runtime.usage_ledger.turn_usage(id, turn.native.id));
        }
        crate::runtime::refine::seed_auto_refine_turn_count(&id, &archive.persisted_turn_items);
        let (reply, done) = oneshot::channel();
        handle
            .tx
            .send(SessionCommand::InstallHistory {
                archive: Box::new(archive),
                reply,
            })
            .await
            .map_err(|_| anyhow::anyhow!("session closed during restoration"))?;
        done.await?;
        Ok(())
    }
}
