use super::{Fixture, RecoveryQueue, archived_queue_payloads, completed, recovered_fixture, rpc};
use anyhow::{Context, Result};
use devo_protocol::native::host_message::HostMessageDelivery;
use devo_server::db::QueueType;
use pretty_assertions::assert_eq;
use serde_json::json;
use tokio::time::{Duration, timeout};

#[tokio::test]
async fn delivery_update_keeps_fifo_and_changes_only_delivery() -> Result<()> {
    let mut f = Fixture::new().await?;
    let mut head = f.queue("FIFO_FOLLOW_HEAD").await;
    let tail = rpc(
        &f.runtime,
        f.connection,
        "session/queue/push",
        json!({
            "sessionId": f.session,
            "idempotencyKey": "tail-admission",
            "clientUserMessageId": "tail-client-message",
            "input": [
                {"type":"text","text":"FIFO_SWITCHED_TAIL"},
                {"type":"image","uri":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="}
            ]
        }),
    )
    .await;
    assert_eq!(tail["result"]["outcome"], "queued", "{tail}");
    let tail_id = tail["result"]["entry"]["queueItemId"].clone();
    let listed = rpc(
        &f.runtime,
        f.connection,
        "session/queue/list",
        json!({"sessionId":f.session}),
    )
    .await;
    // The push reply echoes the submitted data URI. Compare edits against
    // the canonical queue's normalized local attachment instead.
    let mut tail = listed["result"]["entries"][1].clone();
    assert_eq!(tail["queueItemId"], tail_id, "{listed}");
    let mut durable = f.db.list_pending(&f.session, QueueType::Turn)?;
    let existing_claims = serde_json::to_value(f.db.list_pending(&f.session, QueueType::Steer)?)?;

    // Reverting the head must stop it from steering, and the converted tail
    // cannot bypass the head. Each patch keeps both full queue and DB records.
    for (index, delivery) in [
        (0, HostMessageDelivery::Steer),
        (0, HostMessageDelivery::FollowUp),
        (1, HostMessageDelivery::Steer),
    ] {
        let changed = if index == 0 { &mut head } else { &mut tail };
        let update = rpc(
            &f.runtime,
            f.connection,
            "session/queue/update",
            json!({"sessionId":f.session,"queueItemId":changed["queueItemId"],"delivery":delivery}),
        )
        .await;
        changed["delivery"] = json!(delivery);
        assert_eq!(update["result"]["entry"], *changed, "{update}");
        durable[index].set_delivery(delivery);
        assert_eq!(
            serde_json::to_value(f.db.list_pending(&f.session, QueueType::Turn)?)?,
            serde_json::to_value(&durable)?,
        );
        let snapshot = timeout(Duration::from_secs(10), async {
            while let Some(event) = f.notifications.recv().await {
                if event["method"] == "queue/updated" && event["params"]["change"] == "updated" {
                    return Ok::<_, anyhow::Error>(event["params"].clone());
                }
            }
            anyhow::bail!("notification channel closed before delivery update")
        })
        .await??;
        assert_eq!(snapshot["queueItemId"], changed["queueItemId"]);
        assert_eq!(snapshot["queue"], json!([head, tail]));
    }
    assert_eq!(
        serde_json::to_value(f.db.list_pending(&f.session, QueueType::Steer)?)?,
        existing_claims,
        "delivery updates must not create claims",
    );
    assert_eq!(f.provider.requests.lock().unwrap().len(), 1);

    f.provider.release.notify_one();
    completed(&mut f.notifications, 2).await?;
    let requests = f.provider.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    let first = serde_json::to_string(&requests[0])?;
    assert!(!first.contains("FIFO_FOLLOW_HEAD") && !first.contains("FIFO_SWITCHED_TAIL"));
    let second = serde_json::to_string(&requests[1])?;
    assert!(
        second.find("FIFO_FOLLOW_HEAD").context("follow-up head")?
            < second.find("FIFO_SWITCHED_TAIL").context("steer tail")?
    );
    let consumed = rpc(
        &f.runtime,
        f.connection,
        "session/queue/update",
        json!({"sessionId":f.session,"queueItemId":tail["queueItemId"],"delivery":"followUp"}),
    )
    .await;
    assert_eq!(consumed["error"]["code"], "QueueItemNotFound", "{consumed}");
    Ok(())
}

#[tokio::test]
async fn delivery_update_rejects_archived_input() -> Result<()> {
    let (home, db, provider, runtime, connection, _notifications, session, item) =
        recovered_fixture(RecoveryQueue::ArchiveOnly).await?;
    let before = archived_queue_payloads(home.path(), session)?;
    assert_eq!(before[0][2], json!(item.id));
    let rejected = rpc(
        &runtime,
        connection,
        "session/queue/update",
        json!({"sessionId":session,"queueItemId":item.id,"delivery":"steer"}),
    )
    .await;
    assert_eq!(rejected["error"]["code"], "QueueItemNotFound", "{rejected}");
    assert_eq!(archived_queue_payloads(home.path(), session)?, before);
    assert!(db.list_pending(&session, QueueType::Turn)?.is_empty());
    assert!(provider.requests.lock().unwrap().is_empty());
    Ok(())
}

#[tokio::test]
async fn delivery_update_rejects_host_origin() -> Result<()> {
    let (_home, _db, provider, runtime, connection, mut notifications, session, _archived) =
        recovered_fixture(RecoveryQueue::WithHostInput).await?;
    let list = || {
        rpc(
            &runtime,
            connection,
            "session/queue/list",
            json!({"sessionId": session}),
        )
    };
    let listed = list().await;
    let entries = listed["result"]["entries"].as_array().context("entries")?;
    assert_eq!(entries.len(), 1, "{listed}");
    let host = &entries[0];
    assert_eq!(host["origin"]["eventId"], "host-event");
    assert_eq!(host["deliveryLocked"], true);
    assert_eq!(host["recoveryRequired"], serde_json::Value::Null);
    let rejected = rpc(
        &runtime,
        connection,
        "session/queue/update",
        json!({"sessionId":session,"queueItemId":host["queueItemId"],"delivery":"steer"}),
    )
    .await;
    assert_eq!(rejected["error"]["code"], "InvalidParams", "{rejected}");
    assert_eq!(list().await["result"]["entries"], json!([host]));
    provider.release.notify_one();
    completed(&mut notifications, 2).await?;
    Ok(())
}

#[tokio::test]
async fn delivery_update_rejects_native_session_command() -> Result<()> {
    let mut f = Fixture::new().await?;
    let queued = rpc(
        &f.runtime,
        f.connection,
        "session/queue/push",
        json!({
            "sessionId":f.session,
            "input":[{"type":"text","text":"/compact"}],
            "idempotencyKey":"queued-command",
            "sessionCommand":true,
        }),
    )
    .await;
    assert_eq!(queued["result"]["outcome"], "queued", "{queued}");
    assert_eq!(queued["result"]["entry"]["deliveryLocked"], true);
    let before = serde_json::to_value(f.db.list_pending(&f.session, QueueType::Turn)?)?;
    let rejected = rpc(
        &f.runtime,
        f.connection,
        "session/queue/update",
        json!({"sessionId":f.session,"queueItemId":queued["result"]["entry"]["queueItemId"],"delivery":"steer"}),
    )
    .await;
    assert_eq!(rejected["error"]["code"], "InvalidParams", "{rejected}");
    assert_eq!(
        serde_json::to_value(f.db.list_pending(&f.session, QueueType::Turn)?)?,
        before
    );
    f.provider.release.notify_one();
    completed(&mut f.notifications, 1).await?;
    Ok(())
}
