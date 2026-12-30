use super::*;
use devo_protocol::ItemId;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn concurrent_retries_resolve_to_one_waiter_and_removal_keeps_its_receipt() -> Result<()> {
    let f = Fixture::new().await?;
    let send = || {
        rpc(
            &f.runtime,
            f.connection,
            "session/queue/push",
            json!({"sessionId":f.session,
        "input":[{"type":"text","text":"one event"}],"idempotencyKey":"same"}),
        )
    };
    let (a, b) = tokio::join!(send(), send());
    let (initial, retry) = if a["result"]["outcome"] == "queued" {
        (a, b)
    } else {
        (b, a)
    };
    let id = initial["result"]["entry"]["queueItemId"].clone();
    assert!(id.is_string(), "{initial}");
    assert_eq!(
        retry["result"],
        json!({"outcome":"alreadyAccepted","queueItemId":id,"turnId":null}),
        "{retry}"
    );
    let remove = rpc(
        &f.runtime,
        f.connection,
        "session/queue/remove",
        json!({"sessionId":f.session,"queueItemId":id}),
    )
    .await;
    assert!(remove.get("error").is_none(), "{remove}");
    assert_eq!(send().await["result"], retry["result"]);
    assert!(f.db.list_pending(&f.session, QueueType::Turn)?.is_empty());
    f.provider.release.notify_one();
    Ok(())
}

#[tokio::test]
async fn journal_commit_survives_sqlite_cleanup_fault_and_restart_without_redelivery() -> Result<()>
{
    let mut f = Fixture::new().await?;
    let session = f.session;
    let send = json!({"sessionId":session,"input":[{"type":"text","text":"preserved"}],"idempotencyKey":"cleanup"});
    let response = rpc(&f.runtime, f.connection, "session/queue/push", send.clone()).await;
    let id: ItemId = serde_json::from_value(response["result"]["entry"]["queueItemId"].clone())?;
    let storage = rusqlite::Connection::open(f.temp.path().join("atomic_queue.db"))?;
    storage.execute_batch("CREATE TRIGGER fail_cleanup BEFORE DELETE ON pending_messages BEGIN SELECT RAISE(ABORT, 'cleanup fault'); END;")?;
    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    let path =
        f.db.get_session_index(&session)?
            .and_then(|r| r.rollout_path)
            .context("rollout")?;
    let history = devo_core::read_canonical_history_for_session(&path, &session)?;
    let committed = history
        .items
        .iter()
        .filter(|i| i.id == id)
        .collect::<Vec<_>>();
    assert_eq!(committed.len(), 1);
    let turn = committed[0].turn_id;
    assert_eq!(history.tree_edges.get(&id), Some(&committed[0].parent_id));
    assert_eq!(f.db.delivery_turn(&session, &id)?, None);
    assert_eq!(
        f.db.list_pending(&session, QueueType::Turn)?
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        vec![id]
    );
    let edit = rpc(
        &f.runtime,
        f.connection,
        "session/queue/update",
        json!({"sessionId":session,"queueItemId":id,"input":[{"type":"text","text":"changed"}]}),
    )
    .await;
    assert_eq!(edit["error"]["code"], "QueueItemNotFound");
    storage.execute_batch("DROP TRIGGER fail_cleanup;")?;
    f.runtime.shutdown().await;
    drop(f.runtime);
    let resumed = runtime(f.temp.path(), Arc::clone(&f.db), Arc::clone(&f.provider));
    let (connection, _rx) = connect(&resumed).await;
    let opened = rpc(
        &resumed,
        connection,
        "session/resume",
        json!({"sessionId":session}),
    )
    .await;
    assert!(opened.get("error").is_none(), "{opened}");
    assert!(f.db.list_pending(&session, QueueType::Turn)?.is_empty());
    assert_eq!(f.db.delivery_turn(&session, &id)?, Some(turn));
    let retry = rpc(&resumed, connection, "session/queue/push", send).await;
    assert_eq!(
        retry["result"],
        json!({"outcome":"alreadyAccepted","queueItemId":id,"turnId":turn})
    );
    assert_eq!(f.provider.requests.lock().unwrap().len(), 2);
    let after = devo_core::read_canonical_history_for_session(&path, &session)?;
    assert_eq!(after.inbox_deliveries, history.inbox_deliveries);
    resumed.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn retry_after_restart() -> Result<()> {
    let mut f = Fixture::new().await?;
    let session = f.session;
    f.provider.release.notify_one();
    completed(&mut f.notifications, 1).await?;
    f.runtime.shutdown().await;
    drop(f.runtime);
    let resumed = runtime(f.temp.path(), Arc::clone(&f.db), Arc::clone(&f.provider));
    let (connection, _rx) = connect(&resumed).await;
    let opened = rpc(
        &resumed,
        connection,
        "session/resume",
        json!({"sessionId":session}),
    )
    .await;
    assert!(opened.get("error").is_none(), "{opened}");
    let retry=rpc(&resumed,connection,"turn/start",json!({"sessionId":session,"input":[{"type":"text","text":"initial"}],"idempotencyKey":"start"})).await;
    assert_eq!(f.provider.requests.lock().unwrap().len(), 1);
    assert_eq!(retry["result"]["turn"]["id"], json!(f.turn));
    resumed.shutdown().await;
    Ok(())
}
#[tokio::test]
async fn inherited_item_never_owns_fork_waiter() -> Result<()> {
    let mut f = Fixture::with_provider(Arc::new(GatedProvider {
        behavior: ProviderBehavior::GateFirstTwo,
        ..Default::default()
    }))
    .await?;
    f.provider.release.notify_one();
    completed(&mut f.notifications, 1).await?;
    let fork = rpc(
        &f.runtime,
        f.connection,
        "session/fork",
        json!({"sessionId":f.session}),
    )
    .await;
    let session: SessionId = serde_json::from_value(fork["result"]["session"]["id"].clone())?;
    subscribe(&f.runtime, f.connection, session).await;
    let head=rpc(&f.runtime,f.connection,"turn/start",json!({"sessionId": session, "idempotencyKey":"head","input":[{"type":"text","text":"fork head"}]})).await;
    assert!(head.get("error").is_none(), "{head}");
    timeout(Duration::from_secs(10), f.provider.started.notified()).await?;
    let send = json!({"sessionId":session,"clientUserMessageId":"turn:start","input":[{"type":"text","text":"different new fork work"}],"idempotencyKey":"forked-key"});
    let waiting = rpc(&f.runtime, f.connection, "session/queue/push", send.clone()).await;
    let waiter = waiting["result"]["entry"]["queueItemId"].clone();
    assert!(waiter.is_string(), "{waiting}");
    let stop = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope":{"scope":"session","sessionId":session}}),
    )
    .await;
    assert!(stop.get("error").is_none(), "{stop}");
    let before = rpc(
        &f.runtime,
        f.connection,
        "session/queue/list",
        json!({"sessionId":session}),
    )
    .await;
    assert_eq!(before["result"]["entries"][0]["queueItemId"], waiter);
    f.runtime.shutdown().await;
    drop(f.runtime);
    let resumed = runtime(f.temp.path(), Arc::clone(&f.db), Arc::clone(&f.provider));
    let (connection, _rx) = connect(&resumed).await;
    let opened = rpc(
        &resumed,
        connection,
        "session/resume",
        json!({"sessionId":session}),
    )
    .await;
    assert!(opened.get("error").is_none(), "{opened}");
    let after = rpc(
        &resumed,
        connection,
        "session/queue/list",
        json!({"sessionId":session}),
    )
    .await;
    let retry = rpc(&resumed, connection, "session/queue/push", send).await;
    assert_eq!(
        retry["result"],
        json!({"outcome":"alreadyAccepted","queueItemId":waiter,"turnId":null})
    );
    resumed.shutdown().await;
    assert_eq!(after["result"]["entries"][0]["queueItemId"], waiter);
    Ok(())
}

fn vision_runtime(
    root: &Path,
    db: Arc<Database>,
    provider: Arc<GatedProvider>,
) -> Arc<ServerRuntime> {
    let catalog = json!({"provider":{"probe":{"name":"probe","credential":"mock","wire_api":"openai_chat_completions","enabled":true,"models":{"test-model":{"name":"Test","input_modalities":["text","image"]}}}}});
    std::fs::write(root.join("providers.json"), catalog.to_string()).unwrap();
    TestRuntime::new(provider)
        .default_model("probe/test-model")
        .catalog(Arc::new(devo_core::PresetModelCatalog::new(vec![
            devo_protocol::Model {
                slug: "test-model".into(),
                display_name: "test-model".into(),
                input_modalities: vec![
                    devo_protocol::InputModality::Text,
                    devo_protocol::InputModality::Image,
                ],
                ..Default::default()
            },
        ])))
        .disabled_skills()
        .database(db)
        .runtime(root)
}

#[tokio::test]
async fn resolved_images_and_equal_text_survive_each_steering_commit_cut() -> Result<()> {
    for cuts in [1, 2] {
        let mut f = Fixture::using(Arc::new(GatedProvider::default()), vision_runtime).await?;
        let session = f.session;
        let path =
            f.db.get_session_index(&session)?
                .and_then(|r| r.rollout_path)
                .context("path")?;
        let base = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
        for key in ["one", "two"] {
            let steer=rpc(&f.runtime,f.connection,"turn/steer",json!({"sessionId":session,"expectedTurnId":f.turn,"idempotencyKey":key,"input":[{"type":"text","text":"identical_probe"},{"type":"image","uri":format!("data:image/png;base64,{base}")}]})).await;
            assert!(steer.get("error").is_none(), "{steer}");
        }
        let original = f.db.list_pending(&session, QueueType::Turn)?;
        assert_eq!(original.len(), 2);
        f.provider.release.notify_one();
        completed(&mut f.notifications, 1).await?;
        f.runtime.shutdown().await;
        drop(f.runtime);
        // Emulate a crash between a compound commit and its SQLite cleanup.
        let mut lines = vec![];
        let mut shifted = 0;
        for line in std::fs::read_to_string(&path)?.lines() {
            lines.push(line.to_string());
            if let devo_core::RolloutLine::Item {
                delivery: Some(_), ..
            } = serde_json::from_str(line)?
            {
                shifted += 1;
                if shifted == 1 + cuts {
                    break;
                }
            }
        }
        assert_eq!(shifted, cuts + 1);
        std::fs::write(&path, lines.join("\n") + "\n")?;
        let storage = rusqlite::Connection::open(f.temp.path().join("atomic_queue.db"))?;
        for item in &original {
            storage.execute(
                "DELETE FROM inbox_receipts WHERE session_id=?1 AND event_key=?2",
                rusqlite::params![session.as_str(), item.admission_key()],
            )?;
            assert!(f.db.admit_inbox(&session, item)?);
        }
        let resumed = vision_runtime(f.temp.path(), Arc::clone(&f.db), Arc::clone(&f.provider));
        let (connection, mut rx) = connect(&resumed).await;
        subscribe(&resumed, connection, session).await;
        let opened = rpc(
            &resumed,
            connection,
            "session/resume",
            json!({"sessionId":session}),
        )
        .await;
        assert!(opened.get("error").is_none(), "{opened}");
        let list = rpc(
            &resumed,
            connection,
            "session/queue/list",
            json!({"sessionId":session}),
        )
        .await;
        assert_eq!(
            list["result"]["entries"].as_array().unwrap().len(),
            2 - cuts
        );
        let recovered = rpc(
            &resumed,
            connection,
            "session/recover",
            json!({"sessionId":session,"idempotencyKey":"resume"}),
        )
        .await;
        assert_eq!(recovered["result"]["disposition"], "resumed", "{recovered}");
        completed(&mut rx, 3 - cuts).await?;
        let reqs = f.provider.requests.lock().unwrap().clone();
        let m = reqs[2]["messages"].to_string();
        assert_eq!(
            (
                m.matches(base).count(),
                m.matches("identical_probe").count()
            ),
            (cuts, cuts)
        );
        let last = reqs.last().unwrap()["messages"].to_string();
        assert_eq!(
            (
                last.matches(base).count(),
                last.matches("identical_probe").count()
            ),
            (2, 2)
        );
        resumed.shutdown().await;
    }
    Ok(())
}
