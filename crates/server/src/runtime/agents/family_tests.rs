use super::*;
use anyhow::{Context, Result};
use devo_protocol::SpawnAgentParams;
use pretty_assertions::assert_eq;
use serde_json::json;
use tempfile::TempDir;

async fn family(home: &TempDir) -> Result<(Arc<ServerRuntime>, SessionId)> {
    let runtime = crate::test_support::TestRuntime::noop_text().runtime(home.path());
    let started = runtime
        .start_session_with_registry(
            /*connection_id*/ 0,
            json!(1),
            SessionStartParams {
                cwd: home.path().to_path_buf(),
                additional_directories: Vec::new(),
                ephemeral: false,
                title: None,
                model: None,
                model_binding_id: None,
            },
            /*tool_registry*/ None,
        )
        .await;
    let root = serde_json::from_value(started["result"]["session"]["id"].clone())?;
    Ok((runtime, root))
}

fn task(parent: SessionId, name: &str) -> SpawnAgentParams {
    SpawnAgentParams {
        session_id: parent,
        message: "Review the change".into(),
        nickname: Some(name.into()),
        fork_turns: Some("none".into()),
        model: None,
        thinking: None,
        max_turns: None,
        ephemeral: false,
        tool_policy: devo_protocol::AgentToolPolicy::Inherit,
    }
}

#[tokio::test]
async fn nested_coordinator_observes_and_broadcasts_to_its_own_family() -> Result<()> {
    let home = TempDir::new()?;
    let (runtime, root) = family(&home).await?;
    let lead = runtime
        .spawn_agent_inner(task(root, "lead"))
        .await?
        .child_session_id;
    let peer = runtime
        .spawn_agent_inner(task(root, "peer"))
        .await?
        .child_session_id;
    let reviewer = runtime
        .spawn_agent_inner(task(lead, "reviewer"))
        .await?
        .child_session_id;
    runtime.spawn_agent_inner(task(peer, "reviewer")).await?;

    let roster = runtime.host_agent_observe_list(lead.as_str()).await;
    let entries = roster["agents"].as_array().context("family roster")?;
    assert_eq!(
        entries
            .iter()
            .map(|a| (&a["relationship"], &a["sessionId"]))
            .collect::<Vec<_>>(),
        vec![
            (&json!("self"), &json!(lead)),
            (&json!("parent"), &json!(root)),
            (&json!("sibling"), &json!(peer)),
            (&json!("child"), &json!(reviewer)),
        ],
    );

    let direct = runtime
        .host_agent_message_send(
            lead.as_str(),
            &json!({"receiver_role":"child", "receiver_name":"reviewer", "message":"Check tests"}),
        )
        .await;
    assert_eq!(direct["targetSessionId"], json!(reviewer), "{direct}");
    let broadcast = runtime
        .host_agent_message_send(
            lead.as_str(),
            &json!({"target":"all", "message":"Share progress"}),
        )
        .await;
    let receipts = broadcast["receipts"]
        .as_array()
        .context("broadcast receipts")?;
    assert_eq!(
        receipts
            .iter()
            .map(|r| (&r["targetSessionId"], &r["queued"]))
            .collect::<Vec<_>>(),
        vec![
            (&json!(root), &json!(true)),
            (&json!(peer), &json!(true)),
            (&json!(reviewer), &json!(true)),
        ],
        "{broadcast}"
    );
    Ok(())
}

#[tokio::test]
async fn exact_worker_name_beats_suffix_without_guessing_ambiguous_targets() -> Result<()> {
    let home = TempDir::new()?;
    let (runtime, root) = family(&home).await?;
    let first = runtime
        .spawn_agent_inner(task(root, "code-reviewer"))
        .await?;
    let second = runtime.spawn_agent_inner(task(root, "reviewer")).await?;
    for (target, expected) in [
        ("reviewer", second.child_session_id),
        ("code-reviewer", first.child_session_id),
        ("-reviewer", first.child_session_id),
    ] {
        let read = runtime
            .host_agent_observe_get(root.as_str(), &json!({"target":target}))
            .await;
        assert_eq!(read["agent"]["sessionId"], json!(expected), "{read}");
        let receipt = runtime
            .host_agent_message_send(
                root.as_str(),
                &json!({"receiver_role":"child", "receiver_name":target, "message":"Check tests"}),
            )
            .await;
        assert_eq!(receipt["targetSessionId"], json!(expected), "{receipt}");
    }
    let receipt = runtime
        .host_agent_message_send(
            root.as_str(),
            &json!({"receiver_role":"child", "receiver_name":"viewer", "message":"Do not route"}),
        )
        .await;
    assert_eq!(receipt["status"], "error", "{receipt}");
    Ok(())
}

#[tokio::test]
async fn rejected_spawn_releases_the_requested_name_for_a_retry() -> Result<()> {
    let home = TempDir::new()?;
    let (runtime, root) = family(&home).await?;
    let mut invalid = task(root, "worker");
    invalid.model = Some("missing/invalid".into());
    assert!(matches!(
        runtime.spawn_agent_inner(invalid).await,
        Err(ToolCallError::InvalidInput(_))
    ));
    let retry = runtime.spawn_agent_inner(task(root, "worker")).await?;
    assert_eq!(retry.agent_path, "root/worker");
    Ok(())
}

#[tokio::test]
async fn path_and_nickname_collision_never_closes_the_wrong_worker() -> Result<()> {
    let home = TempDir::new()?;
    let (runtime, root) = family(&home).await?;
    let original = runtime
        .spawn_agent_inner(task(root, "review"))
        .await?
        .child_session_id;
    let alias = runtime
        .spawn_agent_inner(task(root, "root/review"))
        .await?
        .child_session_id;
    runtime
        .spawn_agent_inner(task(root, original.as_str()))
        .await?;

    let receipt = runtime
        .host_rlm_delete_subagent(root.as_str(), &json!({"target":"root/review"}))
        .await;
    assert_eq!(receipt["status"], "error", "{receipt}");
    assert!(
        receipt["error"]
            .as_str()
            .is_some_and(|error| error.contains("ambiguous"))
    );
    assert!(
        runtime
            .resolve_wait_agent_targets(root, Some("root/review"))
            .await
            .is_err()
    );
    for id in [original, alias] {
        let meta = runtime.resolve_child_agent(root, id.as_str()).await?;
        assert_eq!((meta.session_id, meta.close_requested), (id, false));
    }
    Ok(())
}

#[tokio::test]
async fn concurrent_sibling_spawns_cannot_share_a_routing_address() -> Result<()> {
    let home = TempDir::new()?;
    let (runtime, root) = family(&home).await?;
    let handle = runtime.session(root).await.context("parent session")?;
    let snapshot = handle.spawn_snapshot().await.context("parent snapshot")?;
    let turn = TurnId::new();
    runtime
        .register_turn_spawn_snapshot(root, turn, Arc::new(snapshot))
        .await;
    // Hold admission between name selection and registry publication. Both
    // concurrent requests must see the same reserved name, even before startup.
    let mailbox = runtime.agent_mailboxes.lock().await;
    let spawns = async {
        tokio::join!(
            runtime.spawn_agent_inner(task(root, "worker")),
            runtime.spawn_agent_inner(task(root, "worker")),
        )
    };
    tokio::pin!(spawns);
    assert!(futures::poll!(&mut spawns).is_pending());
    drop(mailbox);
    let (first, second) = spawns.await;
    runtime.clear_turn_spawn_snapshot(root, turn).await;
    let rejected = match (first, second) {
        (Ok(_), Err(error)) | (Err(error), Ok(_)) => error,
        results => anyhow::bail!("expected exactly one accepted worker, got {results:?}"),
    };
    assert!(
        matches!(rejected, ToolCallError::InvalidInput(message) if message.contains("already in use"))
    );
    let roster = runtime.host_rlm_list_subagents(root.as_str()).await;
    assert_eq!(roster["subagents"].as_array().context("children")?.len(), 1);
    Ok(())
}

async fn wait_for_finished_child(runtime: &ServerRuntime, child: SessionId) -> Result<()> {
    let handle = runtime.session(child).await.context("child actor")?;
    tokio::time::timeout(Duration::from_secs(/*secs*/ 5), async {
        loop {
            if !runtime.active_turns.has_session(child).await
                && let Some(snapshot) = handle.turn_reservation_snapshot().await
                && let Some(turn) = snapshot.latest_turn
                && matches!(
                    turn.native.status,
                    devo_protocol::native::turn::TurnStatus::Completed
                        | devo_protocol::native::turn::TurnStatus::Failed
                        | devo_protocol::native::turn::TurnStatus::Interrupted
                )
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    Ok(())
}

#[tokio::test]
async fn cold_child_actions_load_only_the_addressed_actor() -> Result<()> {
    let home = TempDir::new()?;
    let (first, root) = family(&home).await?;
    let left = first
        .spawn_agent_inner(task(root, "left"))
        .await?
        .child_session_id;
    let right = first
        .spawn_agent_inner(task(root, "right"))
        .await?
        .child_session_id;
    wait_for_finished_child(&first, left).await?;
    wait_for_finished_child(&first, right).await?;
    let db = first.deps_db();
    first.shutdown().await;
    drop(first);

    let runtime = resume_from_index(&home, db, root).await?;
    assert!(runtime.session(left).await.is_none());
    assert!(runtime.session(right).await.is_none());
    let sent = Arc::clone(&runtime)
        .send_message(devo_protocol::AgentMessageParams {
            session_id: root,
            target: "left".to_owned(),
            message: "Follow up".to_owned(),
        })
        .await?;
    assert_eq!(
        sent,
        devo_protocol::AgentMessageResult {
            delivered: true,
            task_id: devo_protocol::TaskId::from(left),
        }
    );
    assert!(runtime.session(left).await.is_some());
    assert!(runtime.session(right).await.is_none());
    let closed = Arc::clone(&runtime)
        .close_agent(devo_protocol::CloseAgentParams {
            session_id: root,
            target: "right".to_owned(),
        })
        .await?;
    assert!(closed.closed);
    assert!(runtime.session(right).await.is_some());
    Ok(())
}

#[tokio::test]
async fn cold_nested_coordinator_reclaims_its_workers_before_the_first_spawn() -> Result<()> {
    let home = TempDir::new()?;
    let (first, root) = family(&home).await?;
    let lead = first
        .spawn_agent_inner(task(root, "lead"))
        .await?
        .child_session_id;
    let worker = first
        .spawn_agent_inner(task(lead, "worker"))
        .await?
        .child_session_id;
    // Both assignments must be terminal. Shutting down mid-worker exercises
    // recovery instead of restoring an idle coordinator and its roster.
    wait_for_finished_child(&first, worker).await?;
    wait_for_finished_child(&first, lead).await?;
    let db = first.deps_db();
    first.shutdown().await;
    drop(first);

    // Resume restores the lead's address. Its first spawn must lazily
    // restore the lead and reserve the existing worker's name.
    let runtime = resume_from_index(&home, db, root).await?;
    assert_eq!(
        runtime.resolve_child_agent(root, "lead").await?.session_id,
        lead
    );
    assert!(runtime.session(lead).await.is_none());
    assert!(runtime.session(worker).await.is_none());
    let duplicate = runtime.spawn_agent_inner(task(lead, "worker")).await;
    assert!(runtime.session(lead).await.is_some());
    assert!(
        matches!(&duplicate, Err(ToolCallError::InvalidInput(message)) if message.contains("already in use")),
        "{duplicate:?}"
    );
    let roster = runtime
        .host_agent_observe_get(lead.as_str(), &json!({"target":"worker"}))
        .await;
    assert_eq!(roster["agent"]["sessionId"], json!(worker), "{roster}");
    let receipt = runtime
        .host_agent_message_send(
            lead.as_str(),
            &json!({"receiver_role":"child", "receiver_name":"worker", "message":"Review again"}),
        )
        .await;
    assert_eq!(receipt["targetSessionId"], json!(worker), "{receipt}");
    Ok(())
}

async fn resume_from_index(
    home: &TempDir,
    db: Arc<crate::db::Database>,
    target: SessionId,
) -> Result<Arc<ServerRuntime>> {
    // Production startup has an index but no actors or registries.
    let runtime = crate::test_support::TestRuntime::noop_text()
        .database(db)
        .runtime(home.path());
    let (tx, _rx) = crate::test_outbound_channel(32);
    let connection = runtime
        .register_connection(crate::ClientTransportKind::Stdio, tx)
        .await;
    let initialized = runtime
        .handle_incoming(
            connection,
            json!({
                "id": 1, "method": "initialize",
                "params": {
                    "protocolVersion": 1, "clientCapabilities": {},
                    "_meta": { "devo": { "protocol": "native" } },
                    "clientInfo": { "name": "test", "title": "test", "version": "1.0.0" }
                }
            }),
        )
        .await
        .context("initialize")?;
    assert!(initialized.get("error").is_none(), "{initialized}");
    let resumed = runtime
        .handle_incoming(
            connection,
            json!({
                "id": 2, "method": "session/resume", "params": {"sessionId": target}
            }),
        )
        .await
        .context("resume session")?;
    assert!(resumed.get("error").is_none(), "{resumed}");
    Ok(runtime)
}

#[tokio::test]
async fn directly_resumed_worker_can_observe_and_report_to_a_cold_parent() -> Result<()> {
    let home = TempDir::new()?;
    let (first, root) = family(&home).await?;
    let lead = first
        .spawn_agent_inner(task(root, "lead"))
        .await?
        .child_session_id;
    let worker = first
        .spawn_agent_inner(task(lead, "worker"))
        .await?
        .child_session_id;
    let db = first.deps_db();
    first.shutdown().await;
    drop(first);

    let observed = resume_from_index(&home, Arc::clone(&db), worker).await?;
    assert!(observed.session(lead).await.is_none());
    let parent = observed
        .host_agent_observe_get(worker.as_str(), &json!({"target":"lead"}))
        .await;
    assert_eq!(parent["agent"]["sessionId"], json!(lead), "{parent}");
    assert_eq!(parent["agent"]["agentPath"], "root/lead");
    assert!(observed.session(root).await.is_none());
    observed.shutdown().await;
    drop(observed);

    // Sending must work as the first operation, without a roster lookup.
    let sender = resume_from_index(&home, db, worker).await?;
    assert!(sender.session(lead).await.is_none());
    let receipt = sender
        .host_agent_message_send(
            worker.as_str(),
            &json!({"receiver_role":"parent", "message":"Review complete"}),
        )
        .await;
    assert_eq!(receipt["parentSessionId"], json!(lead), "{receipt}");
    assert_eq!(receipt["queued"], true);
    Ok(())
}
