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
async fn child_inbox_waits_for_explicit_recovery_and_direction_reaches_original_turn() -> Result<()>
{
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
    assert_eq!(rejected["error"]["code"], json!("TurnRecoveryRequired"));
    let queued_human = rpc(
        97,
        "session/queue/push",
        json!({
            "sessionId": session_id, "input":[{"type":"text","text":"ordinary follow-up"}],
            "idempotencyKey":"probe-queue-send",
        }),
    )
    .await;
    assert_eq!(queued_human["result"]["outcome"], json!("queued"));
    assert_eq!(router.parent.load(Ordering::SeqCst), FAILING_ATTEMPTS);
    let read = rpc(98, "turn/recovery/read", json!({"sessionId":session_id})).await;
    assert_eq!(read["result"]["recovery"], offered);
    let mut params = json!({
        "sessionId":session_id, "expectedTurnId": original, "recoveryRevision": offered["revision"],
        "input": [], "idempotencyKey":"recover-with-direction",
    });
    assert!(rpc(99, "turn/resume", params.clone()).await["error"].is_object());
    params["input"] = json!([{"type":"text","text":"apply the new direction"}]);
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
    assert_eq!(
        resumed_request.matches("apply the new direction").count(),
        1
    );
    assert!(resumed_request.contains("try the provider"));
    assert!(!resumed_request.contains("ordinary follow-up"));
    assert!(
        !resumed_request.contains("second child requests steering"),
        "the follow-up at the inbox head remains ahead of the child steer"
    );
    Ok(())
}

#[tokio::test]
async fn recovery_direction_survives_immediate_context_compaction() -> Result<()> {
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
                "recoveryRevision": recovery["revision"], "idempotencyKey": "resume-then-compact",
                "input": [{"type":"text", "text": RECOVERY_DIRECTION}]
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
            compacted.matches(RECOVERY_DIRECTION).count(),
        ),
        (true, false, 1, 1),
        "{compacted}"
    );
    Ok(())
}
