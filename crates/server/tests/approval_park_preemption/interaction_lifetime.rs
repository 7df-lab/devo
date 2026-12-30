use super::*;
use devo_protocol::native::item::{Item, ItemState};
use pretty_assertions::assert_eq;

fn fixture(
    interaction: Interaction,
    probe_count: usize,
) -> Result<(TempDir, Arc<ToolCallThenDoneProvider>, Arc<ServerRuntime>)> {
    let root = TempDir::new()?;
    std::fs::create_dir(root.path().join("workspace"))?;
    let provider = Arc::new(ToolCallThenDoneProvider {
        interaction,
        probe_count,
        stream_requests: Mutex::new(Vec::new()),
    });
    let runtime = build_runtime(root.path(), provider.clone());
    Ok((root, provider, runtime))
}

fn control_states(root: &Path, session: devo_protocol::SessionId) -> Result<Vec<ItemState>> {
    let history = devo_core::read_canonical_history_for_session(
        &root.join("sessions").join(format!("{session}.jsonl")),
        &session,
    )?;
    let controls = history
        .items
        .iter()
        .filter(|env| {
            matches!(
                env.item,
                Item::UserInputRequest { .. } | Item::Approval { .. }
            )
        })
        .collect::<Vec<_>>();
    for revisions in controls.windows(2) {
        assert_eq!(revisions[0].id, revisions[1].id);
        assert_eq!(revisions[0].revision + 1, revisions[1].revision);
    }
    Ok(controls.iter().map(|env| env.state).collect())
}

async fn subscribe(
    runtime: &Arc<ServerRuntime>,
    connection: u64,
    session: devo_protocol::SessionId,
) -> Result<Vec<serde_json::Value>> {
    let response = runtime.handle_incoming(connection, json!({
        "id": 10, "method": "subscription/create",
        "params": {"selectors":[{"kind":"session", "sessionId": session}], "includeSnapshot":false}
    })).await.context("subscribe")?;
    assert_eq!(response.get("error"), None, "{response}");
    Ok(response["result"]["pendingControlRequests"]
        .as_array()
        .cloned()
        .unwrap_or_default())
}

async fn enqueue(
    runtime: &Arc<ServerRuntime>,
    connection: u64,
    session: devo_protocol::SessionId,
) -> Result<serde_json::Value> {
    let queued = runtime.handle_incoming(connection, json!({
        "id": 6, "method": "session/queue/push", "params": {
            "sessionId": session, "input": [{"type":"text","text":"must wait"}], "idempotencyKey":"wait"
        }
    })).await.context("submit")?;
    assert_eq!(queued.get("error"), None, "{queued}");
    Ok(queued["result"]["entry"].clone())
}

fn answer(interaction: Interaction, request: &serde_json::Value) -> serde_json::Value {
    let result = match interaction {
        Interaction::Approval => {
            json!({"requestId":request["params"]["approvalId"], "decision":{"decision":"denied","scope":"once","decidedAt":chrono::Utc::now()}})
        }
        Interaction::Question => {
            json!({"requestId":request["params"]["requestId"],"answers":{"choice":{"answers":["A"]}}})
        }
    };
    json!({"id":request["id"], "result": result})
}

#[derive(Clone, Copy, Debug)]
enum Exit {
    Shutdown,
    Lost,
}

async fn restart(interaction: Interaction, exit: Exit) -> Result<()> {
    let (root, provider, runtime) = fixture(interaction, /*probe_count*/ 1)?;
    let (client, _events, session, _, _) =
        park_turn(interaction, &runtime, &root.path().join("workspace")).await?;
    let queued = enqueue(&runtime, client, session).await?;
    assert_eq!(
        control_states(root.path(), session)?,
        vec![ItemState::Waiting]
    );
    if matches!(exit, Exit::Shutdown) {
        runtime.shutdown().await;
    }
    // Lost simulates a process death at the committed waiting item, before cleanup.
    let restarted = build_runtime(root.path(), provider.clone());
    let (connection, mut events) = initialize_connection(&restarted).await?;
    let resumed = restarted
        .handle_incoming(
            connection,
            json!({
                "id":9,"method":"session/resume","params":{"sessionId":session}
            }),
        )
        .await
        .context("resume")?;
    assert_eq!(resumed.get("error"), None, "{resumed}");
    assert_eq!(
        subscribe(&restarted, connection, session).await?,
        Vec::<serde_json::Value>::new()
    );
    assert_eq!(
        control_states(root.path(), session)?,
        vec![ItemState::Waiting, ItemState::Interrupted]
    );
    let listed = restarted
        .handle_incoming(
            connection,
            json!({
                "id":11,"method":"session/queue/list","params":{"sessionId":session}
            }),
        )
        .await
        .context("queue")?;
    assert_eq!(
        listed["result"]["entries"][0]["queueItemId"],
        queued["queueItemId"]
    );
    assert_eq!(provider.stream_requests.lock().expect("requests").len(), 1);
    while let Ok(frame) = events.try_recv() {
        assert_ne!(frame["method"], interaction.method());
    }
    Ok(())
}

#[tokio::test]
async fn restart_never_reissues_an_unanswered_approval_or_dispatches_its_followup() -> Result<()> {
    restart(Interaction::Approval, Exit::Lost).await?;
    restart(Interaction::Approval, Exit::Shutdown).await
}

#[tokio::test]
async fn restart_never_reissues_an_unanswered_question_or_dispatches_its_followup() -> Result<()> {
    restart(Interaction::Question, Exit::Lost).await?;
    restart(Interaction::Question, Exit::Shutdown).await
}

#[tokio::test]
async fn reconnect_to_live_turn_can_answer_the_original_question_or_approval() -> Result<()> {
    for interaction in [Interaction::Approval, Interaction::Question] {
        let (root, provider, runtime) = fixture(interaction, /*probe_count*/ 1)?;
        let (client, _events, session, turn, _) =
            park_turn(interaction, &runtime, &root.path().join("workspace")).await?;
        runtime.unregister_connection(client).await;
        let (connection, mut events) = initialize_connection(&runtime).await?;
        let waiting = subscribe(&runtime, connection, session).await?;
        assert_eq!(waiting.len(), 1, "{interaction:?}");
        let request = collect_until(&mut events, |event| event["method"] == interaction.method())
            .await?
            .pop()
            .context("reissued request")?;
        assert_eq!(provider.stream_requests.lock().expect("requests").len(), 1);
        runtime
            .handle_incoming(connection, answer(interaction, &request))
            .await;
        collect_until(&mut events, |event| {
            turn_completed_status(event, &turn).is_some()
        })
        .await?;
        assert_eq!(
            control_states(root.path(), session)?,
            vec![ItemState::Waiting, ItemState::Completed]
        );
        assert_eq!(provider.stream_requests.lock().expect("requests").len(), 2);
    }
    Ok(())
}

#[tokio::test]
async fn stop_expires_controls_and_late_answers_have_no_effect() -> Result<()> {
    for interaction in [Interaction::Approval, Interaction::Question] {
        let (root, provider, runtime) = fixture(interaction, /*probe_count*/ 1)?;
        let (client, _events, session, _, request) =
            park_turn(interaction, &runtime, &root.path().join("workspace")).await?;
        enqueue(&runtime, client, session).await?;
        let stopped = runtime.handle_incoming(client,json!({
            "id":7,"method":"session/interrupt","params":{"scope":{"scope":"session","sessionId":session}}
        })).await.context("stop")?;
        assert_eq!(stopped.get("error"), None, "{stopped}");
        runtime
            .handle_incoming(client, answer(interaction, &request))
            .await;
        assert_eq!(
            subscribe(&runtime, client, session).await?,
            Vec::<serde_json::Value>::new()
        );
        assert_eq!(
            control_states(root.path(), session)?,
            vec![ItemState::Waiting, ItemState::Interrupted]
        );
        assert_eq!(provider.stream_requests.lock().expect("requests").len(), 1);
    }
    Ok(())
}

#[tokio::test]
async fn explicit_recovery_issues_a_fresh_control_and_rejects_the_old_response() -> Result<()> {
    for interaction in [Interaction::Approval, Interaction::Question] {
        let (root, _provider, runtime) = fixture(interaction, /*probe_count*/ 2)?;
        let (client, mut events, session, turn, old) =
            park_turn(interaction, &runtime, &root.path().join("workspace")).await?;
        let stopped = runtime.handle_incoming(client,json!({
            "id":7,"method":"session/interrupt","params":{"scope":{"scope":"session","sessionId":session}}
        })).await.context("stop")?;
        assert_eq!(stopped.get("error"), None, "{stopped}");
        let recovered = runtime
            .handle_incoming(
                client,
                json!({
                    "id":8, "method":"session/recover", "params":{
                        "sessionId":session, "idempotencyKey":"recover-once"
                    }
                }),
            )
            .await
            .context("recover")?;
        assert_eq!(
            recovered["result"]["turn"]["id"], turn,
            "{interaction:?} {recovered}"
        );
        let fresh = collect_until(&mut events, |event| event["method"] == interaction.method())
            .await?
            .pop()
            .context("fresh control")?;
        let stale_answer = answer(interaction, &old);
        let actual_answer = answer(interaction, &fresh);
        assert_ne!(
            actual_answer["result"]["requestId"],
            stale_answer["result"]["requestId"]
        );
        runtime.handle_incoming(client, stale_answer).await;
        let live = subscribe(&runtime, client, session).await?;
        assert_eq!(live.len(), 1);
        assert_eq!(live[0]["requestId"], actual_answer["result"]["requestId"]);
        runtime.handle_incoming(client, actual_answer).await;
        collect_until(&mut events, |event| {
            turn_completed_status(event, &turn).as_deref() == Some("completed")
        })
        .await?;
        let history = devo_core::read_canonical_history_for_session(
            &root
                .path()
                .join("sessions")
                .join(format!("{session}.jsonl")),
            &session,
        )?;
        let rows = history
            .items
            .iter()
            .filter(|item| {
                matches!(
                    item.item,
                    Item::Approval { .. } | Item::UserInputRequest { .. }
                )
            })
            .map(|item| (item.id, item.state))
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 4);
        assert_ne!(rows[0].0, rows[2].0);
        assert_eq!(
            rows,
            vec![
                (rows[0].0, ItemState::Waiting),
                (rows[0].0, ItemState::Interrupted),
                (rows[2].0, ItemState::Waiting),
                (rows[2].0, ItemState::Completed)
            ]
        );
    }
    Ok(())
}
