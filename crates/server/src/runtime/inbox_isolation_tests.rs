use super::*;
use crate::db::QueueType;
use crate::runtime::host_messages::HostMessage;
use devo_protocol::native::host_message::{HostMessageDelivery, HostMessageSource};
use devo_protocol::native::rpc_schedule::{
    ScheduleDeliveryMode, ScheduleJobKind, SessionScheduleUpsertParams,
};
use devo_protocol::native::rpc_session::SessionForkResult;
use pretty_assertions::assert_eq;
use serde_json::json;
use std::sync::atomic::Ordering;

#[tokio::test]
async fn fork_inherits_history_but_neither_waiting_nor_inflight_inputs() -> Result<()> {
    let env = NativeEnv::with_provider(Arc::new(StreamOkCompletionFailProvider)).await?;
    let source = env.session().await?;
    let first = start_turn(&env.runtime, env.connection_id, source, "retained").await?;
    wait_turn_idle(&env.runtime, source).await;
    env.runtime.suspend_background_input(source);
    let origin = env
        .runtime
        .session_turn_reservation_snapshot(source)
        .await
        .unwrap();
    let source_msg = HostMessage::agent(source, "one".into(), "source only".into());
    let admitted = env
        .runtime
        .admit_host_message(source, source_msg, /*queued_metadata*/ None)
        .await?;
    let waiting = queue_list(&env.runtime, env.connection_id, source).await;
    assert_eq!(waiting.len(), 1);
    let steer = devo_core::PendingInputItem::new(
        devo_core::PendingInputKind::UserText {
            text: "unconsumed steering".into(),
        },
        None,
        Utc::now(),
    );
    origin
        .steer_input_queue
        .lock()
        .unwrap()
        .push_back(steer.clone());

    let fork: SessionForkResult = json_result(
        &env.rpc(
            21,
            "session/fork",
            json!({"sessionId":source,"atTurnId":first}),
        )
        .await,
        "session/fork",
    );
    let dest = fork.session.id;
    let branch = env
        .runtime
        .session_turn_reservation_snapshot(dest)
        .await
        .unwrap();
    assert_eq!(
        queue_list(&env.runtime, env.connection_id, dest).await,
        vec![]
    );
    assert!(branch.steer_input_queue.lock().unwrap().is_empty());
    assert!(!Arc::ptr_eq(
        &origin.pending_turn_queue,
        &branch.pending_turn_queue
    ));
    assert!(!Arc::ptr_eq(
        &origin.steer_input_queue,
        &branch.steer_input_queue
    ));
    assert_eq!(
        branch
            .latest_turn
            .as_ref()
            .map(|turn| (turn.native.id, turn.native.session_id)),
        Some((first, dest))
    );
    assert_eq!(
        origin
            .steer_input_queue
            .lock()
            .unwrap()
            .pop_front()
            .unwrap()
            .id,
        steer.id
    );
    assert_eq!(
        queue_list(&env.runtime, env.connection_id, source).await,
        waiting
    );

    env.runtime.suspend_background_input(dest);
    let fork_msg = HostMessage::agent(source, "one".into(), "fork only".into());
    let fork_receipt = env
        .runtime
        .admit_host_message(dest, fork_msg, /*queued_metadata*/ None)
        .await?;
    assert!(fork_receipt.admitted);
    assert_eq!(
        queue_list(&env.runtime, env.connection_id, source).await,
        waiting
    );
    let second = env
        .runtime
        .admit_host_message(
            source,
            HostMessage::agent(source, "two".into(), "later".into()),
            None,
        )
        .await?;
    let fork_waiting = queue_list(&env.runtime, env.connection_id, dest).await;
    assert_eq!(fork_waiting.len(), 1);
    assert_eq!(fork_waiting[0].preview, "fork only");
    let removed = env
        .rpc(
            22,
            "session/queue/remove",
            json!({"sessionId":dest,"queueItemId":fork_receipt.queue_item_id.expect("admitted host input")}),
        )
        .await;
    assert!(removed.get("error").is_none(), "{removed}");
    let source_ids = vec![
        admitted.queue_item_id.expect("admitted host input"),
        second.queue_item_id.expect("admitted host input"),
    ];
    assert_eq!(
        queue_list(&env.runtime, env.connection_id, source)
            .await
            .into_iter()
            .map(|e| e.queue_item_id)
            .collect::<Vec<_>>(),
        source_ids
    );
    env.runtime.shutdown().await;
    let reopened = build_runtime(env.cwd());
    let conn = initialized_connection(&reopened).await;
    for (id, expected) in [(source, source_ids), (dest, vec![])] {
        reopened.get_or_load_parent_session(id).await?;
        assert_eq!(
            queue_list(&reopened, conn, id)
                .await
                .into_iter()
                .map(|entry| entry.queue_item_id)
                .collect::<Vec<_>>(),
            expected
        );
        assert_eq!(
            reopened
                .deps
                .db
                .list_pending(&id, QueueType::Turn)?
                .into_iter()
                .map(|i| i.id)
                .collect::<Vec<_>>(),
            expected
        );
        assert!(
            reopened
                .deps
                .db
                .list_pending(&id, QueueType::Steer)?
                .is_empty()
        );
    }
    let stale = history_request(
        &reopened,
        conn,
        23,
        "turn/steer",
        json!({
            "sessionId":dest, "expectedTurnId":first,
            "input":[{"type":"text","text":"a copied turn is not a local execution"}],
            "idempotencyKey":"foreign-copy"
        }),
    )
    .await;
    assert_eq!(stale["error"]["code"], "ExpectedTurnMismatch", "{stale}");
    reopened.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn rollback_preserves_the_live_inbox_and_pending_messages() -> Result<()> {
    let env = NativeEnv::with_provider(Arc::new(StreamOkCompletionFailProvider)).await?;
    let session = env.session().await?;
    for message in ["retain", "roll back"] {
        start_turn(&env.runtime, env.connection_id, session, message).await?;
        wait_turn_idle(&env.runtime, session).await;
    }
    env.runtime.suspend_background_input(session);
    let original = env
        .runtime
        .session_turn_reservation_snapshot(session)
        .await
        .unwrap();
    let preview = env
        .rpc(
            31,
            "session/rollback/preview",
            json!({"sessionId":session,"userTurnIndex":1,"mode":"beforeUserTurn"}),
        )
        .await;
    let plan: devo_protocol::native::rpc_session::RestorePlan =
        json_result(&preview, "session/rollback/preview");
    // The preview is not an inbox snapshot. Admission between preview and
    // commit must survive the history replacement.
    env.runtime
        .admit_host_message(
            session,
            HostMessage::agent(session, "new".into(), "keep waiting".into()),
            /*queued_metadata*/ None,
        )
        .await?;
    let waiting = queue_list(&env.runtime, env.connection_id, session).await;
    assert_eq!(waiting.len(), 1);
    let committed = env.rpc(
        32, "session/rollback/commit",
        json!({"restorePlanId":plan.restore_plan_id.as_str(),"expectedWorkspaceVersion":plan.workspace_version}),
    ).await;
    assert!(committed.get("result").is_some(), "{committed}");
    let after = env
        .runtime
        .session_turn_reservation_snapshot(session)
        .await
        .unwrap();
    assert!(Arc::ptr_eq(
        &original.pending_turn_queue,
        &after.pending_turn_queue
    ));
    assert!(Arc::ptr_eq(
        &original.steer_input_queue,
        &after.steer_input_queue
    ));
    assert_eq!(
        queue_list(&env.runtime, env.connection_id, session).await,
        waiting
    );
    env.runtime.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn steering_checks_session_ownership_with_and_without_terminal_cache() -> Result<()> {
    let (env, open, started) = NativeEnv::gated().await?;
    let session = env.session().await?;
    let other = env.session().await?;
    open.store(true, Ordering::SeqCst);
    let foreign = start_turn(&env.runtime, env.connection_id, other, "other history").await?;
    wait_turn_idle(&env.runtime, other).await;
    let own = start_turn(&env.runtime, env.connection_id, session, "prior turn").await?;
    wait_turn_idle(&env.runtime, session).await;
    open.store(false, Ordering::SeqCst);
    started.store(false, Ordering::SeqCst);
    start_turn(&env.runtime, env.connection_id, session, "hold").await?;
    wait_flag(&started, "active turn").await;
    let steer = |expected: TurnId, key: &str| {
        json!({
            "sessionId":session,
            "expectedTurnId":expected,
            "input":[{"type":"text","text":"late"}],
            "idempotencyKey":key
        })
    };
    let mismatch = env.rpc(21, "turn/steer", steer(foreign, "invalid")).await;
    assert_eq!(
        mismatch["error"]["code"], "ExpectedTurnMismatch",
        "{mismatch}"
    );
    assert!(
        queue_list(&env.runtime, env.connection_id, session)
            .await
            .is_empty()
    );
    assert!(
        env.runtime
            .deps
            .db
            .list_pending(&session, QueueType::Turn)?
            .is_empty()
    );
    env.runtime.terminal_turn_statuses.lock().await.clear();
    let late = env.rpc(22, "turn/steer", steer(own, "valid")).await;
    assert!(late["result"]["entry"].is_object(), "{late}");
    let retry = env.rpc(23, "turn/steer", steer(own, "valid")).await;
    assert_eq!(
        retry["result"]["queueItemId"],
        late["result"]["entry"]["queueItemId"]
    );
    assert_eq!(
        queue_list(&env.runtime, env.connection_id, session)
            .await
            .len(),
        1
    );
    open.store(true, Ordering::SeqCst);
    wait_turn_idle(&env.runtime, session).await;
    env.runtime.shutdown().await;
    let reopened = build_runtime(env.cwd());
    let conn = initialized_connection(&reopened).await;
    reopened.get_or_load_parent_session(session).await?;
    let wrong = history_request(
        &reopened,
        conn,
        24,
        "turn/steer",
        steer(foreign, "after-restart"),
    )
    .await;
    assert_eq!(wrong["error"]["code"], "ExpectedTurnMismatch", "{wrong}");
    let local = history_request(
        &reopened,
        conn,
        25,
        "turn/steer",
        steer(own, "after-restart"),
    )
    .await;
    assert!(local["result"]["entry"].is_object(), "{local}");
    reopened.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn scheduled_occurrences_do_not_collide_with_human_history_or_pending_input() -> Result<()> {
    let (env, open, started) = NativeEnv::gated().await?;
    let session = env.session().await?;
    let store = &env.runtime.schedule_store;
    let guard = store.lock_dispatch().await;
    for label in ["same as history", "same as pending"] {
        store.upsert(SessionScheduleUpsertParams {
            kind: ScheduleJobKind::Heartbeat,
            session_id: session,
            job_id: None,
            cwd: None,
            schedule: Some("every 1h".into()),
            interval_ms: None,
            prompt: None,
            instruction: Some(label.into()),
            delivery_mode: ScheduleDeliveryMode::FollowUp,
            label: Some(label.into()),
        })?;
    }
    store.claim_due_with_outbox(Utc::now() + chrono::Duration::hours(2))?;
    let occurrences = store.pending_occurrences(Utc::now())?;
    assert_eq!(occurrences.len(), 2);
    for (idx, method) in ["turn/start", "session/queue/push"].into_iter().enumerate() {
        let id = &occurrences[idx].occurrence_id;
        let reply = env
            .rpc(
                21 + idx as u64,
                method,
                json!({
                    "sessionId":session,
                    "clientUserMessageId":id,
                    "input":[{"type":"text","text":"human"}],
                    "idempotencyKey":id
                }),
            )
            .await;
        assert!(reply.get("error").is_none(), "{reply}");
        wait_flag(&started, "active human turn").await;
    }
    drop(guard);
    env.runtime.dispatch_due_schedule_jobs().await?;
    let pending = queue_list(&env.runtime, env.connection_id, session).await;
    assert_eq!(
        pending
            .iter()
            .map(|entry| entry
                .origin
                .as_ref()
                .map(|o| (o.source, o.event_id.as_str())))
            .collect::<Vec<_>>(),
        vec![
            None,
            Some((
                HostMessageSource::Schedule,
                occurrences[0].occurrence_id.as_str()
            )),
            Some((
                HostMessageSource::Schedule,
                occurrences[1].occurrence_id.as_str()
            ))
        ]
    );
    assert!(store.pending_occurrences(Utc::now())?.is_empty());
    for occurrence in &occurrences {
        let again = env
            .runtime
            .admit_host_message(
                session,
                HostMessage::schedule(
                    session,
                    occurrence.occurrence_id.clone(),
                    "retry".into(),
                    HostMessageDelivery::FollowUp,
                ),
                None,
            )
            .await?;
        assert!(!again.admitted);
    }
    assert_eq!(
        queue_list(&env.runtime, env.connection_id, session).await,
        pending
    );
    open.store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(30), async {
        while !queue_list(&env.runtime, env.connection_id, session)
            .await
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    wait_turn_idle(&env.runtime, session).await;
    env.runtime.shutdown().await;

    let reopened = build_runtime(env.cwd());
    let conn = initialized_connection(&reopened).await;
    reopened.get_or_load_parent_session(session).await?;
    let path = reopened
        .session(session)
        .await
        .unwrap()
        .rollout_path()
        .await
        .flatten()
        .unwrap();
    let history = devo_core::read_canonical_history_for_session(&path, &session)?;
    let materialized = history
        .items
        .iter()
        .filter_map(|entry| {
            let devo_protocol::native::item::Item::UserMessage {
                origin,
                client_user_message_id,
                ..
            } = &entry.item
            else {
                return None;
            };
            Some((
                origin.as_ref().map(|o| o.source),
                client_user_message_id.as_deref(),
            ))
        })
        .collect::<Vec<_>>();
    let first = Some(occurrences[0].occurrence_id.as_str());
    let second = Some(occurrences[1].occurrence_id.as_str());
    assert_eq!(
        materialized,
        vec![
            (None, first),
            (None, second),
            (Some(HostMessageSource::Schedule), first),
            (Some(HostMessageSource::Schedule), second),
        ]
    );
    for occurrence in &occurrences {
        let repeat = reopened
            .admit_host_message(
                session,
                HostMessage::schedule(
                    session,
                    occurrence.occurrence_id.clone(),
                    "same occurrence after restart".into(),
                    HostMessageDelivery::Steer,
                ),
                /*queued_metadata*/ None,
            )
            .await?;
        assert!(!repeat.admitted);
        let response = history_request(
            &reopened,
            conn,
            33,
            "session/queue/push",
            json!({
                "sessionId":session,
                "clientUserMessageId":occurrence.occurrence_id,
                "input":[{"type":"text","text":"same user after restart"}],
                "idempotencyKey":occurrence.occurrence_id
            }),
        )
        .await;
        assert!(response["result"]["queueItemId"].is_string(), "{response}");
    }
    assert!(queue_list(&reopened, conn, session).await.is_empty());
    reopened.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn host_identity_includes_source_and_survives_restart() -> Result<()> {
    let env = NativeEnv::connect().await?;
    let session = env.session().await?;
    env.runtime.suspend_background_input(session);
    let agent = HostMessage::agent(session, "same".into(), "agent".into());
    let schedule = HostMessage::schedule(
        session,
        "same".into(),
        "schedule".into(),
        HostMessageDelivery::FollowUp,
    );
    let mut ids = vec![];
    for msg in [agent, schedule] {
        let accepted = env.runtime.admit_host_message(session, msg, None).await?;
        assert!(accepted.admitted);
        ids.push(accepted.queue_item_id.expect("admitted host input"));
    }
    assert_ne!(ids[0], ids[1]);
    env.runtime.shutdown().await;
    let reopened = build_runtime(env.cwd());
    let saved = reopened.deps.db.list_pending(&session, QueueType::Turn)?;
    assert_eq!(saved.iter().map(|item| item.id).collect::<Vec<_>>(), ids);
    for item in saved {
        assert!(!reopened.deps.db.admit_inbox(&session, &item)?);
    }
    Ok(())
}

#[tokio::test]
async fn ephemeral_child_retries_report_admission_without_recreating_removed_entries() -> Result<()>
{
    let (env, open, started) = NativeEnv::gated().await?;
    let parent = env.session().await?;
    let child = env.rpc(2,"task/start",json!({
        "kind":"agent","sessionId":parent,"input":[{"type":"text","text":"initial"}],
        "forkTurns":"all","maxTurns":2,"toolPolicy":"deny_all","ephemeral":true,"idempotencyKey":"child"
    })).await;
    assert!(child.get("error").is_none(), "{child}");
    wait_flag(&started, "child turn").await;
    let listed: devo_protocol::native::rpc_turn::AgentListResult = json_result(
        &env.rpc(3, "agent/list", json!({"sessionId":parent})).await,
        "agent/list",
    );
    let session = listed
        .agents
        .iter()
        .find_map(|e| match &e.item {
            devo_protocol::native::item::Item::SubAgent {
                agent_session_id, ..
            } => Some(*agent_session_id),
            _ => None,
        })
        .context("child")?;
    let turn = env
        .runtime
        .runtime_active_turn_id(session)
        .await
        .context("active")?;
    for method in ["turn/steer", "session/queue/push"] {
        let mut params = json!({"sessionId":session,"idempotencyKey":method,"input":[{"type":"text","text":method}]});
        if method == "turn/steer" {
            params["expectedTurnId"] = json!(turn);
        }
        let first = env.rpc(4, method, params.clone()).await;
        let id = &first["result"]["entry"]["queueItemId"];
        assert!(id.is_string(), "{first}");
        let removed = env
            .rpc(
                5,
                "session/queue/remove",
                json!({"sessionId":session,"queueItemId":id}),
            )
            .await;
        assert!(removed.get("error").is_none(), "{removed}");
        let replay = env.rpc(6, method, params).await;
        assert_eq!(replay["result"]["outcome"], "alreadyAccepted", "{replay}");
        assert_eq!(&replay["result"]["queueItemId"], id);
        assert!(
            queue_list(&env.runtime, env.connection_id, session)
                .await
                .is_empty()
        );
    }
    open.store(true, Ordering::SeqCst);
    wait_turn_idle(&env.runtime, session).await;
    Ok(())
}

#[tokio::test]
async fn older_fork_rollouts_exclude_source_turns_without_an_inheritance_marker() -> Result<()> {
    let env = NativeEnv::with_provider(Arc::new(StreamOkCompletionFailProvider)).await?;
    let source = env.session().await?;
    let original = start_turn(&env.runtime, env.connection_id, source, "original").await?;
    wait_turn_idle(&env.runtime, source).await;
    let fork: SessionForkResult = json_result(
        &env.rpc(21, "session/fork", json!({"sessionId":source}))
            .await,
        "session/fork",
    );
    let dest = fork.session.id;
    let local = start_turn(&env.runtime, env.connection_id, dest, "local").await?;
    wait_turn_idle(&env.runtime, dest).await;
    let path = record_rollout_path(&env.runtime, &dest);
    env.runtime.shutdown().await;
    let journal = std::fs::read_to_string(&path)?;
    let legacy = journal.replace("\"inherited_from_session_id\"", "\"old_writer_unused\"");
    assert_ne!(journal, legacy, "fixture must remove inheritance evidence");
    std::fs::write(&path, legacy)?;
    let reopened = build_runtime(env.cwd());
    let conn = initialized_connection(&reopened).await;
    reopened.get_or_load_parent_session(dest).await?;
    let steer = |turn| {
        history_request(
            &reopened,
            conn,
            22,
            "turn/steer",
            json!({
                "sessionId":dest,"expectedTurnId":turn,"input":[{"type":"text","text":"late"}],"idempotencyKey":"legacy-target"
            }),
        )
    };
    let rejected = steer(original).await;
    assert_eq!(
        rejected["error"]["code"], "ExpectedTurnMismatch",
        "{rejected}"
    );
    let accepted = steer(local).await;
    assert!(accepted["result"]["entry"].is_object(), "{accepted}");
    reopened.shutdown().await;
    Ok(())
}
