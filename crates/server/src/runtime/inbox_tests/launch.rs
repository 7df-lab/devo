use super::*;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn a_stalled_header_does_not_prevent_admission_or_cancellation() -> Result<()> {
    check_stalled_header(StopTiming::BeforeTimeout).await
}

#[tokio::test]
async fn timed_out_stop_during_header_cannot_launch_a_stale_turn() -> Result<()> {
    check_stalled_header(StopTiming::AfterTimeout).await
}

enum StopTiming {
    BeforeTimeout,
    AfterTimeout,
}

async fn check_stalled_header(timing: StopTiming) -> Result<()> {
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

    let handle = runtime.session(session).await.context("actor")?;
    let writer = handle.transcript_writer.lock().await;
    let launch = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime.handle_incoming(connection,json!({"id":3,"method":"turn/start","params":{"sessionId":session,"input":[{"type":"text","text":"first"}],"idempotencyKey":"one"}})).await.unwrap()
        }
    });
    let token = tokio::time::timeout(Duration::from_secs(/*secs*/ 5), async {
        loop {
            if let Some(token) = runtime.active_turns.cancel_token(session).await {
                break token;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    let other=tokio::time::timeout(Duration::from_secs(/*secs*/ 5),runtime.handle_incoming(connection,json!({"id":4,"method":"session/queue/push","params":{"sessionId":session,"input":[{"type":"text","text":"second"}],"idempotencyKey":"two"}}))).await?.unwrap();
    assert_eq!(other["result"]["outcome"], "queued", "{other}");
    let stop = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime.handle_incoming(connection,json!({"id":5,"method":"session/interrupt","params":{"scope":{"scope":"session","sessionId":session}}})).await.unwrap()
        }
    });
    tokio::time::timeout(Duration::from_secs(/*secs*/ 3), token.cancelled()).await?;
    if matches!(timing, StopTiming::AfterTimeout) {
        tokio::time::pause();
        tokio::time::sleep(Duration::from_secs(/*secs*/ 6)).await;
        tokio::time::resume();
    }
    drop(writer);
    let response = launch.await?;
    assert!(response.get("error").is_none(), "{response}");
    let stopped = stop.await?;
    assert_eq!(stopped["result"]["interrupted"], true, "{stopped}");
    if matches!(timing, StopTiming::AfterTimeout) {
        assert!(
            tokio::time::timeout(
                Duration::from_millis(/*millis*/ 250),
                provider.started.acquire()
            )
            .await
            .is_err(),
            "a stale turn reached the provider"
        );
    }
    assert!(provider.requests.lock().unwrap().is_empty());
    assert!(runtime.deps.db.inbox_paused(session)?);
    let waiting = runtime
        .deps
        .db
        .list_pending(&session, crate::db::QueueType::Turn)?;
    assert_eq!(
        waiting.iter().map(|i| json!(i.id)).collect::<Vec<_>>(),
        vec![other["result"]["entry"]["queueItemId"].clone()]
    );
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}

#[tokio::test]
async fn send_during_failed_queued_header_wakes_original_fifo() -> Result<()> {
    check_concurrent_wake(WriteFault::Header).await
}

#[tokio::test]
async fn send_during_failed_queued_delivery_wakes_original_fifo() -> Result<()> {
    check_concurrent_wake(WriteFault::Delivery).await
}

enum WriteFault {
    Header,
    Delivery,
}

async fn check_concurrent_wake(fault: WriteFault) -> Result<()> {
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
    runtime.handle_incoming(connection, json!({
        "id":1,"method":"initialize","params":{
            "protocolVersion":1, "clientCapabilities":{}, "_meta":{"devo":{"protocol":"native"}},
            "clientInfo":{"name":"fifo","title":"test","version":"1"}
        }
    })).await;
    let created = runtime.handle_incoming(connection,json!({
        "id":2,"method":"session/new","params":{"cwd":home.path(),"idempotencyKey":"fifo-session"}
    })).await.context("new session")?;
    let session = SessionId::from(
        created["result"]["session"]["id"]
            .as_str()
            .context("session id")?,
    );
    let handle = runtime.session(session).await.context("actor")?;
    let writer = handle.transcript_writer.lock().await;
    let gate = handle.lock_state_change().await;
    let snapshot = handle.turn_reservation_snapshot().await.context("actor")?;
    let item = devo_protocol::PendingInputItem::new(
        devo_protocol::PendingInputKind::UserText {
            text: "ORIGINAL_HEAD".into(),
        },
        Some(json!({"clientUserMessageId":"first"})),
        chrono::Utc::now(),
    );
    assert!(runtime.persist_inbox_item(
        &snapshot,
        &item,
        crate::db::AdmissionEffect::Preserve,
        crate::runtime::inbox::InboxDestination::Waiting
    )?);
    match fault {
        WriteFault::Header => runtime
            .rollout_store
            .fail_next_header
            .store(/*val*/ true, std::sync::atomic::Ordering::Relaxed),
        WriteFault::Delivery => {
            *runtime.rollout_store.fail_delivery_write.lock().unwrap() = Some(item.id)
        }
    }
    drop(gate);
    let launch = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move { runtime.drain_queue_if_idle(session).await }
    });
    tokio::time::timeout(Duration::from_secs(/*secs*/ 5), async {
        while runtime.active_turns.cancel_token(session).await.is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    let other = runtime.handle_incoming(connection,json!({
        "id":4,"method":"session/queue/push","params":{
            "sessionId":session,"input":[{"type":"text","text":"NEW_TAIL"}],"idempotencyKey":"two"
        }
    })).await.context("second admission")?;
    assert_eq!(other["result"]["outcome"], "queued", "{other}");
    drop(writer);
    launch.await?;
    tokio::time::timeout(Duration::from_secs(/*secs*/ 5), provider.started.acquire())
        .await
        .context("lost wake after admission")??
        .forget();
    let request = serde_json::to_string(&provider.requests.lock().unwrap()[0])?;
    assert!(request.contains("ORIGINAL_HEAD"));
    assert!(!request.contains("NEW_TAIL"));
    let waiting = runtime
        .deps
        .db
        .list_pending(&session, crate::db::QueueType::Turn)?;
    assert_eq!(
        waiting.iter().map(|i| json!(i.id)).collect::<Vec<_>>(),
        vec![other["result"]["entry"]["queueItemId"].clone()]
    );
    runtime.shutdown().await;
    drain.abort();
    Ok(())
}
