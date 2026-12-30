//! Native RPC coverage for identity-based transfers, races, and interrupted claims.
use anyhow::{Context, Result};
use async_trait::async_trait;
use devo_protocol::native::ids::{SessionId, TurnId};
use devo_protocol::{
    ModelRequest, ModelResponse, PendingInputItem, PendingInputKind, ResponseContent,
    ResponseMetadata, StopReason, StreamEvent, Usage,
};
use devo_provider::ModelProviderSDK;
use devo_server::{
    ClientTransportKind, ServerRuntime,
    db::{Database, QueueType},
    test_support::TestRuntime,
};
use futures::{Stream, StreamExt};
use pretty_assertions::assert_eq;
use serde_json::{Value, json};
use std::{
    path::Path,
    pin::Pin,
    sync::{Arc, Mutex},
};
use tempfile::TempDir;
use tokio::{
    sync::{Notify, mpsc},
    time::{Duration, timeout},
};

#[derive(Default)]
enum ProviderBehavior {
    #[default]
    Succeed,
    FailThenRecover,
    FailRecovery,
    GateFirstTwo,
}

#[derive(Default)]
struct GatedProvider {
    behavior: ProviderBehavior,
    requests: Mutex<Vec<Value>>,
    started: Notify,
    release: Arc<Notify>,
}
fn response() -> ModelResponse {
    ModelResponse {
        id: "response".into(),
        content: vec![ResponseContent::Text("Done".into())],
        stop_reason: Some(StopReason::EndTurn),
        usage: Usage::default(),
        metadata: ResponseMetadata::default(),
    }
}
#[async_trait]
impl ModelProviderSDK for GatedProvider {
    async fn completion(&self, _request: ModelRequest) -> Result<ModelResponse> {
        Ok(response())
    }
    async fn completion_stream(
        &self,
        request: ModelRequest,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<StreamEvent>> + Send>>> {
        let request_number = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(serde_json::to_value(request)?);
            requests.len()
        };
        let fail_then_recover = matches!(self.behavior, ProviderBehavior::FailThenRecover);
        let fail_recovery = matches!(self.behavior, ProviderBehavior::FailRecovery);
        let gate_second =
            fail_then_recover || matches!(self.behavior, ProviderBehavior::GateFirstTwo);
        let release = Arc::clone(&self.release);
        self.started.notify_one();
        Ok(futures::stream::once(async move {
            if request_number == 1 || (gate_second && request_number == 2) {
                release.notified().await;
            }
            if (fail_then_recover && request_number == 1) || (fail_recovery && request_number == 2)
            {
                return Err(devo_provider::error::ProviderError::InvalidRequestError {
                    message: "synthetic failure before explicit recovery".into(),
                    details: None,
                }
                .into());
            }
            Ok(StreamEvent::MessageDone {
                response: response(),
            })
        })
        .boxed())
    }
    fn name(&self) -> &str {
        "gated-queue-provider"
    }
}
fn runtime(root: &Path, db: Arc<Database>, provider: Arc<GatedProvider>) -> Arc<ServerRuntime> {
    TestRuntime::new(provider)
        .disabled_skills()
        .database(db)
        .runtime(root)
}
async fn rpc(runtime: &Arc<ServerRuntime>, connection: u64, method: &str, params: Value) -> Value {
    runtime
        .handle_incoming(
            connection,
            json!({"id":uuid::Uuid::new_v4().to_string(),"method":method,"params":params}),
        )
        .await
        .expect("RPC response")
}
async fn connect(runtime: &Arc<ServerRuntime>) -> (u64, mpsc::Receiver<Value>) {
    let (tx, rx) = devo_server::test_outbound_channel(4096);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, tx)
        .await;
    let reply = rpc(runtime, connection, "initialize", json!({"protocolVersion":1,"clientCapabilities":{},
        "_meta":{"devo":{"protocol":"native"}},"clientInfo":{"name":"queue-test","title":"Queue test","version":"1"}})).await;
    assert!(reply.get("error").is_none(), "{reply}");
    (connection, rx)
}
async fn subscribe(runtime: &Arc<ServerRuntime>, connection: u64, session: SessionId) {
    let reply = rpc(
        runtime,
        connection,
        "subscription/create",
        json!({"selectors":[{"kind":"session","sessionId":session}],"includeSnapshot":false}),
    )
    .await;
    assert!(reply.get("error").is_none(), "{reply}");
}
async fn completed(rx: &mut mpsc::Receiver<Value>, count: usize) -> Result<()> {
    timeout(Duration::from_secs(20), async {
        let mut seen = 0;
        while let Some(value) = rx.recv().await {
            if value["method"] == "turn/completed" {
                seen += 1;
                if seen == count {
                    return Ok(());
                }
            }
        }
        anyhow::bail!("closed before terminal notifications")
    })
    .await
    .context("terminal notification timeout")?
}
struct Fixture {
    temp: TempDir,
    db: Arc<Database>,
    provider: Arc<GatedProvider>,
    runtime: Arc<ServerRuntime>,
    connection: u64,
    notifications: mpsc::Receiver<Value>,
    session: SessionId,
    turn: TurnId,
}
impl Fixture {
    async fn new() -> Result<Self> {
        Self::with_provider(Arc::new(GatedProvider::default())).await
    }

    async fn with_provider(provider: Arc<GatedProvider>) -> Result<Self> {
        Self::using(provider, runtime).await
    }

    async fn using(
        provider: Arc<GatedProvider>,
        build: fn(&Path, Arc<Database>, Arc<GatedProvider>) -> Arc<ServerRuntime>,
    ) -> Result<Self> {
        let temp = TempDir::new()?;
        let db = Arc::new(Database::open(temp.path().join("atomic_queue.db"))?);
        let runtime = build(temp.path(), Arc::clone(&db), Arc::clone(&provider));
        let (connection, notifications) = connect(&runtime).await;
        let created = rpc(
            &runtime,
            connection,
            "session/new",
            json!({"cwd":temp.path(),"idempotencyKey":"new"}),
        )
        .await;
        let session = SessionId::from(
            created["result"]["session"]["id"]
                .as_str()
                .expect("session id"),
        );
        subscribe(&runtime, connection, session).await;
        let started = rpc(
            &runtime,
            connection,
            "turn/start",
            json!({
                "sessionId": session,
                "input": [{"type": "text", "text": "initial"}],
                "idempotencyKey": "start"
            }),
        )
        .await;
        let turn = TurnId::from(started["result"]["turn"]["id"].as_str().expect("turn id"));
        timeout(Duration::from_secs(10), provider.started.notified()).await?;
        Ok(Self {
            temp,
            db,
            provider,
            runtime,
            connection,
            notifications,
            session,
            turn,
        })
    }
    async fn queue(&self, text: &str) -> Value {
        let reply = rpc(
            &self.runtime,
            self.connection,
            "session/queue/push",
            json!({
                "sessionId": self.session,
                "input": [
                    {"type": "text", "text": text},
                    {"type": "text", "text": "second preserved part"}
                ],
                "idempotencyKey": uuid::Uuid::new_v4().to_string()
            }),
        )
        .await;
        assert_eq!(reply["result"]["outcome"], "queued");
        let list = rpc(
            &self.runtime,
            self.connection,
            "session/queue/list",
            json!({"sessionId": self.session}),
        )
        .await;
        list["result"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["queueItemId"] == reply["result"]["entry"]["queueItemId"])
            .unwrap()
            .clone()
    }
    fn params(&self, entry: &Value) -> Value {
        json!({"sessionId":self.session,"queueItemId":entry["queueItemId"],"expectedTurnId":self.turn})
    }
    async fn steer(&self, entry: &Value) -> Value {
        rpc(
            &self.runtime,
            self.connection,
            "session/queue/steer",
            self.params(entry),
        )
        .await
    }
}

#[tokio::test]
async fn concurrent_promotion_requests_preserve_original_followup() -> Result<()> {
    let mut f = Fixture::new().await?;
    let entry = f.queue("original").await;
    let (a, b) = tokio::join!(f.steer(&entry), f.steer(&entry));
    assert_eq!(
        (a["error"]["code"].clone(), b["error"]["code"].clone()),
        (json!("InvalidParams"), json!("InvalidParams"))
    );
    let pending = f.db.list_pending(&f.session, QueueType::Turn)?;
    assert_eq!(pending.len(), 1);
    let PendingInputKind::UserInput { input, .. } = &pending[0].kind else {
        panic!("full input required")
    };
    assert_eq!(serde_json::to_value(input)?, entry["input"]);
    assert_eq!(
        pending[0].delivery(),
        devo_protocol::native::host_message::HostMessageDelivery::FollowUp
    );
    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    assert_eq!(f.provider.requests.lock().unwrap().len(), 2);
    Ok(())
}
#[tokio::test]
async fn stale_turn_preserves_input_and_other_sessions_cannot_claim_it() -> Result<()> {
    let mut f = Fixture::new().await?;
    let entry = f.queue("preserved").await;
    let mut params = f.params(&entry);
    params["expectedTurnId"] = json!("stale");
    let reply = rpc(&f.runtime, f.connection, "session/queue/steer", params).await;
    assert_eq!(reply["error"]["code"], "InvalidParams");
    let created = rpc(
        &f.runtime,
        f.connection,
        "session/new",
        json!({"cwd":f.temp.path(),"idempotencyKey":"other"}),
    )
    .await;
    let mut params = f.params(&entry);
    params["sessionId"] = created["result"]["session"]["id"].clone();
    assert!(
        rpc(&f.runtime, f.connection, "session/queue/steer", params)
            .await
            .get("error")
            .is_some()
    );
    assert_eq!(f.db.list_pending(&f.session, QueueType::Turn)?.len(), 1);
    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    Ok(())
}
#[tokio::test]
async fn concurrent_update_and_rejected_promotion_preserve_complete_payload() -> Result<()> {
    let mut f = Fixture::new().await?;
    let entry = f.queue("old").await;
    let replacement =
        json!([{"type":"text","text":"new"},{"type":"text","text":"new second part"}]);
    let (changed, steered) = tokio::join!(
        rpc(
            &f.runtime,
            f.connection,
            "session/queue/update",
            json!({"sessionId":f.session,"queueItemId":entry["queueItemId"],"input":replacement})
        ),
        f.steer(&entry)
    );
    assert_eq!(steered["error"]["code"], "InvalidParams");
    let pending = f.db.list_pending(&f.session, QueueType::Turn)?;
    let PendingInputKind::UserInput { input, .. } = &pending[0].kind else {
        panic!("full input required")
    };
    assert_eq!(
        serde_json::to_value(input)?,
        if changed.get("error").is_none() {
            replacement
        } else {
            entry["input"].clone()
        }
    );
    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    Ok(())
}
#[tokio::test]
async fn concurrent_remove_and_transfer_have_one_owner() -> Result<()> {
    let mut f = Fixture::new().await?;
    let entry = f.queue("race").await;
    let (removed, steered) = tokio::join!(
        rpc(
            &f.runtime,
            f.connection,
            "session/queue/remove",
            json!({"sessionId":f.session,"queueItemId":entry["queueItemId"]})
        ),
        f.steer(&entry)
    );
    assert_eq!(
        (removed.get("error").is_none() as u8) + (steered.get("error").is_none() as u8),
        1
    );
    let accepted = steered.get("error").is_none();
    assert_eq!(
        f.db.list_pending(&f.session, QueueType::Turn)?.len(),
        usize::from(accepted)
    );
    f.provider.release.notify_one();
    completed(&mut f.notifications, 1).await?;
    Ok(())
}
#[tokio::test]
async fn identical_text_with_distinct_ids_is_not_deduplicated() -> Result<()> {
    let mut f = Fixture::new().await?;
    let a = f.queue("same").await;
    let b = f.queue("same").await;
    assert_ne!(a["queueItemId"], b["queueItemId"]);
    assert_eq!(f.steer(&a).await["error"]["code"], "InvalidParams");
    assert_eq!(f.steer(&b).await["error"]["code"], "InvalidParams");
    assert_eq!(f.db.list_pending(&f.session, QueueType::Turn)?.len(), 2);
    f.provider.release.notify_one();
    completed(&mut f.notifications, 3).await?;
    Ok(())
}
#[tokio::test]
async fn terminal_race_never_duplicates_the_original() -> Result<()> {
    for _ in 0..8 {
        let f = Fixture::new().await?;
        let entry = f.queue("terminal race").await;
        let (reply, ()) = tokio::join!(f.steer(&entry), async {
            f.provider.release.notify_one();
        });
        assert_eq!(reply["error"]["code"], "InvalidParams");
        timeout(Duration::from_secs(20), async {
            loop {
                let read = rpc(
                    &f.runtime,
                    f.connection,
                    "session/read",
                    json!({"sessionId":f.session}),
                )
                .await;
                let queue = rpc(
                    &f.runtime,
                    f.connection,
                    "session/queue/list",
                    json!({"sessionId":f.session}),
                )
                .await;
                if f.provider.requests.lock().unwrap().len() >= 2
                    && read["result"]["session"]["status"] == "idle"
                    && queue["result"]["entries"] == json!([])
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await?;
        assert_eq!(f.provider.requests.lock().unwrap().len(), 2);
        assert!(f.db.list_pending(&f.session, QueueType::Turn)?.is_empty());
        assert!(f.db.list_pending(&f.session, QueueType::Steer)?.is_empty());
    }
    Ok(())
}

// Deliberately seed the old schema. Production code cannot create claims.
fn legacy_steer(
    home: &Path,
    session: SessionId,
    item: &PendingInputItem,
    turn: TurnId,
) -> Result<()> {
    let mut connection = rusqlite::Connection::open(home.join("atomic_queue.db"))?;
    let tx = connection.transaction()?;
    assert_eq!(tx.execute("UPDATE pending_messages SET queue_type='steer' WHERE session_id=?1 AND pending_input_id=?2", rusqlite::params![session.as_str(),item.id.as_str()])?,1);
    tx.execute(
        "INSERT INTO queue_steer_receipts(session_id,pending_input_id,turn_id) VALUES (?1,?2,?3)",
        rusqlite::params![session.as_str(), item.id.as_str(), turn.as_str()],
    )?;
    tx.commit()?;
    Ok(())
}

enum RecoveryQueue {
    ArchiveOnly,
    WithFollowup,
    WithHostInput,
}

async fn recovered_fixture(
    mode: RecoveryQueue,
) -> Result<(
    TempDir,
    Arc<Database>,
    Arc<GatedProvider>,
    Arc<ServerRuntime>,
    u64,
    mpsc::Receiver<Value>,
    SessionId,
    PendingInputItem,
)> {
    let temp = TempDir::new()?;
    let db = Arc::new(Database::open(temp.path().join("atomic_queue.db"))?);
    let provider = Arc::new(GatedProvider::default());
    let first = runtime(temp.path(), Arc::clone(&db), Arc::clone(&provider));
    let (connection, _rx) = connect(&first).await;
    let created = rpc(
        &first,
        connection,
        "session/new",
        json!({"cwd":temp.path(),"idempotencyKey":"new"}),
    )
    .await;
    let session = SessionId::from(created["result"]["session"]["id"].as_str().unwrap());
    let item = PendingInputItem::new(
        PendingInputKind::UserText {
            text: "uncertain prior effects".into(),
        },
        Some(json!({"testPayload": {"parts": ["keep", "both"]}})),
        chrono::Utc::now(),
    );
    db.push_pending(&session, QueueType::Turn, &item)?;
    legacy_steer(temp.path(), session, &item, TurnId::from("old-turn"))?;
    drop(first);
    if !matches!(mode, RecoveryQueue::ArchiveOnly) {
        let next = PendingInputItem::new(
            PendingInputKind::UserText {
                text: "ordinary follower".into(),
            },
            Some(json!({
                "ownerInterrupted": true,
                "queueSteerRecoveryRequired": true,
                "queueRecoveryParked": true
            })),
            chrono::Utc::now(),
        );
        db.push_pending(&session, QueueType::Turn, &next)?;
    }
    if matches!(mode, RecoveryQueue::WithHostInput) {
        // Keep the ordinary follower in flight while testing a still-waiting host entry.
        db.push_pending(
            &session,
            QueueType::Turn,
            &PendingInputItem::new(
                PendingInputKind::UserText {
                    text: "host follower".into(),
                },
                Some(json!({
                    "host_message_origin": {
                        "eventId": "host-event",
                        "source": "backgroundTask",
                        "sender": "background-task",
                        "delivery": "followUp"
                    }
                })),
                chrono::Utc::now(),
            ),
        )?;
    }
    let resumed = runtime(temp.path(), Arc::clone(&db), Arc::clone(&provider));
    let (connection, notifications) = connect(&resumed).await;
    subscribe(&resumed, connection, session).await;
    let reply = rpc(
        &resumed,
        connection,
        "session/resume",
        json!({"sessionId":session}),
    )
    .await;
    assert!(reply.get("error").is_none(), "{reply}");
    if !matches!(mode, RecoveryQueue::ArchiveOnly) {
        let before = rpc(
            &resumed,
            connection,
            "session/queue/list",
            json!({"sessionId":session}),
        )
        .await;
        assert_eq!(
            before["result"]["entries"][0]["preview"],
            "ordinary follower"
        );
        assert!(provider.requests.lock().unwrap().is_empty());
        let wake = rpc(
            &resumed,
            connection,
            "session/recover",
            json!({"sessionId":session,"idempotencyKey":"wake-followers"}),
        )
        .await;
        assert_eq!(wake["result"]["disposition"], "queued", "{wake}");
        timeout(Duration::from_secs(10), provider.started.notified())
            .await
            .context("waiting follower did not reach the provider after explicit recovery")?;
    }
    Ok((
        temp,
        db,
        provider,
        resumed,
        connection,
        notifications,
        session,
        item,
    ))
}

fn archived_queue_payloads(home: &Path, session: SessionId) -> Result<Vec<Value>> {
    let storage = rusqlite::Connection::open(home.join("atomic_queue.db"))?;
    let mut stmt = storage.prepare(
        "SELECT json_array(kind, content, pending_input_id, json(metadata), created_at)
         FROM queue_claim_archive WHERE session_id = ?1 ORDER BY pending_row_id",
    )?;
    stmt.query_map([session.as_str()], |row| row.get::<_, String>(0))?
        .map(|row| Ok(serde_json::from_str(&row?)?))
        .collect()
}

fn latest_provider_fixture_input<'a>(request: &Value, markers: &[&'a str]) -> Option<&'a str> {
    // Extension announcements may follow the actual input in user-role messages.
    request["messages"]
        .as_array()
        .expect("provider messages")
        .iter()
        .rev()
        .filter(|message| message["role"] == "user")
        .find_map(|message| {
            let content = message["content"].to_string();
            markers
                .iter()
                .copied()
                .find(|marker| content.contains(marker))
        })
}

#[tokio::test]
async fn restart_archives_uncertain_input_without_allowing_mutation_or_retry() -> Result<()> {
    let (temp, db, provider, runtime, connection, _notifications, session, item) =
        recovered_fixture(RecoveryQueue::ArchiveOnly).await?;
    let archived = vec![json!([
        "user_text",
        "uncertain prior effects",
        item.id,
        item.metadata,
        item.created_at.timestamp()
    ])];
    assert_eq!(archived_queue_payloads(temp.path(), session)?, archived);
    let listed = rpc(
        &runtime,
        connection,
        "session/queue/list",
        json!({"sessionId":session}),
    )
    .await;
    assert_eq!(listed["result"]["entries"], json!([]));
    for (method, params, code) in [
        (
            "session/queue/update",
            json!({"sessionId":session,"queueItemId":item.id,"position":1}),
            "QueueItemNotFound",
        ),
        (
            "session/queue/remove",
            json!({"sessionId":session,"queueItemId":item.id}),
            "QueueItemNotFound",
        ),
        (
            "session/queue/retry",
            json!({"sessionId":session,"queueItemId":item.id}),
            "InvalidParams",
        ),
        (
            "session/queue/steer",
            json!({"sessionId":session,"queueItemId":item.id,"expectedTurnId":"other"}),
            "InvalidParams",
        ),
    ] {
        let reply = rpc(&runtime, connection, method, params).await;
        assert_eq!(reply["error"]["code"], code, "{reply}");
    }
    assert_eq!(archived_queue_payloads(temp.path(), session)?, archived);
    assert_eq!(db.delivery_turn(&session, &item.id)?, None);
    assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
    assert!(db.list_pending(&session, QueueType::Steer)?.is_empty());
    assert!(provider.requests.lock().unwrap().is_empty());
    Ok(())
}

#[tokio::test]
async fn explicit_recovery_dispatches_ordinary_follower_without_replaying_archived_head()
-> Result<()> {
    let (temp, db, provider, runtime, connection, mut notifications, session, item) =
        recovered_fixture(RecoveryQueue::WithFollowup).await?;
    let listed = rpc(
        &runtime,
        connection,
        "session/queue/list",
        json!({"sessionId":session}),
    )
    .await;
    assert_eq!(listed["result"]["entries"], json!([]));
    provider.release.notify_one();
    completed(&mut notifications, 1).await?;
    let requests = provider.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        latest_provider_fixture_input(&requests[0], &["ordinary follower"]),
        Some("ordinary follower"),
    );
    assert!(
        !requests[0]["messages"]
            .to_string()
            .contains("uncertain prior effects")
    );
    assert_eq!(
        archived_queue_payloads(temp.path(), session)?[0][2],
        json!(item.id)
    );
    assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
    Ok(())
}

#[tokio::test]
async fn failed_durable_claim_and_edit_preserve_the_original_queue() -> Result<()> {
    let mut f = Fixture::new().await?;
    let entry = f.queue("original survives storage failure").await;
    let connection = rusqlite::Connection::open(f.temp.path().join("atomic_queue.db"))?;
    connection.execute_batch("CREATE TRIGGER reject_queue_change BEFORE UPDATE ON pending_messages BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;")?;
    let reply = f.steer(&entry).await;
    assert!(reply.get("error").is_some());
    let changed = rpc(
        &f.runtime,
        f.connection,
        "session/queue/update",
        json!({"sessionId":f.session,
        "queueItemId":entry["queueItemId"],"input":[{"type":"text","text":"must not appear"}]}),
    )
    .await;
    assert!(changed.get("error").is_some());
    let listed = rpc(
        &f.runtime,
        f.connection,
        "session/queue/list",
        json!({"sessionId":f.session}),
    )
    .await;
    assert_eq!(listed["result"]["entries"], json!([entry]));
    assert_eq!(f.db.list_pending(&f.session, QueueType::Turn)?.len(), 1);
    connection.execute_batch("DROP TRIGGER reject_queue_change;")?;
    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    Ok(())
}

#[tokio::test]
async fn explicit_new_input_dispatches_without_replaying_archived_head() -> Result<()> {
    let (temp, db, provider, runtime, connection, mut notifications, session, item) =
        recovered_fixture(RecoveryQueue::ArchiveOnly).await?;
    let started = rpc(&runtime, connection, "session/queue/push", json!({"sessionId":session,
        "input":[{"type":"text","text":"independent explicit input"}],"idempotencyKey":"new-explicit"})).await;
    assert_eq!(started["result"]["outcome"], "started", "{started}");
    timeout(Duration::from_secs(10), provider.started.notified()).await?;
    provider.release.notify_one();
    completed(&mut notifications, 1).await?;
    let requests = provider.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        latest_provider_fixture_input(&requests[0], &["independent explicit input"]),
        Some("independent explicit input"),
    );
    assert!(
        !requests[0]["messages"]
            .to_string()
            .contains("uncertain prior effects")
    );
    assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
    assert_eq!(
        archived_queue_payloads(temp.path(), session)?[0][2],
        json!(item.id)
    );
    Ok(())
}

#[tokio::test]
async fn same_turn_recovery_preserves_followup_and_rejects_promotion() -> Result<()> {
    let mut f = Fixture::with_provider(Arc::new(GatedProvider {
        behavior: ProviderBehavior::FailThenRecover,
        ..GatedProvider::default()
    }))
    .await?;
    f.provider.release.notify_one();
    let recovery = timeout(Duration::from_secs(20), async {
        while let Some(event) = f.notifications.recv().await {
            if event["method"] == "turn/recoveryUpdated" && event["params"]["recovery"].is_object()
            {
                return event["params"]["recovery"].clone();
            }
        }
        panic!("notification channel closed before recovery became available");
    })
    .await?;
    assert_eq!(recovery["turnId"], json!(f.turn));
    let resume_params = json!({
        "sessionId": f.session,
        "expectedTurnId": f.turn,
        "recoveryRevision": recovery["revision"],
        "idempotencyKey": "resume-for-queue-steer"
    });
    let resumed = rpc(
        &f.runtime,
        f.connection,
        "turn/resume",
        resume_params.clone(),
    )
    .await;
    assert!(resumed.get("error").is_none(), "{resumed}");
    assert_eq!(resumed["result"]["turn"]["id"], json!(f.turn));
    timeout(Duration::from_secs(10), f.provider.started.notified()).await?;

    let entry = f.queue("steer the recovered attempt").await;
    assert_eq!(f.steer(&entry).await["error"]["code"], "InvalidParams");
    let duplicate = rpc(&f.runtime, f.connection, "turn/resume", resume_params).await;
    assert_eq!(duplicate["result"], resumed["result"]);
    assert_eq!(f.steer(&entry).await["error"]["code"], "InvalidParams");
    assert_eq!(f.db.list_pending(&f.session, QueueType::Turn)?.len(), 1);

    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    let requests = f.provider.requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[2]["messages"]
            .to_string()
            .matches("steer the recovered attempt")
            .count(),
        1
    );
    assert!(f.db.list_pending(&f.session, QueueType::Turn)?.is_empty());
    assert!(f.db.list_pending(&f.session, QueueType::Steer)?.is_empty());
    Ok(())
}

#[tokio::test]
async fn restart_releases_first_input_claimed_before_its_user_message_was_recorded() -> Result<()> {
    restart_drains_waiting_inputs(RestartQueue::ClaimedWithHeader).await
}

#[tokio::test]
async fn restart_drains_waiting_inputs_past_an_ambiguous_legacy_claim() -> Result<()> {
    restart_drains_waiting_inputs(RestartQueue::LegacyClaim).await
}

#[tokio::test]
async fn restart_does_not_send_a_claim_canceled_before_its_user_message_was_recorded() -> Result<()>
{
    restart_drains_waiting_inputs(RestartQueue::CanceledWithHeader).await
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RestartQueue {
    Waiting,
    ClaimedWithHeader,
    CanceledWithHeader,
    LegacyClaim,
}

#[tokio::test]
async fn restart_waits_for_explicit_recovery_before_running_waiting_inputs() -> Result<()> {
    restart_drains_waiting_inputs(RestartQueue::Waiting).await
}

async fn restart_drains_waiting_inputs(scenario: RestartQueue) -> Result<()> {
    use std::io::Write;

    let f = Fixture::new().await?;
    let first = f.queue("first waiting after crash").await;
    let second = f.queue("second waiting after crash").await;
    let Fixture {
        temp,
        db,
        runtime: original,
        session,
        turn,
        ..
    } = f;
    original.shutdown().await;
    drop(original);

    let path = db
        .get_session_index(&session)?
        .and_then(|record| record.rollout_path)
        .context("missing rollout")?;
    let history = devo_core::read_canonical_history_for_session(&path, &session)?;
    let first_id: devo_protocol::ItemId = serde_json::from_value(first["queueItemId"].clone())?;
    let second_id: devo_protocol::ItemId = serde_json::from_value(second["queueItemId"].clone())?;
    let storage = rusqlite::Connection::open(temp.path().join("atomic_queue.db"))?;
    let mut interrupted_turn = turn;
    match scenario {
        RestartQueue::Waiting => {}
        RestartQueue::ClaimedWithHeader | RestartQueue::CanceledWithHeader => {
            let mut header = history
                .turns
                .last()
                .context("missing original turn")?
                .clone();
            header.id = TurnId::new();
            header.sequence += 1;
            header.status = devo_protocol::native::turn::TurnStatus::InProgress;
            header.completed_at = None;
            interrupted_turn = header.id;
            let line = devo_core::RolloutLine::Turn {
                v: devo_core::ROLLOUT_FORMAT_VERSION,
                timestamp: chrono::Utc::now(),
                turn: Box::new(header),
                extras: None,
            };
            // Recreate the crash window after claiming and writing a turn
            // header but before the user item or query checkpoint exists.
            assert_eq!(storage.execute(
                "UPDATE pending_messages SET queue_type = 'steer' WHERE session_id = ?1 AND pending_input_id = ?2",
                rusqlite::params![session.as_str(), first_id.to_string()],
            )?, 1);
            storage.execute(
                "INSERT INTO queue_steer_receipts (session_id, pending_input_id, turn_id, starts_turn) VALUES (?1, ?2, ?3, 1)",
                rusqlite::params![session.as_str(), first_id.to_string(), interrupted_turn.as_str()],
            )?;
            let mut rollout = std::fs::OpenOptions::new().append(true).open(path)?;
            writeln!(rollout, "{}", serde_json::to_string(&line)?)?;
            if scenario == RestartQueue::CanceledWithHeader {
                use devo_core::durable_execution::{
                    ExecutionRecord, RecoveryDisposition, RecoveryState,
                };

                let cancellation = devo_core::RolloutLine::Internal {
                    v: devo_core::ROLLOUT_FORMAT_VERSION,
                    timestamp: chrono::Utc::now(),
                    session_id: session,
                    turn_id: Some(interrupted_turn),
                    seq: 0,
                    entry: devo_core::InternalRecord::Execution {
                        record: ExecutionRecord::Recovery {
                            state: RecoveryState {
                                revision: 1,
                                attempt: 0,
                                disposition: RecoveryDisposition::Canceled,
                                reason: "Stopped by user.".into(),
                                idempotency_key: None,
                            },
                            input: None,
                        },
                    },
                };
                writeln!(rollout, "{}", serde_json::to_string(&cancellation)?)?;
            }
        }
        RestartQueue::LegacyClaim => {
            let first_pending = db
                .list_pending(&session, QueueType::Turn)?
                .into_iter()
                .find(|item| item.id == first_id)
                .context("missing first waiting input")?;
            legacy_steer(temp.path(), session, &first_pending, turn)?;
            assert_eq!(storage.execute(
                "UPDATE pending_messages SET metadata = json_remove(metadata, '$.clientUserMessageId')
                 WHERE session_id = ?1 AND pending_input_id = ?2",
                rusqlite::params![session.as_str(), first_id.to_string()],
            )?, 1);
        }
    }
    let archived = matches!(
        scenario,
        RestartQueue::CanceledWithHeader | RestartQueue::LegacyClaim
    );
    let expected_archive = if archived {
        let payload: String = storage.query_row(
            "SELECT json_array(kind, content, pending_input_id, json(metadata), created_at)
             FROM pending_messages WHERE session_id = ?1 AND pending_input_id = ?2",
            rusqlite::params![session.as_str(), first_id.to_string()],
            |row| row.get(0),
        )?;
        vec![serde_json::from_str::<Value>(&payload)?]
    } else {
        Vec::new()
    };
    let provider = Arc::new(GatedProvider::default());
    let resumed = runtime(temp.path(), Arc::clone(&db), Arc::clone(&provider));
    let (connection, mut notifications) = connect(&resumed).await;
    let reply = rpc(
        &resumed,
        connection,
        "session/resume",
        json!({"sessionId": session}),
    )
    .await;
    assert!(reply.get("error").is_none(), "{reply}");
    let waiting = rpc(
        &resumed,
        connection,
        "session/queue/list",
        json!({"sessionId":session}),
    )
    .await;
    let ids: Vec<_> = waiting["result"]["entries"]
        .as_array()
        .context("waiting entries")?
        .iter()
        .map(|entry| entry["queueItemId"].clone())
        .collect();
    let expected = if archived {
        vec![json!(second_id)]
    } else {
        vec![json!(first_id), json!(second_id)]
    };
    assert_eq!(ids, expected);
    assert!(provider.requests.lock().unwrap().is_empty());
    let wake = rpc(
        &resumed,
        connection,
        "session/recover",
        json!({"sessionId":session,"idempotencyKey":"resume-queue"}),
    )
    .await;
    let resumes_turn = matches!(scenario, RestartQueue::Waiting | RestartQueue::LegacyClaim);
    if resumes_turn {
        assert_eq!(wake["result"]["turn"]["id"], json!(turn), "{wake}");
    } else {
        assert_eq!(wake["result"]["disposition"], "queued", "{wake}");
    }
    if timeout(Duration::from_secs(3), provider.started.notified())
        .await
        .is_err()
    {
        let listed = rpc(
            &resumed,
            connection,
            "session/queue/list",
            json!({"sessionId": session}),
        )
        .await;
        anyhow::bail!("waiting input never reached provider: {reply}; queue: {listed}");
    }
    provider.release.notify_one();
    let expected_completions = expected.len() + usize::from(resumes_turn);
    completed(&mut notifications, expected_completions).await?;
    let requests = provider.requests.lock().unwrap();
    let markers = ["first waiting after crash", "second waiting after crash"];
    let expected = if archived {
        &markers[1..]
    } else {
        &markers[..]
    };
    assert_eq!(requests.len(), expected_completions);
    for (request, &text) in requests
        .iter()
        .skip(usize::from(resumes_turn))
        .zip(expected)
    {
        assert_eq!(latest_provider_fixture_input(request, &markers), Some(text));
        if archived {
            assert!(
                !request["messages"]
                    .to_string()
                    .contains("first waiting after crash")
            );
        }
    }
    assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
    assert!(db.list_pending(&session, QueueType::Steer)?.is_empty());
    assert_eq!(
        archived_queue_payloads(temp.path(), session)?,
        expected_archive
    );
    let first_turn = db.delivery_turn(&session, &first_id)?;
    let second_turn = db
        .delivery_turn(&session, &second_id)?
        .context("second receipt")?;
    assert_eq!(first_turn.is_none(), archived);
    assert_ne!(first_turn, Some(interrupted_turn));
    assert_ne!(second_turn, interrupted_turn);
    assert_ne!(first_turn, Some(second_turn));
    Ok(())
}

#[path = "atomic_queue_steer/delivery_update.rs"]
mod delivery_update;
#[path = "atomic_queue_steer/stop_followups.rs"]
mod stop_followups;
#[path = "atomic_queue_steer/usage_recovery.rs"]
mod usage_recovery;

#[path = "atomic_queue_steer/recover.rs"]
mod recover;

#[path = "atomic_queue_steer/handoff.rs"]
mod handoff;
