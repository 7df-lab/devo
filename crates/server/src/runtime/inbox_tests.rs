use super::*;
use anyhow::{Context, Result};
use async_trait::async_trait;
use devo_protocol::{
    ModelRequest, ModelResponse, ResponseContent, ResponseMetadata, StopReason, StreamEvent, Usage,
};
use devo_provider::ModelProviderSDK;
use pretty_assertions::assert_eq;
use serde_json::json;
use std::{pin::Pin, sync::Mutex as StdMutex, time::Duration};
use tokio::sync::Semaphore;

struct InboxProvider {
    requests: StdMutex<Vec<ModelRequest>>,
    started: Semaphore,
    release: Semaphore,
}
#[async_trait]
impl ModelProviderSDK for InboxProvider {
    fn name(&self) -> &str {
        "inbox-fifo"
    }
    async fn completion(&self, _: ModelRequest) -> Result<ModelResponse> {
        anyhow::bail!("unexpected auxiliary call")
    }
    async fn completion_stream(
        &self,
        request: ModelRequest,
    ) -> Result<Pin<Box<dyn futures::Stream<Item = Result<StreamEvent>> + Send>>> {
        self.requests.lock().unwrap().push(request);
        self.started.add_permits(1);
        self.release.acquire().await?.forget();
        Ok(Box::pin(futures::stream::iter([Ok(
            StreamEvent::MessageDone {
                response: ModelResponse {
                    id: "fifo-reply".into(),
                    content: vec![ResponseContent::Text("done".into())],
                    stop_reason: Some(StopReason::EndTurn),
                    usage: Usage::default(),
                    metadata: ResponseMetadata::default(),
                },
            },
        )])))
    }
}

#[tokio::test]
async fn followup_head_blocks_later_steer_until_next_turn() -> Result<()> {
    let home = tempfile::tempdir()?;
    let provider = Arc::new(InboxProvider {
        requests: StdMutex::new(Vec::new()),
        started: Semaphore::new(/*permits*/ 0),
        release: Semaphore::new(/*permits*/ 0),
    });
    let runtime = crate::test_support::TestRuntime::new(provider.clone())
        .with_test_model()
        .runtime(home.path());
    let (tx, mut rx) = crate::test_outbound_channel(512);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    runtime.handle_incoming(connection,json!({"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"fifo","title":"test","version":"1"}}})).await;
    let created = runtime.handle_incoming(connection,json!({"id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"fifo-session"}})).await.context("new session")?;
    let session = SessionId::from(
        created["result"]["session"]["id"]
            .as_str()
            .context("session id")?,
    );
    let started = runtime.handle_incoming(connection,json!({"id":3,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"INITIAL"}],"idempotencyKey":"initial"}})).await.context("start")?;
    assert!(started.get("error").is_none(), "{started}");
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    let turn_id = started["result"]["turn"]["id"].clone();
    let a = runtime.handle_incoming(connection,json!({"id":4,"method":"session/queue/push","params":{"sessionId":session,"input":[{"type":"text","text":"FOLLOW_A"}],"idempotencyKey":"a"}})).await.context("queue A")?;
    assert!(a.get("error").is_none(), "{a}");
    let b = runtime.handle_incoming(connection,json!({"id":5,"method":"turn/steer","params":{"sessionId":session,"expectedTurnId":turn_id,"input":[{"type":"text","text":"STEER_B"}],"idempotencyKey":"b"}})).await.context("queue B")?;
    assert!(b.get("error").is_none(), "{b}");
    let queued = runtime
        .deps
        .db
        .list_pending(&session, crate::db::QueueType::Turn)?;
    assert_eq!(
        queued
            .iter()
            .map(|item| item.delivery())
            .collect::<Vec<_>>(),
        vec![
            devo_protocol::native::host_message::HostMessageDelivery::FollowUp,
            devo_protocol::native::host_message::HostMessageDelivery::Steer
        ]
    );
    assert_eq!(provider.requests.lock().unwrap().len(), 1);
    provider.release.add_permits(1);
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    let second = serde_json::to_string(&provider.requests.lock().unwrap()[1])?;
    assert!(
        second.find("FOLLOW_A").context("A in model")?
            < second.find("STEER_B").context("B in model")?
    );
    let active = runtime
        .runtime_active_turn_id(session)
        .await
        .context("active second turn")?;
    assert_ne!(json!(active), turn_id);
    let retry = runtime.handle_incoming(connection,json!({"id":6,"method":"session/queue/push","params":{"sessionId":session,"input":[{"type":"text","text":"FOLLOW_A"}],"idempotencyKey":"a"}})).await.context("retry A")?;
    assert_eq!(retry["result"]["outcome"], json!("alreadyAccepted"));
    assert!(
        runtime
            .deps
            .db
            .list_pending(&session, crate::db::QueueType::Turn)?
            .is_empty()
    );
    // A steer at the head is consumed on the next model boundary of the SAME
    // turn, without requiring a keyboard event or another client request.
    let steer = runtime.handle_incoming(connection,json!({"id":7,"method":"turn/steer","params":{"sessionId":session,"expectedTurnId":active,"input":[{"type":"text","text":"STEER_C"}],"idempotencyKey":"c"}})).await.context("head steer")?;
    assert!(steer.get("error").is_none(), "{steer}");
    provider.release.add_permits(1);
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    assert_eq!(runtime.runtime_active_turn_id(session).await, Some(active));
    let third = serde_json::to_string(&provider.requests.lock().unwrap()[2])?;
    assert!(
        third.find("STEER_B").context("B in request")?
            < third.find("STEER_C").context("C in request")?
    );
    provider.release.add_permits(10);
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

#[tokio::test]
async fn rejected_turn_header_never_publishes_waiting_or_active_work() -> Result<()> {
    let home = tempfile::tempdir()?;
    let provider = Arc::new(InboxProvider {
        requests: StdMutex::new(Vec::new()),
        started: Semaphore::new(/*permits*/ 0),
        release: Semaphore::new(/*permits*/ 0),
    });
    let runtime = crate::test_support::TestRuntime::new(provider.clone())
        .with_test_model()
        .runtime(home.path());
    let (tx, mut rx) = crate::test_outbound_channel(512);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    runtime.handle_incoming(connection,json!({"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"failure-test","title":"test","version":"1"}}})).await;
    let created = runtime.handle_incoming(connection,json!({"id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"failure-session"}})).await.context("new session")?;
    let session = SessionId::from(
        created["result"]["session"]["id"]
            .as_str()
            .context("session id")?,
    );
    let handle = runtime.session(session).await.context("handle")?;
    let path = handle
        .rollout_path()
        .await
        .flatten()
        .context("rollout path")?;
    // Close the temporary journal while keeping the actor alive, injecting a
    // deterministic append failure before materialization.
    assert!(runtime.rollout_store.delete_session_journal(
        &session,
        Some(&path),
        /*session_dir*/ None,
        /*delete_root_tree*/ false,
    )?);
    let started = runtime.handle_incoming(connection,json!({"id":3,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"uncertain claim"}],"idempotencyKey":"failure-input"}})).await.context("failed start")?;
    assert!(started.get("error").is_some(), "{started}");
    let listed = runtime
        .handle_incoming(
            connection,
            json!({"id":4,"method":"session/queue/list","params":{"sessionId":session}}),
        )
        .await
        .context("queue list")?;
    assert_eq!(listed["result"]["entries"], json!([]));
    let later = runtime.handle_incoming(connection,json!({"id":5,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"later independent input"}],"idempotencyKey":"later"}})).await.context("later start")?;
    assert!(later.get("error").is_some(), "{later}");
    assert!(provider.requests.lock().unwrap().is_empty());
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

#[tokio::test]
async fn failed_steer_history_persistence_preserves_the_uncommitted_prefix() -> Result<()> {
    // A storage path containing an HTTP-looking status must not turn a local
    // accounting failure into a retry of an already successful model request.
    let home = tempfile::Builder::new().prefix("inbox-503-").tempdir()?;
    let provider = Arc::new(InboxProvider {
        requests: StdMutex::new(Vec::new()),
        started: Semaphore::new(/*permits*/ 0),
        release: Semaphore::new(/*permits*/ 0),
    });
    let runtime = crate::test_support::TestRuntime::new(provider.clone())
        .with_test_model()
        .runtime(home.path());
    let (tx, mut rx) = crate::test_outbound_channel(512);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    runtime.handle_incoming(connection,json!({"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"steer-failure","title":"test","version":"1"}}})).await;
    let created = runtime.handle_incoming(connection,json!({"id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"steer-failure-session"}})).await.context("new")?;
    let session = SessionId::from(created["result"]["session"]["id"].as_str().context("id")?);
    let started = runtime.handle_incoming(connection,json!({"id":3,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"INITIAL"}],"idempotencyKey":"initial"}})).await.context("start")?;
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    let turn_id = started["result"]["turn"]["id"].clone();
    for index in 0..2 {
        let admitted = runtime.handle_incoming(connection,json!({"id":4+index,"method":"turn/steer","params":{"sessionId":session,"expectedTurnId":turn_id,"input":[{"type":"text","text":format!("STEER_{index}")}],"idempotencyKey":format!("steer-{index}")}})).await.context("steer")?;
        assert!(admitted.get("error").is_none(), "{admitted}");
    }
    let handle = runtime.session(session).await.context("handle")?;
    let path = handle.rollout_path().await.flatten().context("rollout")?;
    assert!(runtime.rollout_store.delete_session_journal(
        &session,
        Some(&path),
        /*session_dir*/ None,
        /*delete_root_tree*/ false,
    )?);
    // Invoke the same host boundary while the provider is gated so the
    // injected journal failure targets steering persistence, not response I/O.
    runtime
        .deliver_inbox_steers(session, TurnId::from(turn_id.as_str().unwrap()))
        .await
        .expect_err("steer history append must fail");
    provider.release.add_permits(1);
    let settled = tokio::time::timeout(Duration::from_secs(/*secs*/ 15), async {
        loop {
            let snapshot = handle.turn_reservation_snapshot().await.unwrap();
            if runtime.runtime_active_turn_id(session).await.is_none()
                && snapshot.active_turn.is_none()
                && snapshot.pending_turn_queue.lock().unwrap().len() == 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(/*millis*/ 10)).await;
        }
    })
    .await;
    if settled.is_err() {
        let snapshot = handle.turn_reservation_snapshot().await.unwrap();
        eprintln!(
            "settle timeout active={:?} actor={:?} pending={:?} steer={:?} requests={}",
            runtime.runtime_active_turn_id(session).await,
            snapshot.active_turn,
            snapshot.pending_turn_queue.lock().unwrap(),
            snapshot.steer_input_queue.lock().unwrap(),
            provider.requests.lock().unwrap().len()
        );
    }
    settled.context("failed boundary did not settle")?;
    let listed = runtime
        .handle_incoming(
            connection,
            json!({"id":8,"method":"session/queue/list","params":{"sessionId":session}}),
        )
        .await
        .context("list")?;
    let entries = listed["result"]["entries"]
        .as_array()
        .context("retained waiters")?;
    assert_eq!(
        entries.iter().map(|e| &e["preview"]).collect::<Vec<_>>(),
        vec!["STEER_0", "STEER_1"]
    );
    let history_ids = handle
        .transcript_items()
        .await
        .context("transcript")?
        .into_iter()
        .map(|row| json!(row.item_id))
        .collect::<Vec<_>>();
    assert!(
        entries
            .iter()
            .all(|e| !history_ids.contains(&e["queueItemId"]))
    );
    assert_eq!(provider.requests.lock().unwrap().len(), 1);
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

#[tokio::test]
async fn stop_between_host_admission_and_drain_keeps_result_waiting() -> Result<()> {
    let home = tempfile::tempdir()?;
    let provider = Arc::new(InboxProvider {
        requests: StdMutex::new(Vec::new()),
        started: Semaphore::new(/*permits*/ 0),
        release: Semaphore::new(/*permits*/ 0),
    });
    let runtime = crate::test_support::TestRuntime::new(provider.clone())
        .with_test_model()
        .runtime(home.path());
    let (tx, mut rx) = crate::test_outbound_channel(512);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    runtime.handle_incoming(connection,json!({"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"interrupt-race","title":"test","version":"1"}}})).await;
    let created = runtime.handle_incoming(connection,json!({"id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"interrupt-session"}})).await.context("new")?;
    let session = SessionId::from(created["result"]["session"]["id"].as_str().context("id")?);
    let handle = runtime.session(session).await.context("handle")?;
    let gate = handle.lock_state_change().await;
    let snapshot = runtime
        .session_turn_reservation_snapshot(session)
        .await
        .context("snapshot")?;
    let item = devo_protocol::PendingInputItem::new(
        devo_protocol::PendingInputKind::UserText {
            text: "completed work".into(),
        },
        Some(
            json!({"host_message_origin":{"eventId":"race-completion","source":"agent","sender":"child","delivery":"followUp"}}),
        ),
        chrono::Utc::now(),
    );
    runtime.persist_inbox_item(
        &snapshot,
        &item,
        crate::db::AdmissionEffect::Preserve,
        crate::runtime::inbox::InboxDestination::Waiting,
    )?;
    // Precisely model the interrupt winning after commit but before the host's
    // drain obtains this same gate; no scheduling sleeps are involved.
    runtime.suspend_background_input(session);
    drop(gate);
    runtime.drain_queue_if_idle(session).await;
    let snapshot = handle
        .turn_reservation_snapshot()
        .await
        .context("held snapshot")?;
    let pending = snapshot
        .pending_turn_queue
        .lock()
        .unwrap()
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(json!(pending), json!([item]));
    assert!(provider.requests.lock().unwrap().is_empty());
    let retry = runtime.handle_incoming(connection, json!({"id":3,"method":"session/queue/retry","params":{"sessionId":session,"queueItemId":item.id}})).await.context("retry")?;
    assert!(retry.get("error").is_some(), "{retry}");
    assert!(runtime.background_input_suspended(session));
    let woke = runtime.handle_incoming(connection, json!({"id":4,"method":"session/queue/push","params":{"sessionId":session,"idempotencyKey":"wake","input":[{"type":"text","text":"NEW_HUMAN_INPUT"}]}})).await.context("human wake")?;
    assert_eq!(woke["result"]["entry"]["position"], 2, "{woke}");
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    assert!(!runtime.background_input_suspended(session));
    let first = serde_json::to_string(&provider.requests.lock().unwrap()[0])?;
    assert!(first.contains("completed work") && !first.contains("NEW_HUMAN_INPUT"));
    provider.release.add_permits(1);
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    let second = serde_json::to_string(&provider.requests.lock().unwrap()[1])?;
    assert!(second.contains("NEW_HUMAN_INPUT"));
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

#[tokio::test]
async fn stop_keeps_human_waiters_and_next_unique_send_appends_then_drains() -> Result<()> {
    let home = tempfile::tempdir()?;
    let provider = Arc::new(InboxProvider {
        requests: StdMutex::new(Vec::new()),
        started: Semaphore::new(/*permits*/ 0),
        release: Semaphore::new(/*permits*/ 0),
    });
    let runtime = crate::test_support::TestRuntime::new(provider.clone())
        .with_test_model()
        .runtime(home.path());
    let (tx, mut rx) = crate::test_outbound_channel(512);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    runtime.handle_incoming(connection,json!({"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"stop-fifo","title":"test","version":"1"}}})).await;
    let created = runtime.handle_incoming(connection,json!({"id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"stop-fifo-session"}})).await.context("new session")?;
    let session = SessionId::from(
        created["result"]["session"]["id"]
            .as_str()
            .context("session id")?,
    );
    let started = runtime.handle_incoming(connection,json!({"id":3,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"INTERRUPTED_ACTIVE"}],"idempotencyKey":"active"}})).await.context("start active turn")?;
    assert!(started.get("error").is_none(), "{started}");
    let active = started["result"]["turn"]["id"]
        .as_str()
        .context("active turn id")?;
    let wait_started = || async {
        tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
            .await??
            .forget();
        Ok::<_, anyhow::Error>(())
    };
    wait_started().await?;
    let push = |request_id, key, text| {
        runtime.handle_incoming(connection, json!({"id": request_id, "method":"session/queue/push","params":{"sessionId":session,"input":[{"type":"text","text":text}],"idempotencyKey":key}}))
    };
    // Force both callers through the optimistic receipt read before either
    // can linearize admission. No sleeps or scheduler assumptions.
    let handle = runtime.session(session).await.context("session")?;
    let guard = handle.lock_state_change().await;
    let send = |id| {
        runtime.handle_session_queue_push(connection,json!(id),json!({"sessionId":session,"input":[{"type":"text","text":"OLDER_A"}],"idempotencyKey":"old-a"}))
    };
    let mut left = std::pin::pin!(send(4));
    let mut right = std::pin::pin!(send(41));
    assert!(futures::poll!(&mut left).is_pending());
    assert!(futures::poll!(&mut right).is_pending());
    drop(guard);
    let (a, b) = tokio::join!(left, right);
    let (first, second) = if a["result"]["outcome"] == "queued" {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(first["result"]["outcome"], "queued", "{first}");
    assert_eq!(second["result"]["outcome"], "alreadyAccepted", "{second}");
    assert_eq!(
        second["result"]["queueItemId"],
        first["result"]["entry"]["queueItemId"]
    );
    let response = push(5, "old-b", "OLDER_B").await.context("queue input")?;
    assert_eq!(response["result"]["outcome"], "queued", "{response}");

    let stopped = runtime.handle_incoming(connection, json!({"id":6,"method":"session/interrupt","params":{"scope":{"scope":"session","sessionId":session}}})).await.context("stop active turn")?;
    assert_eq!(stopped["result"], json!({"interrupted":true}), "{stopped}");
    let duplicate = push(7, "old-a", "OLDER_A")
        .await
        .context("replay duplicate")?;
    assert_eq!(
        duplicate["result"]["outcome"], "alreadyAccepted",
        "{duplicate}"
    );
    let rejected = runtime.handle_incoming(connection, json!({"id":8,"method":"session/queue/push","params":{"sessionId":session,"input":[],"idempotencyKey":"empty"}})).await.context("reject empty input")?;
    assert!(rejected.get("error").is_some(), "{rejected}");
    runtime.drain_queue_if_idle(session).await;
    assert!(runtime.background_input_suspended(session));
    assert_eq!(provider.requests.lock().unwrap().len(), 1);
    let listed = runtime
        .handle_incoming(
            connection,
            json!({"id":9,"method":"session/queue/list","params":{"sessionId":session}}),
        )
        .await
        .context("list stopped queue")?;
    let entries = listed["result"]["entries"]
        .as_array()
        .context("waiting entries")?;
    assert_eq!(
        entries
            .iter()
            .map(|item| (
                item["preview"].as_str(),
                item["recoveryRequired"].as_bool().unwrap_or(false)
            ))
            .collect::<Vec<_>>(),
        [(Some("OLDER_A"), false), (Some("OLDER_B"), false)]
    );
    let next = push(10, "next", "WAKE_C")
        .await
        .context("admit wake input")?;
    assert_eq!(next["result"]["entry"]["position"], 3, "{next}");
    for (index, expected, must_not_have) in [
        (1, "OLDER_A", ["OLDER_B", "WAKE_C"].as_slice()),
        (2, "OLDER_B", ["WAKE_C"].as_slice()),
        (3, "WAKE_C", [].as_slice()),
    ] {
        wait_started().await?;
        let request = serde_json::to_string(&provider.requests.lock().unwrap()[index])?;
        assert!(
            request.contains(expected) && must_not_have.iter().all(|text| !request.contains(text)),
            "{request}"
        );
        assert_ne!(
            runtime
                .runtime_active_turn_id(session)
                .await
                .map(|id| id.to_string())
                .as_deref(),
            Some(active)
        );
        provider.release.add_permits(1);
    }
    assert_eq!(provider.requests.lock().unwrap().len(), 4);
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

#[tokio::test]
async fn committed_steer_stopped_before_prompt_take_never_returns_to_the_inbox() -> Result<()> {
    let home = tempfile::tempdir()?;
    let provider = Arc::new(InboxProvider {
        requests: StdMutex::new(Vec::new()),
        started: Semaphore::new(/*permits*/ 0),
        release: Semaphore::new(/*permits*/ 0),
    });
    let runtime = crate::test_support::TestRuntime::new(provider.clone())
        .with_test_model()
        .runtime(home.path());
    let (tx, mut rx) = crate::test_outbound_channel(512);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    runtime.handle_incoming(connection,json!({"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"fifo","title":"test","version":"1"}}})).await;
    let created = runtime.handle_incoming(connection,json!({"id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"fifo-session"}})).await.context("new session")?;
    let session = SessionId::from(
        created["result"]["session"]["id"]
            .as_str()
            .context("session id")?,
    );
    let started = runtime.handle_incoming(connection,json!({"id":3,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"INITIAL"}],"idempotencyKey":"initial"}})).await.context("start")?;
    assert!(started.get("error").is_none(), "{started}");
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    let turn_id = started["result"]["turn"]["id"].clone();

    let steer = runtime.handle_incoming(connection,json!({"id":5,"method":"turn/steer","params":{"sessionId":session,"expectedTurnId":turn_id,"input":[{"type":"text","text":"PERSISTED_STEER"}],"idempotencyKey":"stable"}})).await.context("steer")?;
    let id = &steer["result"]["entry"]["queueItemId"];
    assert!(id.is_string(), "{steer}");
    let turn: TurnId = serde_json::from_value(turn_id.clone())?;
    let path = runtime
        .session(session)
        .await
        .context("session")?
        .rollout_path()
        .await
        .flatten()
        .context("path")?;
    let handle = runtime.session(session).await.context("actor")?;
    let writer = handle.transcript_writer.lock().await;
    let transfer = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move { runtime.deliver_inbox_steers(session, turn).await }
    });
    tokio::time::timeout(Duration::from_secs(/*secs*/ 5), async {
        while handle.inbox_delivery.available_permits() != 0
            || !handle
                .turn_reservation_snapshot()
                .await
                .unwrap()
                .pending_turn_queue
                .lock()
                .unwrap()
                .is_empty()
        {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    // Delay only the journal writer. No concurrent boundary, edit or removal
    // can take the moving input. A fresh follow-up can still enter behind it.
    let denied=runtime.handle_incoming(connection,json!({"id":51,"method":"session/queue/remove","params":{"sessionId":session,"queueItemId":id}})).await.unwrap();
    assert_eq!(denied["error"]["code"], "QueueItemNotFound");
    let other=runtime.handle_incoming(connection,json!({"id":52,"method":"session/queue/push","params":{"sessionId":session,"input":[{"type":"text","text":"NEXT"}],"idempotencyKey":"next"}})).await.unwrap();
    assert_eq!(other["result"]["outcome"], "queued", "{other}");
    runtime.deliver_inbox_steers(session, turn).await?;
    let waiting = runtime
        .deps
        .db
        .list_pending(&session, crate::db::QueueType::Turn)?;
    assert_eq!(
        waiting.iter().map(|i| json!(i.id)).collect::<Vec<_>>(),
        vec![id.clone(), other["result"]["entry"]["queueItemId"].clone()]
    );
    let stop = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime.handle_incoming(connection,json!({"id":7,"method":"session/interrupt","params":{"scope":{"scope":"session","sessionId":session}}})).await.unwrap()
        }
    });
    let token = runtime
        .active_turns
        .cancel_token(session)
        .await
        .context("turn token")?;
    tokio::time::timeout(Duration::from_secs(/*secs*/ 3), token.cancelled()).await?;
    drop(writer);
    transfer.await??;
    assert_eq!(provider.requests.lock().unwrap().len(), 1);
    let stop = stop.await?;
    assert_eq!(stop["result"]["interrupted"], true, "{stop}");
    runtime
        .active_turns
        .wait_for_turn_release(session, turn)
        .await;
    let listed = runtime
        .handle_incoming(
            connection,
            json!({"id":8,"method":"session/queue/list","params":{"sessionId":session}}),
        )
        .await
        .unwrap();
    assert_eq!(
        listed["result"]["entries"],
        json!([other["result"]["entry"]])
    );
    let edit=runtime.handle_incoming(connection,json!({"id":9,"method":"session/queue/update","params":{"sessionId":session,"queueItemId":id,"input":[{"type":"text","text":"EDITED"}]}})).await.unwrap();
    assert!(edit["error"].is_object(), "{edit}");
    let resume=runtime.handle_incoming(connection,json!({"id":10,"method":"session/recover","params":{"sessionId":session,"idempotencyKey":"resume"}})).await.unwrap();
    assert_eq!(resume["result"]["disposition"], "resumed", "{resume}");
    tokio::time::timeout(Duration::from_secs(15), provider.started.acquire())
        .await??
        .forget();
    let prompt = serde_json::to_string(&provider.requests.lock().unwrap()[1])?;
    assert!(!prompt.contains("NEXT"));
    assert_eq!(prompt.matches("PERSISTED_STEER").count(), 1, "{prompt}");
    let h = devo_core::read_canonical_history_for_session(&path, &session)?;
    assert_eq!(h.items.iter().filter(|i| matches!(&i.item,devo_protocol::native::item::Item::UserMessage{client_user_message_id:Some(key),..} if key=="turn/steer:stable")).map(|i|json!(i.id)).collect::<Vec<_>>(),vec![id.clone()]);
    provider.release.add_permits(10);
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

#[tokio::test]
async fn partial_batch_keeps_committed_prefix_and_editable_suffix() -> Result<()> {
    let home = tempfile::tempdir()?;
    let provider = Arc::new(InboxProvider {
        requests: StdMutex::new(Vec::new()),
        started: Semaphore::new(/*permits*/ 0),
        release: Semaphore::new(/*permits*/ 0),
    });
    let runtime = crate::test_support::TestRuntime::new(provider.clone())
        .with_test_model()
        .runtime(home.path());
    let (tx, mut rx) = crate::test_outbound_channel(512);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    runtime.handle_incoming(connection,json!({"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"fifo","title":"test","version":"1"}}})).await;
    let created = runtime.handle_incoming(connection,json!({"id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"fifo-session"}})).await.context("new session")?;
    let session = SessionId::from(
        created["result"]["session"]["id"]
            .as_str()
            .context("session id")?,
    );
    let started = runtime.handle_incoming(connection,json!({"id":3,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"INITIAL"}],"idempotencyKey":"initial"}})).await.context("start")?;
    assert!(started.get("error").is_none(), "{started}");
    tokio::time::timeout(Duration::from_secs(/*secs*/ 15), provider.started.acquire())
        .await??
        .forget();
    let turn_id = started["result"]["turn"]["id"].clone();

    let turn: TurnId = serde_json::from_value(turn_id.clone())?;
    let mut ids = Vec::new();
    for tag in ["A", "B", "C", "D"] {
        let response=runtime.handle_incoming(connection,json!({"id":tag,"method":"turn/steer","params":{"sessionId":session,"expectedTurnId":turn,"input":[{"type":"text","text":tag}],"idempotencyKey":tag}})).await.context("steer")?;
        ids.push(serde_json::from_value::<devo_protocol::ItemId>(
            response["result"]["entry"]["queueItemId"].clone(),
        )?);
    }
    let handle = runtime.session(session).await.context("handle")?;
    let path = handle.rollout_path().await.flatten().context("journal")?;
    *runtime.rollout_store.fail_delivery_write.lock().unwrap() = Some(ids[2]);
    let err = runtime
        .deliver_inbox_steers(session, turn)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("injected partial"), "{err}");
    let history = devo_core::read_canonical_history_for_session(&path, &session)?;
    assert_eq!(
        history
            .inbox_deliveries
            .iter()
            .skip(1)
            .map(|(_, e)| e.input.item_id)
            .collect::<Vec<_>>(),
        &ids[..2]
    );
    assert_eq!(history.leaf_id, Some(ids[1]));
    assert_eq!(history.tree_edges.get(&ids[1]), Some(&Some(ids[0])));
    assert_eq!(
        devo_core::read_rollout_session_leaf_for_session(&path, &session)?,
        (history.leaf_id, history.leaf_epoch)
    );
    let waiting = runtime
        .deps
        .db
        .list_pending(&session, crate::db::QueueType::Turn)?;
    assert_eq!(waiting.iter().map(|i| i.id).collect::<Vec<_>>(), &ids[2..]);
    assert_eq!(
        handle
            .turn_reservation_snapshot()
            .await
            .context("actor")?
            .pending_turn_queue
            .lock()
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        &ids[2..]
    );
    let edit=runtime.handle_incoming(connection,json!({"id":9,"method":"session/queue/update","params":{"sessionId":session,"queueItemId":ids[2],"delivery":"followUp"}})).await.unwrap();
    assert!(edit.get("error").is_none(), "{edit}");
    let snapshot = runtime
        .active_stream_state(session)
        .await
        .context("stream")?;
    let stream = snapshot.lock().await;
    let inline = stream.turn_inline.as_ref().context("inline")?;
    assert_eq!(inline.transcript_leaf_id, Some(ids[1]));
    assert_eq!(inline.loaded_item_count, history.items.len() as u64);
    assert!(
        !inline
            .persisted_turn_items
            .iter()
            .any(|row| row.item_id == ids[2])
    );
    drop(stream);
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

mod launch;
