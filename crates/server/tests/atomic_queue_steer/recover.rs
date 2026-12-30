use super::*;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn stop_survives_reopen_and_recover_reuses_turn_then_drains() -> Result<()> {
    let f = Fixture::new().await?;
    let waiting = f.queue("remaining task").await;
    let session = f.session;
    let turn = f.turn;
    let stop = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert_eq!(stop["result"], json!({"interrupted":true}));
    f.runtime.shutdown().await;
    drop(f.runtime);
    let provider = Arc::new(GatedProvider::default());
    let server = runtime(
        f.temp.path(),
        Arc::new(Database::open(f.temp.path().join("atomic_queue.db"))?),
        provider.clone(),
    );
    let (connection, mut events) = connect(&server).await;
    subscribe(&server, connection, session).await;
    let opened = rpc(
        &server,
        connection,
        "session/resume",
        json!({"sessionId":session}),
    )
    .await;
    assert_eq!(
        opened["result"]["recovery"]["turnId"],
        json!(turn),
        "{opened}"
    );
    let read = || {
        rpc(
            &server,
            connection,
            "session/queue/list",
            json!({"sessionId":session}),
        )
    };
    assert_eq!(
        read().await["result"]["entries"][0]["queueItemId"],
        waiting["queueItemId"]
    );
    assert!(provider.requests.lock().unwrap().is_empty());
    let params = json!({"sessionId":session,"idempotencyKey":"recover-once"});
    let strict = json!({
        "sessionId":session,"expectedTurnId":turn,"idempotencyKey":"strict",
        "recoveryRevision":opened["result"]["recovery"]["revision"]
    });
    for (method, mut request) in [("session/recover", params.clone()), ("turn/resume", strict)] {
        request["input"] = json!([{"type":"text","text":"unexpected direction"}]);
        let rejected = rpc(&server, connection, method, request).await;
        assert!(
            rejected["error"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("input")),
            "{rejected}"
        );
    }
    assert!(provider.requests.lock().unwrap().is_empty());
    assert_eq!(
        read().await["result"]["entries"][0]["queueItemId"],
        waiting["queueItemId"]
    );
    let response = rpc(&server, connection, "session/recover", params.clone()).await;
    assert_eq!(response["result"]["disposition"], "resumed", "{response}");
    assert_eq!(response["result"]["turn"]["id"], json!(turn));
    let retry = rpc(&server, connection, "session/recover", params).await;
    assert_eq!(retry["result"], response["result"]);
    timeout(Duration::from_secs(10), provider.started.notified()).await?;
    provider.release.notify_one();
    completed(&mut events, 2).await?;
    let requests = provider.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(
        !requests[0]["messages"]
            .to_string()
            .contains("unexpected direction")
    );
    assert!(
        !requests[0]["messages"]
            .to_string()
            .contains("remaining task")
    );
    assert!(
        requests[1]["messages"]
            .to_string()
            .contains("remaining task")
    );
    Ok(())
}

#[tokio::test]
async fn only_fresh_human_admission_displaces_recovery_after_a_failed_write() -> Result<()> {
    let mut f = Fixture::with_provider(Arc::new(GatedProvider {
        behavior: ProviderBehavior::FailThenRecover,
        ..Default::default()
    }))
    .await?;
    let session = f.session;
    let push = |key: &str| {
        rpc(
            &f.runtime,
            f.connection,
            "session/queue/push",
            json!({"sessionId":session,"input":[{"type":"text","text":key}],"idempotencyKey":key}),
        )
    };
    let prior = push("existing").await;
    f.provider.release.notify_one();
    let recovery = timeout(Duration::from_secs(15), async {
        while let Some(event) = f.notifications.recv().await {
            if event["method"] == "turn/recoveryUpdated" && event["params"]["recovery"].is_object()
            {
                return event["params"]["recovery"].clone();
            }
        }
        panic!("missing recovery")
    })
    .await?;
    let read = || {
        rpc(
            &f.runtime,
            f.connection,
            "turn/recovery/read",
            json!({"sessionId":session}),
        )
    };
    let stopped = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert!(stopped.get("error").is_none(), "{stopped}");
    assert_eq!(
        push("existing").await["result"]["outcome"],
        "alreadyAccepted"
    );
    let edit = rpc(&f.runtime,f.connection,"session/queue/update",json!({"sessionId":session,"queueItemId":prior["result"]["entry"]["queueItemId"],"delivery":"followUp"})).await;
    assert!(edit.get("error").is_none(), "{edit}");
    let storage = rusqlite::Connection::open(f.temp.path().join("atomic_queue.db"))?;
    storage.execute_batch("CREATE TRIGGER fail_send BEFORE INSERT ON pending_messages BEGIN SELECT RAISE(ABORT, 'test'); END;")?;
    assert!(push("next").await["error"].is_object());
    assert_eq!(read().await["result"]["recovery"], recovery);
    assert_eq!(f.provider.requests.lock().unwrap().len(), 1);
    storage.execute_batch("DROP TRIGGER fail_send;")?;
    let next = push("next").await;
    assert_eq!(next["result"]["outcome"], "queued");
    timeout(Duration::from_secs(10), f.provider.started.notified()).await?;
    assert!(
        f.provider.requests.lock().unwrap()[1]["messages"]
            .to_string()
            .contains("existing")
    );
    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    assert_eq!(f.provider.requests.lock().unwrap().len(), 3);
    Ok(())
}

#[tokio::test]
async fn no_turn_recover_rejects_input_without_admission_even_after_restart() -> Result<()> {
    let temp = TempDir::new()?;
    let db = Arc::new(Database::open(temp.path().join("recover.db"))?);
    let provider = Arc::new(GatedProvider::default());
    let server = runtime(temp.path(), db.clone(), provider.clone());
    let (connection, mut events) = connect(&server).await;
    let created = rpc(
        &server,
        connection,
        "session/new",
        json!({"cwd":temp.path(),"idempotencyKey":"create"}),
    )
    .await;
    let session: SessionId = serde_json::from_value(created["result"]["session"]["id"].clone())?;
    subscribe(&server, connection, session).await;
    let empty = rpc(
        &server,
        connection,
        "session/recover",
        json!({"sessionId":session,"idempotencyKey":"empty"}),
    )
    .await;
    assert_eq!(empty["result"], json!({"disposition":"nothing"}));
    let earlier = rpc(
        &server,
        connection,
        "session/queue/push",
        json!({
            "sessionId":session,"clientUserMessageId":"recover:fallback-once",
            "idempotencyKey":"unrelated","input":[{"type":"text","text":"older human message"}]
        }),
    )
    .await;
    assert!(earlier.get("error").is_none(), "{earlier}");
    timeout(Duration::from_secs(10), provider.started.notified()).await?;
    provider.release.notify_one();
    completed(&mut events, 1).await?;
    let request = json!({"sessionId":session,"idempotencyKey":"fallback-once","input":[{"type":"text","text":"preserved fallback"}]});
    let sent = rpc(&server, connection, "session/recover", request.clone()).await;
    assert!(
        sent["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("input")),
        "{sent}"
    );
    assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
    server.shutdown().await;
    drop(server);
    let restarted = runtime(temp.path(), db.clone(), provider.clone());
    let (connection, _events) = connect(&restarted).await;
    let opened = rpc(
        &restarted,
        connection,
        "session/resume",
        json!({"sessionId":session}),
    )
    .await;
    assert!(opened.get("error").is_none(), "{opened}");
    let retry = rpc(&restarted, connection, "session/recover", request).await;
    assert_eq!(retry["error"], sent["error"]);
    let valid = rpc(
        &restarted,
        connection,
        "session/recover",
        json!({"sessionId":session,"idempotencyKey":"fallback-once"}),
    )
    .await;
    assert_eq!(valid["result"], json!({"disposition":"nothing"}));
    assert_eq!(provider.requests.lock().unwrap().len(), 1);
    assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
    Ok(())
}

#[tokio::test]
async fn recovery_racing_a_send_has_one_execution_owner() -> Result<()> {
    let mut f = Fixture::new().await?;
    let session = f.session;
    let prior = f.queue("first waiting").await;
    let stopped = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert_eq!(stopped["result"]["interrupted"], true);
    completed(&mut f.notifications, 1).await?;
    let (other, _events) = connect(&f.runtime).await;
    let recover = rpc(
        &f.runtime,
        other,
        "session/recover",
        json!({"sessionId":session,"idempotencyKey":"race-recovery"}),
    );
    let send = || {
        rpc(
            &f.runtime,
            f.connection,
            "session/queue/push",
            json!({"sessionId":session,"idempotencyKey":"race-send","input":[{"type":"text","text":"last waiting"}]}),
        )
    };
    let (resumed, mut submitted) = tokio::join!(recover, send());
    // During an exclusive reservation the caller may need to retry with
    // the same identity once the new turn has a published snapshot.
    if submitted["error"]["code"] == "SessionNotFound" {
        submitted = send().await;
    }
    assert!(submitted.get("error").is_none(), "{submitted}");
    let recovered = resumed["result"]["disposition"] == "resumed";
    completed(&mut f.notifications, 2 + usize::from(recovered)).await?;
    let inputs = ["initial", "first waiting", "last waiting"];
    let requests = f.provider.requests.lock().unwrap();
    let actual = requests
        .iter()
        .map(|r| latest_provider_fixture_input(r, &inputs))
        .collect::<Vec<_>>();
    let expected = if recovered {
        vec![
            Some(inputs[0]),
            Some(inputs[0]),
            Some(inputs[1]),
            Some(inputs[2]),
        ]
    } else {
        inputs.into_iter().map(Some).collect()
    };
    assert_eq!(actual, expected, "{resumed}");
    let first = serde_json::from_value(prior["queueItemId"].clone())?;
    assert_ne!(f.db.delivery_turn(&session, &first)?, Some(f.turn));
    Ok(())
}

#[tokio::test]
async fn failed_recovered_attempt_advances_waiting_work_without_replaying_the_attempt() -> Result<()>
{
    let mut f = Fixture::with_provider(Arc::new(GatedProvider {
        behavior: ProviderBehavior::FailRecovery,
        ..Default::default()
    }))
    .await?;
    let session = f.session;
    f.queue("next eligible").await;
    let stopped = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert_eq!(stopped["result"]["interrupted"], true);
    completed(&mut f.notifications, 1).await?;
    let response = rpc(
        &f.runtime,
        f.connection,
        "session/recover",
        json!({"sessionId":session,"idempotencyKey":"failed-attempt"}),
    )
    .await;
    assert_eq!(
        response["result"]["turn"]["id"],
        json!(f.turn),
        "{response}"
    );
    completed(&mut f.notifications, 2).await?;
    let requests = f.provider.requests.lock().unwrap();
    let markers = ["initial", "next eligible"];
    assert_eq!(
        requests
            .iter()
            .map(|r| latest_provider_fixture_input(r, &markers))
            .collect::<Vec<_>>(),
        vec![Some("initial"), Some("initial"), Some("next eligible")]
    );
    Ok(())
}

#[tokio::test]
async fn retry_after_recovery_receipt_write_failure_reuses_original_input_once() -> Result<()> {
    let mut f = Fixture::new().await?;
    let session = f.session;
    let stopped = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert_eq!(stopped["result"]["interrupted"], true);
    completed(&mut f.notifications, 1).await?;
    let storage = rusqlite::Connection::open(f.temp.path().join("atomic_queue.db"))?;
    storage.execute_batch("CREATE TRIGGER fail_receipt BEFORE INSERT ON inbox_recoveries BEGIN SELECT RAISE(ABORT, 'test'); END;")?;
    let recover = || {
        rpc(
            &f.runtime,
            f.connection,
            "session/recover",
            json!({"sessionId":session,"idempotencyKey":"receipt"}),
        )
    };
    let failure = recover().await;
    assert!(
        failure["error"]["message"]
            .as_str()
            .is_some_and(|msg| msg.contains("test")),
        "{failure}"
    );
    assert_eq!(f.provider.requests.lock().unwrap().len(), 1);
    storage.execute_batch("DROP TRIGGER fail_receipt;")?;
    let retry = recover().await;
    assert_eq!(retry["result"]["turn"]["id"], json!(f.turn), "{retry}");
    completed(&mut f.notifications, 1).await?;
    let requests = f.provider.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1]["messages"], requests[0]["messages"]);
    Ok(())
}

#[tokio::test]
async fn rejected_direct_admission_preserves_pause_recovery_and_retry_identity() -> Result<()> {
    let mut f = Fixture::new().await?;
    let session = f.session;
    let stopped = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert_eq!(stopped["result"]["interrupted"], true);
    completed(&mut f.notifications, 1).await?;
    let read = || {
        rpc(
            &f.runtime,
            f.connection,
            "turn/recovery/read",
            json!({"sessionId":session}),
        )
    };
    let original = read().await;
    assert_eq!(original["result"]["recovery"]["turnId"], json!(f.turn));
    let storage = rusqlite::Connection::open(f.temp.path().join("atomic_queue.db"))?;
    storage.execute_batch("CREATE TRIGGER fail_admission BEFORE INSERT ON inbox_receipts BEGIN SELECT RAISE(ABORT, 'test'); END;")?;
    let send = || {
        rpc(
            &f.runtime,
            f.connection,
            "turn/start",
            json!({"sessionId":session,"input":[{"type":"text","text":"fresh direct"}],"idempotencyKey":"direct1"}),
        )
    };
    let failed = send().await;
    assert!(failed["error"].is_object(), "{failed}");
    assert_eq!(read().await["result"], original["result"]);
    assert!(f.db.list_pending(&session, QueueType::Turn)?.is_empty());
    let paused: i64 = storage.query_row(
        "SELECT count(*) FROM inbox_pause WHERE session_id=?1",
        [session.as_str()],
        |row| row.get(0),
    )?;
    assert_eq!(paused, 1);
    storage.execute_batch("DROP TRIGGER fail_admission;")?;
    let accepted = send().await;
    assert!(accepted.get("error").is_none(), "{accepted}");
    completed(&mut f.notifications, 1).await?;
    assert_eq!(f.provider.requests.lock().unwrap().len(), 2);
    Ok(())
}

#[tokio::test]
async fn a_failed_direct_header_keeps_the_previous_stop_and_recovery_after_reopen() -> Result<()> {
    let mut f = Fixture::new().await?;
    let session = f.session;
    let stopped = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert_eq!(stopped["result"]["interrupted"], true);
    completed(&mut f.notifications, 1).await?;
    let read = || {
        rpc(
            &f.runtime,
            f.connection,
            "turn/recovery/read",
            json!({"sessionId":session}),
        )
    };
    let original = read().await;
    assert_eq!(original["result"]["recovery"]["turnId"], json!(f.turn));
    let storage = rusqlite::Connection::open(f.temp.path().join("atomic_queue.db"))?;
    let path: String = storage.query_row(
        "SELECT rollout_path FROM sessions WHERE id=?1",
        [session.as_str()],
        |row| row.get(0),
    )?;
    assert!(Path::new(&path).starts_with(f.temp.path()));
    let permissions = std::fs::metadata(&path)?.permissions();
    let mut readonly = permissions.clone();
    readonly.set_readonly(true);
    std::fs::set_permissions(&path, readonly)?;
    // A privileged account can bypass read-only permissions.
    if std::fs::OpenOptions::new().append(true).open(&path).is_ok() {
        std::fs::set_permissions(&path, permissions)?;
        return Ok(());
    }
    let failed = rpc(&f.runtime,f.connection,"turn/start",json!({"sessionId":session,"input":[{"type":"text","text":"failed start"}],"idempotencyKey":"failed-header"})).await;
    std::fs::set_permissions(&path, permissions)?;
    assert!(
        failed["error"]["message"]
            .as_str()
            .is_some_and(|e| e.contains("failed to persist turn start")),
        "{failed}"
    );
    assert_eq!(read().await["result"], original["result"]);
    f.runtime.shutdown().await;
    drop(f.runtime);
    let restarted = runtime(f.temp.path(), f.db.clone(), f.provider.clone());
    let (connection, _events) = connect(&restarted).await;
    let opened = rpc(
        &restarted,
        connection,
        "session/resume",
        json!({"sessionId":session}),
    )
    .await;
    assert_eq!(opened["result"]["recovery"], original["result"]["recovery"]);
    let paused: i64 = storage.query_row(
        "SELECT count(*) FROM inbox_pause WHERE session_id=?1",
        [session.as_str()],
        |row| row.get(0),
    )?;
    assert_eq!(paused, 1);
    assert!(f.db.list_pending(&session, QueueType::Turn)?.is_empty());
    assert_eq!(f.provider.requests.lock().unwrap().len(), 1);
    Ok(())
}
