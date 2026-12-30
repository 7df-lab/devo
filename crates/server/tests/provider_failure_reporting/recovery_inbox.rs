use super::*;
use pretty_assertions::assert_eq;

#[path = "../support/subagent_lifecycle.rs"]
mod subagent_support;

#[derive(Default)]
struct OfflineWithChildrenRouter {
    parent: AtomicUsize,
    first_child: AtomicUsize,
    second_child: AtomicUsize,
    release: tokio::sync::Notify,
    release_late_child: tokio::sync::Notify,
    first_resumed_request: Mutex<Option<String>>,
}

#[async_trait]
impl ProviderRouter for OfflineWithChildrenRouter {
    async fn stream(
        &self,
        _route: ProviderRoute,
        request: ModelRequest,
    ) -> Result<std::pin::Pin<Box<dyn Stream<Item = Result<StreamEvent>> + Send>>, ProviderError>
    {
        let messages = serde_json::to_string(&request.messages).expect("serialize model messages");
        let child = if messages.contains("probe-child-a") {
            Some((&self.first_child, "first child requests steering"))
        } else if messages.contains("probe-child-b") {
            Some((&self.second_child, "second child requests steering"))
        } else {
            None
        };
        if let Some((attempt, note)) = child {
            if attempt.fetch_add(1, Ordering::SeqCst) != 0 {
                return Ok(Box::pin(stream::pending()));
            }
            if note == "second child requests steering" {
                self.release_late_child.notified().await;
            }
            let delivery = if note == "second child requests steering" {
                ", delivery_mode='steer'"
            } else {
                ""
            };
            let code = format!(
                "receipt = await agent_message.send({note:?}, receiver_role='parent'{delivery})\nprint(receipt)"
            );
            let subagent_support::StreamScript::Events(events) =
                subagent_support::ScriptedProvider::ipython_code_tool_call(&code)
            else {
                unreachable!("expected immediate tool events")
            };
            return Ok(Box::pin(stream::iter(events.into_iter().map(Ok))));
        }
        let attempt = self.parent.fetch_add(1, Ordering::SeqCst);
        if attempt == 1 {
            self.release.notified().await;
        }
        if attempt < FAILING_ATTEMPTS {
            return Ok(Box::pin(stream::iter(vec![Err(
                ProviderError::ProviderServerError {
                    message: PROVIDER_ERROR_TEXT.into(),
                    status_code: Some(500),
                    provider_name: Some("openai".into()),
                }
                .into(),
            )])));
        }
        self.first_resumed_request
            .lock()
            .expect("request mutex")
            .get_or_insert(messages);
        Ok(Box::pin(stream::iter(vec![Ok(StreamEvent::MessageDone {
            response: model_response("provider recovered"),
        })])))
    }

    async fn complete(
        &self,
        _route: ProviderRoute,
        _request: ModelRequest,
    ) -> Result<ModelResponse, ProviderError> {
        Ok(model_response("Generated title"))
    }

    fn has_available_route(&self, _route: &ProviderRoute) -> bool {
        true
    }

    fn name(&self) -> &str {
        "offline-with-children"
    }
}

#[tokio::test]
async fn child_inbox_waits_for_explicit_recovery_of_the_original_turn() -> Result<()> {
    use serde_json::json;
    let data_root = TempDir::new()?;
    write_provider_config(data_root.path())?;
    let router = Arc::new(OfflineWithChildrenRouter::default());
    let runtime = TestRuntime::new(Arc::new(UnusedProvider))
        .router(router.clone())
        .with_named_model("default-model", "Default Model")
        .default_model("default-model")
        .db_file("probe.db")
        .runtime(data_root.path());
    let (connection, mut notifications) = initialize_connection(&runtime).await?;
    let session = start_session(&runtime, connection, data_root.path()).await?;
    let session_id = session.id;
    let original = start_turn(&runtime, connection, session_id, 91).await?;
    timeout(Duration::from_secs(15), async {
        while let Some(event) = notifications.recv().await {
            if event["method"] == "model/queryRetrying" {
                return;
            }
        }
        panic!("notification stream closed");
    })
    .await
    .context("first parent retry")?;
    let rpc = |id: u64, method: &'static str, params| {
        let runtime = Arc::clone(&runtime);
        async move {
            runtime
                .handle_incoming(connection, json!({"id":id,"method":method,"params":params}))
                .await
                .expect("RPC response")
        }
    };
    for (index, marker) in ["probe-child-a", "probe-child-b"].into_iter().enumerate() {
        let child = rpc(
            92 + index as u64,
            "task/start",
            json!({
                "kind": "agent", "sessionId": session_id,
                "input": [{"type":"text","text":marker}], "forkTurns": "none",
                "idempotencyKey": marker,
            }),
        )
        .await;
        assert!(child["result"].is_object(), "{child}");
    }
    let read_queue = |count| {
        let rpc = &rpc;
        async move {
            timeout(Duration::from_secs(20), async {
                loop {
                    let queue =
                        rpc(95, "session/queue/list", json!({"sessionId":session_id})).await;
                    if queue["result"]["entries"]
                        .as_array()
                        .is_some_and(|entries| entries.len() == count)
                    {
                        break queue;
                    }
                    tokio::time::sleep(Duration::from_millis(40)).await;
                }
            })
            .await
            .context("child messages entered the parent inbox")
        }
    };
    read_queue(1).await?;
    router.release.notify_one();
    let offered = timeout(Duration::from_secs(20), async {
        while let Some(event) = notifications.recv().await {
            if event["method"] == "turn/recoveryUpdated"
                && event["params"]["sessionId"] == json!(session_id)
                && event["params"]["recovery"].is_object()
            {
                return event["params"]["recovery"].clone();
            }
        }
        panic!("notification stream closed");
    })
    .await
    .context("parent recoverable while a child is still waiting to send")?;
    router.release_late_child.notify_one();
    let queued = read_queue(2).await?;
    let entries = queued["result"]["entries"]
        .as_array()
        .expect("queue entries");
    let mut previews: Vec<_> = entries
        .iter()
        .map(|entry| entry["preview"].as_str().unwrap())
        .collect();
    previews.sort_unstable();
    assert_eq!(
        previews,
        [
            "first child requests steering",
            "second child requests steering"
        ]
    );
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry["delivery"].as_str())
            .collect::<Vec<_>>(),
        [Some("followUp"), Some("steer")]
    );
    assert_eq!(offered["turnId"], json!(original));
    assert_eq!(router.parent.load(Ordering::SeqCst), FAILING_ATTEMPTS);
    let rejected = rpc(
        96,
        "turn/start",
        json!({
            "sessionId":session_id, "input":[{"type":"text","text":"continue with my direction"}],
            "idempotencyKey":"probe-direct-send",
        }),
    )
    .await;
    // An unsuccessful exclusive start cannot displace recovery. A fresh
    // queue/push would abandon it, so recover before sending human work.
    assert_eq!(rejected["error"]["code"], json!("TurnAlreadyRunning"));
    assert_eq!(router.parent.load(Ordering::SeqCst), FAILING_ATTEMPTS);
    let read = rpc(98, "turn/recovery/read", json!({"sessionId":session_id})).await;
    assert_eq!(read["result"]["recovery"], offered);
    let params = json!({
        "sessionId":session_id, "expectedTurnId": original, "recoveryRevision": offered["revision"],
        "idempotencyKey":"recover-original",
    });
    let mut invalid = params.clone();
    invalid["input"] = json!([{"type":"text","text":"unexpected input"}]);
    assert!(rpc(99, "turn/resume", invalid).await["error"].is_object());
    let resumed = rpc(100, "turn/resume", params.clone()).await;
    assert_eq!(
        resumed["result"]["turn"]["id"],
        json!(original),
        "{resumed}"
    );
    let duplicate = rpc(101, "turn/resume", params).await;
    assert_eq!(duplicate["result"], resumed["result"]);
    wait_for_turn_completed(&mut notifications, original).await?;
    let resumed_request = router.first_resumed_request.lock().expect("request mutex");
    let resumed_request = resumed_request
        .as_deref()
        .context("missing resumed request")?;
    assert!(!resumed_request.contains("unexpected input"));
    assert_eq!(resumed_request.matches("try the provider").count(), 1);
    assert!(
        !resumed_request.contains("second child requests steering"),
        "the follow-up at the inbox head remains ahead of the child steer"
    );
    Ok(())
}

#[tokio::test]
async fn recovered_input_survives_immediate_context_compaction() -> Result<()> {
    use serde_json::json;

    let data_root = TempDir::new()?;
    write_provider_config(data_root.path())?;
    let router = Arc::new(ExhaustingRouter {
        attempts: AtomicUsize::new(FAILING_ATTEMPTS),
        force_resume_compaction: true,
        ..Default::default()
    });
    let runtime = build_runtime(data_root.path(), Arc::clone(&router))?;
    let (connection, mut notifications) = initialize_connection(&runtime).await?;
    let session = start_session(&runtime, connection, data_root.path()).await?;
    let session_id = SessionId::from(session.id.as_str());
    let previous = subagent_support::start_turn(
        &runtime,
        connection,
        session_id,
        &format!("{OLD_CONTEXT} ").repeat(2000),
    )
    .await?;
    wait_for_turn_completed(&mut notifications, TurnId::from(previous.turn.id.as_str())).await?;
    subagent_support::wait_for_session_idle(&runtime, connection, session_id).await?;

    router.attempts.store(0, Ordering::SeqCst);
    let original = start_turn(&runtime, connection, session_id, 30).await?;
    let recovery = timeout(Duration::from_secs(30), async {
        while let Some(event) = notifications.recv().await {
            if event["method"] == "turn/recoveryUpdated"
                && event["params"]["recovery"]["turnId"] == json!(original)
            {
                return Ok(event["params"]["recovery"].clone());
            }
        }
        anyhow::bail!("notification channel closed before recovery")
    })
    .await
    .context("recovery notification")??;
    let resumed = runtime
        .handle_incoming(connection, json!({
            "id": 31, "method": "turn/resume", "params": {
                "sessionId": session_id, "expectedTurnId": original,
                "recoveryRevision": recovery["revision"], "idempotencyKey": "resume-then-compact"
            }
        }))
        .await
        .context("resume response")?;
    assert_eq!(
        resumed["result"]["turn"]["id"],
        json!(original),
        "{resumed}"
    );
    wait_for_turn_completed(&mut notifications, original).await?;
    subagent_support::wait_for_session_idle(&runtime, connection, session_id).await?;

    let requests = router.requests();
    let resumed_requests: Vec<_> = requests[1 + FAILING_ATTEMPTS..]
        .iter()
        .map(|request| serde_json::to_string(&request.messages))
        .collect::<serde_json::Result<_>>()?;
    assert!(
        resumed_requests
            .first()
            .context("initial resume request")?
            .contains(OLD_CONTEXT)
    );
    let compacted = resumed_requests
        .last()
        .context("compacted resume request")?;
    assert_eq!(
        (
            compacted.contains("<compaction_summary>"),
            compacted.contains(OLD_CONTEXT),
            compacted.matches("try the provider").count(),
        ),
        (true, false, 1),
        "{compacted}"
    );
    Ok(())
}

#[tokio::test]
async fn crash_after_history_commit_before_first_checkpoint_recovers_without_a_second_item()
-> Result<()> {
    use serde_json::json;

    let root = TempDir::new()?;
    write_provider_config(root.path())?;
    let router = Arc::new(ExhaustingRouter {
        attempts: AtomicUsize::new(FAILING_ATTEMPTS),
        ..Default::default()
    });
    let runtime = build_runtime(root.path(), Arc::clone(&router))?;
    let (connection, mut notifications) = initialize_connection(&runtime).await?;
    let session = start_session(&runtime, connection, root.path()).await?;
    let turn = start_turn(&runtime, connection, session.id, /*id*/ 81).await?;
    wait_for_turn_completed(&mut notifications, turn).await?;
    subagent_support::wait_for_session_idle(&runtime, connection, session.id).await?;
    runtime.shutdown().await;
    drop(runtime);

    // Freeze the real journal at the durable boundary after the single delivery
    // record but before the first model checkpoint or terminal turn record.
    let path = rollout_path(root.path(), &session);
    let journal = std::fs::read_to_string(&path)?;
    let mut end = 0;
    let mut committed = None;
    for line in journal.split_inclusive('\n') {
        end += line.len();
        if let devo_core::RolloutLine::Item {
            item,
            delivery: Some(delivery),
            ..
        } = devo_core::parse_rollout_line(line.trim_end())?
            && item.turn_id == turn
        {
            assert_eq!(item.id, delivery.input.item_id);
            committed = Some(item.id);
            break;
        }
    }
    let item = committed.context("missing committed user input")?;
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)?
        .set_len(end as u64)?;
    let replay =
        devo_core::durable_execution::read_execution_replay_for_session(&path, &turn, &session.id)?;
    assert!(!replay.has_checkpoint);
    let restarted = build_runtime(root.path(), Arc::clone(&router))?;
    restarted.load_persisted_sessions().await?;
    let (connection, mut notifications) = initialize_connection(&restarted).await?;
    let opened = restarted
        .handle_incoming(
            connection,
            json!({
                "id": 82, "method": "session/resume", "params": {"sessionId":session.id}
            }),
        )
        .await
        .context("session/resume")?;
    assert_eq!(
        opened["result"]["recovery"]["turnId"],
        json!(turn),
        "{opened}"
    );
    assert_eq!(router.requests().len(), 1);
    let resumed = restarted
        .handle_incoming(
            connection,
            json!({
                "id": 83, "method": "session/recover", "params": {
                    "sessionId":session.id, "idempotencyKey":"before-first-checkpoint"
                }
            }),
        )
        .await
        .context("session/recover")?;
    assert_eq!(resumed["result"]["turn"]["id"], json!(turn), "{resumed}");
    wait_for_turn_completed(&mut notifications, turn).await?;
    subagent_support::wait_for_session_idle(&restarted, connection, session.id).await?;
    let requests = router.requests();
    assert_eq!(requests.len(), 2);
    let recovered = serde_json::to_string(&requests[1].messages)?;
    assert_eq!(recovered.matches("try the provider").count(), 1);
    let replay =
        devo_core::durable_execution::read_execution_replay_for_session(&path, &turn, &session.id)?;
    assert_eq!(replay.incorporated_input_ids, vec![item]);
    let history = devo_core::read_canonical_history_for_session(&path, &session.id)?;
    let user_items: Vec<_> = history
        .items
        .iter()
        .filter(|row| {
            row.turn_id == turn
                && matches!(
                    row.item,
                    devo_protocol::native::item::Item::UserMessage { .. }
                )
        })
        .map(|row| row.id)
        .collect();
    assert_eq!(user_items, vec![item]);
    restarted.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn recovery_replays_only_the_legacy_directive_confirmed_by_its_exact_receipt() -> Result<()> {
    use devo_core::durable_execution::{
        ExecutionRecord, RecoveryDisposition, RecoveryInput, RecoveryState,
        read_execution_replay_for_session,
    };
    use devo_protocol::ItemId;
    use devo_protocol::native::item::UserInput;
    use serde_json::json;
    use std::io::Write;

    let root = TempDir::new()?;
    write_provider_config(root.path())?;
    let router = Arc::new(ExhaustingRouter::default());
    let runtime = build_runtime(root.path(), Arc::clone(&router))?;
    let (connection, mut events) = initialize_connection(&runtime).await?;
    let session = start_session(&runtime, connection, root.path()).await?;
    let turn = start_turn(&runtime, connection, session.id, /*id*/ 91).await?;
    timeout(Duration::from_secs(/*secs*/ 30), async {
        while let Some(event) = events.recv().await {
            if event["method"] == "turn/recoveryUpdated"
                && event["params"]["recovery"]["turnId"] == json!(turn)
            {
                return Ok(());
            }
        }
        anyhow::bail!("notification channel closed before recovery")
    })
    .await??;
    runtime.shutdown().await;
    drop(runtime);

    // Older clients could stage instructions, crash, then use the same
    // idempotency key again. Only one of the two item IDs was accepted.
    let path = rollout_path(root.path(), &session);
    let original = read_execution_replay_for_session(&path, &turn, &session.id)?;
    let revision = original
        .recovery
        .context("missing recovery revision")?
        .revision;
    let stale = ItemId::new();
    let accepted = ItemId::new();
    let mut journal = std::fs::OpenOptions::new().append(true).open(&path)?;
    for (attempt, item_id, text) in [
        (1, stale, "unconfirmed directive"),
        (2, accepted, "confirmed legacy directive"),
    ] {
        let record = ExecutionRecord::Recovery {
            state: RecoveryState {
                revision: revision + u64::from(attempt),
                attempt,
                disposition: RecoveryDisposition::Resuming,
                reason: "Legacy recovery".into(),
                idempotency_key: Some("old-retry".into()),
            },
            input: Some(RecoveryInput {
                receipt_key: Some("old-retry".into()),
                item_id,
                content: vec![UserInput::Text { text: text.into() }],
                prompt_text: text.into(),
                prompt_messages: Vec::new(),
                prompt_images: Vec::new(),
            }),
        };
        let line = devo_core::RolloutLine::Internal {
            v: 2,
            timestamp: chrono::Utc::now(),
            session_id: session.id,
            turn_id: Some(turn),
            seq: 0,
            entry: devo_core::InternalRecord::Execution { record },
        };
        writeln!(journal, "{}", serde_json::to_string(&line)?)?;
    }
    journal.sync_all()?;
    drop(journal);
    let db = rusqlite::Connection::open(root.path().join("provider_failure_reporting.db"))?;
    db.execute(
        "INSERT INTO inbox_recoveries(session_id, request_key, request_hash, input_item_id, outcome)
         VALUES (?1, 'old-retry', x'0102', ?2, '{}')",
        [session.id.as_str(), accepted.as_str()],
    )?;
    drop(db);

    let restarted = build_runtime(root.path(), Arc::clone(&router))?;
    restarted.load_persisted_sessions().await?;
    let (connection, mut events) = initialize_connection(&restarted).await?;
    let opened = restarted
        .handle_incoming(
            connection,
            json!({
                "id": 92, "method": "session/resume", "params": {"sessionId": session.id}
            }),
        )
        .await
        .context("session/resume")?;
    assert_eq!(
        opened["result"]["recovery"]["turnId"],
        json!(turn),
        "{opened}"
    );
    let resumed = restarted
        .handle_incoming(
            connection,
            json!({
                "id": 93, "method": "session/recover",
                "params": {"sessionId":session.id, "idempotencyKey":"argument-free-retry"}
            }),
        )
        .await
        .context("session/recover")?;
    assert_eq!(resumed["result"]["turn"]["id"], json!(turn), "{resumed}");
    wait_for_turn_completed(&mut events, turn).await?;
    let requests = router.requests();
    let prompt = serde_json::to_string(&requests.last().context("missing request")?.messages)?;
    assert_eq!(prompt.matches("confirmed legacy directive").count(), 1);
    assert!(!prompt.contains("unconfirmed directive"));
    let replay = read_execution_replay_for_session(&path, &turn, &session.id)?;
    let mut ids = original.incorporated_input_ids;
    ids.push(accepted);
    assert_eq!(replay.incorporated_input_ids, ids);
    assert!(replay.recovery_inputs.is_empty());
    let history = devo_core::read_canonical_history_for_session(&path, &session.id)?;
    let projected: Vec<_> = history
        .items
        .iter()
        .filter_map(|row| [stale, accepted].contains(&row.id).then_some(row.id))
        .collect();
    assert_eq!(projected, vec![accepted]);
    restarted.shutdown().await;
    Ok(())
}
