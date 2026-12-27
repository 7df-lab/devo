//! Native Stop must cancel only the live attempt, not park its waiting FIFO.
use super::{
    Fixture, GatedProvider, ProviderBehavior, completed, latest_provider_fixture_input, rpc,
};
use anyhow::{Context, Result};
use devo_protocol::{QueueItemId, native::turn::TurnStatus};
use devo_server::db::QueueType;
use pretty_assertions::assert_eq;
use serde_json::json;
use std::sync::Arc;
use tokio::time::{Duration, timeout};

#[tokio::test]
async fn stop_cancels_in_flight_turn_and_admits_waiting_and_new_input_in_order() -> Result<()> {
    let mut f = Fixture::with_provider(Arc::new(GatedProvider {
        behavior: ProviderBehavior::GateFirstTwo,
        ..GatedProvider::default()
    }))
    .await?;
    let b = f.queue("STOP_FIFO_B").await;
    let c = f.queue("STOP_FIFO_C").await;
    let interrupted = rpc(
        &f.runtime,
        f.connection,
        "session/interrupt",
        json!({"scope": {"scope": "session", "sessionId": f.session}}),
    )
    .await;
    assert_eq!(
        interrupted["result"],
        json!({"interrupted": true}),
        "{interrupted}"
    );

    // Stop cancels A but does not consume the waiting inputs. A new send
    // must join their tail and wake the FIFO. Gate B so we can inspect C/D.
    let list = || {
        rpc(
            &f.runtime,
            f.connection,
            "session/queue/list",
            json!({"sessionId": f.session}),
        )
    };
    let listed = list().await;
    assert_eq!(listed["result"]["entries"], json!([b, c]));
    assert_eq!(f.provider.requests.lock().unwrap().len(), 1);
    let d_params = json!({
        "sessionId": f.session,
        "input": [{"type":"text", "text":"STOP_FIFO_D"}],
        "idempotencyKey": "stop-fifo-d"
    });
    let start_d = rpc(&f.runtime, f.connection, "turn/start", d_params.clone()).await;
    assert_eq!(start_d["error"]["code"], "TurnAlreadyRunning", "{start_d}");
    // The Native client falls back to queue/push when turn/start reports busy.
    let queued_d = rpc(&f.runtime, f.connection, "session/queue/push", d_params).await;
    assert_eq!(queued_d["result"]["outcome"], "queued", "{queued_d}");
    let d = &queued_d["result"]["entry"];
    timeout(Duration::from_secs(10), f.provider.started.notified())
        .await
        .context("new input did not wake the older waiting message")?;
    let mut expected_waiting = json!([c, d]);
    expected_waiting[0]["position"] = json!(1);
    expected_waiting[1]["position"] = json!(2);
    let listed = list().await;
    assert_eq!(listed["result"]["entries"], expected_waiting);

    f.provider.release.notify_one();
    completed(&mut f.notifications, 4).await?;
    {
        let requests = f.provider.requests.lock().unwrap();
        let expected = ["initial", "STOP_FIFO_B", "STOP_FIFO_C", "STOP_FIFO_D"];
        assert_eq!(requests.len(), expected.len());
        for (request, marker) in requests.iter().zip(expected) {
            assert_eq!(
                latest_provider_fixture_input(request, &expected),
                Some(marker)
            );
        }
    }

    // A may remain in conversation context but must not get a new turn. The
    // canonical turn sequence and original receipts give a second order check
    // independent of the provider requests above.
    let mut expected_turns = vec![(f.turn, TurnStatus::Interrupted)];
    for entry in [&b, &c, d] {
        let id: QueueItemId = serde_json::from_value(entry["queueItemId"].clone())?;
        let turn =
            f.db.queue_steer_receipt(&f.session, &id)?
                .context("queue receipt")?;
        expected_turns.push((turn, TurnStatus::Completed));
    }
    let path =
        f.db.get_session_index(&f.session)?
            .and_then(|record| record.rollout_path)
            .context("session rollout")?;
    let history = devo_core::read_canonical_history_for_session(&path, &f.session)?;
    assert_eq!(
        history
            .turns
            .iter()
            .map(|turn| (turn.id, turn.status))
            .collect::<Vec<_>>(),
        expected_turns,
    );
    assert!(f.db.list_pending(&f.session, QueueType::Turn)?.is_empty());
    assert!(f.db.list_pending(&f.session, QueueType::Steer)?.is_empty());
    Ok(())
}
