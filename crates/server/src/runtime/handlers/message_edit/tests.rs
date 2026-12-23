//! Deterministically hold the terminal-status -> registry-release gap.
use super::*;

use anyhow::{Context, Result};
use pretty_assertions::assert_eq;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::time::{Duration, timeout};

struct Fixture {
    _root: TempDir,
    runtime: Arc<ServerRuntime>,
    connection: u64,
    session: SessionId,
    turn: crate::turn::RuntimeTurn,
    item: devo_protocol::native::item::ItemEnvelope,
}

impl Fixture {
    async fn new() -> Result<Self> {
        let root = TempDir::new()?;
        let runtime = crate::test_support::TestRuntime::noop_text()
            .with_named_model("test-model", "Test Model")
            .runtime(root.path());
        let (tx, mut events) = crate::test_outbound_channel(256);
        let connection = runtime
            .register_connection(crate::ClientTransportKind::Stdio, tx)
            .await;
        let request = |method, params| json!({"id": 1, "method": method, "params": params});
        let reply = runtime
            .handle_incoming(
                connection,
                request(
                    "initialize",
                    json!({
                        "protocolVersion": 1, "clientCapabilities": {},
                        "_meta": {"devo": {"protocol": "native"}},
                        "clientInfo": {"name": "edit-release-test", "version": "1"}
                    }),
                ),
            )
            .await
            .context("initialize")?;
        assert_eq!(reply.get("error"), None);
        let reply = runtime
            .handle_incoming(
                connection,
                request(
                    "session/new",
                    json!({
                        "cwd": root.path(), "idempotencyKey": "new"
                    }),
                ),
            )
            .await
            .context("session/new")?;
        let session: SessionId = serde_json::from_value(reply["result"]["session"]["id"].clone())?;
        let reply = runtime
            .handle_incoming(
                connection,
                request(
                    "session/metadata/update",
                    json!({
                        "sessionId": session, "expectedVersion": 0,
                        "model": {"provider": "", "model": "test-model"}
                    }),
                ),
            )
            .await
            .context("model")?;
        assert_eq!(reply.get("error"), None);
        let reply = runtime
            .handle_incoming(
                connection,
                request(
                    "turn/start",
                    json!({
                        "sessionId": session, "input": [{"type": "text", "text": "original"}],
                        "idempotencyKey": "start"
                    }),
                ),
            )
            .await
            .context("turn/start")?;
        assert_eq!(reply.get("error"), None);
        // RecoveryUpdated is emitted after MergeTurn and registry cleanup.
        timeout(Duration::from_secs(20), async {
            while let Some(event) = events.recv().await {
                if event["method"] == "turn/recoveryUpdated"
                    && event["params"]["sessionId"] == session.to_string()
                {
                    return Ok(());
                }
            }
            anyhow::bail!("missing post-merge notification")
        })
        .await??;
        let handle = runtime.session(session).await.context("handle")?;
        let turn = handle
            .turn_reservation_snapshot()
            .await
            .context("snapshot")?
            .latest_turn
            .context("finished turn")?;
        let history = runtime
            .load_canonical_history(&json!(1), session)
            .await
            .map_err(|value| anyhow::anyhow!("{value}"))?;
        let item = history
            .items
            .iter()
            .find(|item| {
                matches!(
                    item.item,
                    devo_protocol::native::item::Item::UserMessage { .. }
                )
            })
            .cloned()
            .context("user item")?;
        assert!(
            runtime
                .recent_terminal_turn_status(turn.turn_id())
                .await
                .is_some()
        );
        // Restore ONLY the still-registered execution: durable state and terminal
        // status already exist, exactly as in the post-MergeTurn cleanup gap.
        runtime
            .register_runtime_active_turn(session, turn.clone())
            .await;
        // On Windows, Tokio reads the live kernel's pipes via blocking tasks.
        // A pending read prevents a paused clock from advancing to our timeouts.
        #[cfg(not(windows))]
        tokio::time::pause();
        Ok(Self {
            _root: root,
            runtime,
            connection,
            session,
            turn,
            item,
        })
    }

    fn edit(&self) -> tokio::task::JoinHandle<Value> {
        let runtime = Arc::clone(&self.runtime);
        let connection = self.connection;
        let params = json!({
            "sessionId": self.session, "itemId": self.item.id, "expectedRevision": 0,
            "content": [{"type": "text", "text": "replacement"}],
            "workspaceRestore": "skip", "idempotencyKey": "edit"
        });
        tokio::spawn(async move {
            runtime
                .handle_native_session_message_edit(connection, json!(2), params)
                .await
        })
    }
}

#[tokio::test]
async fn terminal_busy_edit_waits_for_release_without_holding_state_gate() -> Result<()> {
    let fixture = Fixture::new().await?;
    let mut edit = fixture.edit();
    assert!(
        timeout(Duration::from_secs(1), &mut edit).await.is_err(),
        "terminal status alone must not finish the edit"
    );
    let handle = fixture
        .runtime
        .session(fixture.session)
        .await
        .context("handle")?;
    let guard = timeout(Duration::from_secs(1), handle.lock_state_change()).await?;
    drop(guard);
    fixture
        .runtime
        .clear_active_turn_runtime_handles(fixture.session)
        .await;
    let response = timeout(Duration::from_secs(2), edit).await??;
    assert_eq!(response.get("error"), None, "{response}");
    assert_eq!(response["result"]["editState"], json!("accepted"));
    assert_eq!(
        response["result"]["item"]["item"]["content"],
        json!([{"type": "text", "text": "replacement"}])
    );
    Ok(())
}

#[tokio::test]
async fn terminal_busy_edit_rejects_newer_turn_instead_of_canceling_it() -> Result<()> {
    let fixture = Fixture::new().await?;
    let mut edit = fixture.edit();
    assert!(timeout(Duration::from_secs(1), &mut edit).await.is_err());
    let handle = fixture
        .runtime
        .session(fixture.session)
        .await
        .context("handle")?;
    let gate = handle.lock_state_change().await;
    fixture
        .runtime
        .clear_active_turn_runtime_handles(fixture.session)
        .await;
    let mut newer = fixture.turn.clone();
    newer.native.id = TurnId::new();
    newer.native.status = devo_protocol::native::turn::TurnStatus::InProgress;
    fixture
        .runtime
        .register_runtime_active_turn(fixture.session, newer.clone())
        .await;
    let newer_cancel = tokio_util::sync::CancellationToken::new();
    fixture
        .runtime
        .active_turns
        .insert_cancel_token(fixture.session, newer_cancel.clone())
        .await;
    drop(gate);
    let response = timeout(Duration::from_secs(2), edit).await??;
    assert_eq!(response["error"]["code"], json!("ActiveTurnEditRejected"));
    assert!(!newer_cancel.is_cancelled());
    assert_eq!(
        fixture
            .runtime
            .active_turns
            .active_turn(fixture.session)
            .await,
        Some(newer.native)
    );
    let history = fixture
        .runtime
        .load_canonical_history(&json!(1), fixture.session)
        .await
        .map_err(|value| anyhow::anyhow!("{value}"))?;
    assert_eq!(
        history
            .items
            .iter()
            .find(|item| item.id == fixture.item.id)
            .cloned(),
        Some(fixture.item)
    );
    Ok(())
}

#[tokio::test]
async fn terminal_busy_edit_times_out_without_rewriting_or_clearing_execution() -> Result<()> {
    let fixture = Fixture::new().await?;
    let response = timeout(Duration::from_secs(6), fixture.edit()).await??;
    assert_eq!(response["error"]["code"], json!("ActiveTurnEditRejected"));
    assert_eq!(
        response["error"]["message"],
        json!("the interrupted turn is still finalizing; retry when it has finished")
    );
    assert_eq!(
        fixture
            .runtime
            .active_turns
            .active_turn(fixture.session)
            .await,
        Some(fixture.turn.native)
    );
    let history = fixture
        .runtime
        .load_canonical_history(&json!(1), fixture.session)
        .await
        .map_err(|value| anyhow::anyhow!("{value}"))?;
    assert_eq!(
        history
            .items
            .iter()
            .find(|item| item.id == fixture.item.id)
            .cloned(),
        Some(fixture.item)
    );
    Ok(())
}

#[derive(Clone, Copy)]
enum DelayedDrain {
    Chain,
    Fallback,
}

async fn assert_delayed_drain_preserves_replacement(drain: DelayedDrain) -> Result<()> {
    let fixture = Fixture::new().await?;
    let handle = fixture
        .runtime
        .session(fixture.session)
        .await
        .context("handle")?;
    fixture
        .runtime
        .clear_active_turn_runtime_handles(fixture.session)
        .await;
    let mut replacement = fixture.turn.clone();
    replacement.native.id = TurnId::new();
    replacement.native.status = devo_protocol::native::turn::TurnStatus::InProgress;
    replacement.native.completed_at = None;
    let snapshot = handle
        .turn_reservation_snapshot()
        .await
        .context("reservation")?;
    let config = snapshot.runtime_context.resolve_turn_config(None, None);
    handle.begin_runtime_turn(replacement.clone(), config).await;
    fixture
        .runtime
        .register_runtime_active_turn(fixture.session, replacement.clone())
        .await;
    let cancel = tokio_util::sync::CancellationToken::new();
    fixture
        .runtime
        .active_turns
        .insert_cancel_token(fixture.session, cancel.clone())
        .await;
    let queued = devo_protocol::PendingInputItem::new(
        devo_protocol::PendingInputKind::UserText {
            text: "queued after original".into(),
        },
        /*metadata*/ None,
        chrono::Utc::now(),
    );
    handle.enqueue_pending_turn_input(queued.clone()).await;
    // Model the old turn's delayed scheduler, after the replacement won admission.
    let drained = match drain {
        DelayedDrain::Chain => {
            fixture
                .runtime
                .chain_queued_followup_turn(fixture.session)
                .await
        }
        DelayedDrain::Fallback => {
            fixture
                .runtime
                .spawn_next_turn_from_queue(fixture.session)
                .await
        }
    };
    assert!(!drained);
    assert!(!cancel.is_cancelled());
    assert_eq!(
        fixture
            .runtime
            .active_turns
            .active_turn(fixture.session)
            .await,
        Some(replacement.native.clone())
    );
    let after = handle.turn_reservation_snapshot().await.context("after")?;
    assert_eq!(
        after.active_turn.map(|turn| turn.native),
        Some(replacement.native)
    );
    assert_eq!(
        serde_json::to_value(&*after.pending_turn_queue.lock().expect("pending queue"))?,
        json!([queued])
    );
    Ok(())
}

#[tokio::test]
async fn delayed_post_turn_chain_does_not_overwrite_edit_replacement() -> Result<()> {
    assert_delayed_drain_preserves_replacement(DelayedDrain::Chain).await
}

#[tokio::test]
async fn delayed_interrupt_queue_kick_does_not_overwrite_edit_replacement() -> Result<()> {
    assert_delayed_drain_preserves_replacement(DelayedDrain::Fallback).await
}
