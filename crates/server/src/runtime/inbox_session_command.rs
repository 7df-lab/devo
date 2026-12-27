//! Explicit Native user commands share the inbox, but are never model input.
use devo_protocol::native::item::UserInput;
use devo_protocol::native::queue::QueueChange;
use devo_protocol::native::rpc_session::SessionRefineRunParams;
use devo_protocol::{CollaborationMode, PendingInputItem, PendingInputKind};

use super::handlers::compaction::CompactionRunOptions;
use super::handlers::queue_steer::{hold_for_review, inbox_head_index, requires_queue_review};
use super::refine::{AppliedRefine, PendingRefine};
use super::session_actor::SessionHandle;
use super::*;

const OPT_IN: &str = "nativeSessionCommand";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum InboxSessionCommand<'a> {
    Compact(&'a str),
    Refine(&'a str),
}

impl<'a> InboxSessionCommand<'a> {
    fn parse(input: &'a [UserInput]) -> Option<Self> {
        let [UserInput::Text { text }] = input else {
            return None;
        };
        let text = text.trim();
        let end = text.find(char::is_whitespace).unwrap_or(text.len());
        let (name, args) = text.split_at(end);
        if name.eq_ignore_ascii_case("/compact") {
            Some(Self::Compact(args.trim()))
        } else if name.eq_ignore_ascii_case("/refine") {
            Some(Self::Refine(args.trim()))
        } else {
            None
        }
    }

    pub(super) fn admission_item(
        input: Vec<UserInput>,
        client_id: String,
    ) -> Option<PendingInputItem> {
        InboxSessionCommand::parse(&input)?;
        let [UserInput::Text { text }] = input.as_slice() else {
            return None;
        };
        let mut item = PendingInputItem::new(
            PendingInputKind::UserInput {
                display_text: text.clone(),
                input,
                prompt_text: String::new(),
                prompt_messages: Vec::new(),
                prompt_images: Vec::new(),
            },
            Some(serde_json::json!({"clientUserMessageId": client_id, (OPT_IN): true})),
            Utc::now(),
        );
        item.assign_client_identity();
        Some(item)
    }

    // Read current text, not the original submission. An ordinary edit reverts
    // to standard human input, with the original requested delivery mode.
    pub(super) fn from_item(item: &'a PendingInputItem) -> Option<Self> {
        if item.host_message_origin().is_some()
            || item.metadata.as_ref()?.get(OPT_IN)?.as_bool() != Some(true)
        {
            return None;
        }
        let PendingInputKind::UserInput { input, .. } = &item.kind else {
            return None;
        };
        Self::parse(input)
    }
}

fn refine_params(
    session_id: SessionId,
    args: &str,
) -> Result<SessionRefineRunParams, &'static str> {
    let mut args = args;
    let mut global = false;
    if let Some(rest) = args.strip_prefix("--global")
        && (rest.is_empty() || rest.starts_with(char::is_whitespace))
    {
        global = true;
        args = rest.trim();
    }
    let mut instructions = (!args.is_empty()).then(|| args.to_owned());
    let mut rollback_id = None;
    if let Some(rest) = args.strip_prefix("rollback")
        && (rest.is_empty() || rest.starts_with(char::is_whitespace))
    {
        let mut id = rest.trim();
        if let Some(rest) = id.strip_suffix("--global")
            && (rest.is_empty() || rest.ends_with(char::is_whitespace))
        {
            global = true;
            id = rest.trim_end();
        }
        if id.is_empty() {
            return Err("Usage: /refine rollback <refinement-id>");
        }
        instructions = None;
        rollback_id = Some(id.to_owned());
    }
    Ok(SessionRefineRunParams {
        session_id,
        instructions,
        trajectory_item_ids: Vec::new(),
        global,
        rollback_id,
    })
}

impl ServerRuntime {
    /// Called under the idle state-change gate by both drain paths. Returning
    /// true means this head owns scheduling (or must remain a FIFO barrier).
    pub(super) fn dispatch_inbox_session_command_head<'a>(
        self: &'a Arc<Self>,
        session_id: SessionId,
        handle: &'a SessionHandle,
    ) -> futures::future::BoxFuture<'a, bool> {
        Box::pin(async move {
            let Some(reservation) = handle.turn_reservation_snapshot().await else {
                return false;
            };
            let item = {
                let queue = reservation
                    .pending_turn_queue
                    .lock()
                    .expect("pending queue mutex poisoned");
                inbox_head_index(&queue).map(|index| queue[index].clone())
            };
            let Some(item) = item else { return false };
            let Some(command) = InboxSessionCommand::from_item(&item) else {
                return false;
            };
            if requires_queue_review(&item) || reservation.active_turn.is_some() {
                return true;
            }
            let turn_id = match command {
                InboxSessionCommand::Compact(_) => TurnId::new(),
                InboxSessionCommand::Refine(_) => reservation
                    .latest_turn
                    .as_ref()
                    .map_or_else(TurnId::new, crate::turn::RuntimeTurn::turn_id),
            };
            // Keep the live head in place during refinement planning so other drains
            // and turn admission stop here. The durable claim doubles as a once-only
            // planning latch and leaves an explicit review barrier on restart.
            if !reservation.ephemeral {
                match self.deps.db.claim_queue_steer(&session_id, &item, &turn_id) {
                    Ok(true) => {}
                    Ok(false) => return true,
                    Err(error) => {
                        tracing::error!(%session_id, %error, "inbox command claim failed");
                        return true;
                    }
                }
            }
            let PendingInputKind::UserInput { display_text, .. } = &item.kind else {
                unreachable!("session command parse requires user input")
            };
            self.broadcast_notification(
                devo_protocol::native::event::ServerNotification::QueueSessionCommandStarted {
                    session_id,
                    queue_item_id: item.id,
                    text: display_text.clone(),
                },
            )
            .await;
            match command {
                InboxSessionCommand::Compact(args) => {
                    let response = self
                        .start_manual_compaction_locked(
                            serde_json::Value::Null,
                            session_id,
                            handle,
                            Some(turn_id),
                            CompactionRunOptions {
                                custom_instructions: (!args.is_empty()).then(|| args.to_owned()),
                                ..Default::default()
                            },
                        )
                        .await;
                    let started = response.get("error").is_none();
                    if !started {
                        let message = response["error"]["message"]
                            .as_str()
                            .unwrap_or("Could not start queued compaction");
                        self.broadcast_notification(devo_protocol::native::event::ServerNotification::ContextCompactionFailed {
                        session_id,
                        trigger: Some(devo_protocol::native::item::CompactionTrigger::Manual),
                        message: message.into(),
                    }).await;
                    }
                    self.settle_inbox_session_command_locked(
                        session_id,
                        &reservation,
                        item.id,
                        started.then_some(turn_id),
                    )
                    .await;
                    if !started {
                        self.kick_command_successor(session_id);
                    }
                }
                InboxSessionCommand::Refine(args) => {
                    let target = match (
                        reservation.summary.agent_path.is_none(),
                        reservation.summary.session_dir.clone(),
                    ) {
                        (true, Some(dir)) => {
                            refine_params(session_id, args).map(|params| (dir, params))
                        }
                        _ => Err("Refinement requires a persistent root session"),
                    };
                    match target {
                        Ok((dir, params)) => self.spawn_queued_refinement(
                            session_id,
                            handle.clone(),
                            reservation,
                            item.id,
                            dir,
                            params,
                        ),
                        Err(error) => {
                            self.persist_applied_refinement(
                                session_id,
                                &AppliedRefine::failed(
                                    &PendingRefine::from_request(
                                        &SessionRefineRunParams {
                                            session_id,
                                            instructions: None,
                                            trajectory_item_ids: Vec::new(),
                                            global: false,
                                            rollback_id: None,
                                        },
                                        /*autonomous*/ false,
                                        /*trajectory_evidence*/ None,
                                    ),
                                    error.into(),
                                ),
                            )
                            .await;
                            self.settle_inbox_session_command_locked(
                                session_id,
                                &reservation,
                                item.id,
                                None,
                            )
                            .await;
                            self.kick_command_successor(session_id);
                        }
                    }
                }
            }
            true
        })
    }

    fn kick_command_successor(self: &Arc<Self>, session_id: SessionId) {
        let runtime = Arc::clone(self);
        tokio::spawn(async move { runtime.drain_queue_if_idle(session_id).await });
    }

    fn spawn_queued_refinement(
        self: &Arc<Self>,
        session_id: SessionId,
        handle: SessionHandle,
        reservation: super::session_actor::snapshots::TurnReservationSnapshot,
        item_id: devo_protocol::QueueItemId,
        dir: PathBuf,
        params: SessionRefineRunParams,
    ) {
        let runtime = Arc::clone(self);
        tokio::spawn(async move {
            let pending = PendingRefine::from_request(
                &params, /*autonomous*/ false, /*trajectory_evidence*/ None,
            );
            let prepared = if handle.collaboration_mode().await == Some(CollaborationMode::Plan) {
                Err("Exit Plan Mode before running queued refinement".into())
            } else {
                runtime.prepare_refine(session_id, &dir, &pending).await
            };
            let gate = handle.lock_state_change().await;
            let outcome = if runtime.runtime_active_turn_id(session_id).await.is_some()
                || handle
                    .turn_reservation_snapshot()
                    .await
                    .is_none_or(|snapshot| snapshot.active_turn.is_some())
                || runtime
                    .turn_recovery(session_id)
                    .await
                    .map_or(true, |recovery| recovery.is_some())
            {
                runtime
                    .hold_inbox_session_command_locked(session_id, &reservation, item_id)
                    .await;
                false
            } else {
                let prepared = if handle.collaboration_mode().await == Some(CollaborationMode::Plan)
                {
                    Err("Exit Plan Mode before running queued refinement".into())
                } else {
                    prepared
                };
                runtime
                    .commit_prepared_refine(session_id, &dir, pending, prepared)
                    .await;
                runtime
                    .settle_inbox_session_command_locked(session_id, &reservation, item_id, None)
                    .await
            };
            drop(gate);
            if outcome {
                runtime.drain_queue_if_idle(session_id).await;
            }
        });
    }

    async fn settle_inbox_session_command_locked(
        &self,
        session_id: SessionId,
        reservation: &super::session_actor::snapshots::TurnReservationSnapshot,
        item_id: devo_protocol::QueueItemId,
        turn_id: Option<TurnId>,
    ) -> bool {
        if !reservation.ephemeral
            && let Err(error) =
                self.deps
                    .db
                    .remove_pending_by_id(&session_id, QueueType::Steer, &item_id)
        {
            tracing::error!(%session_id, %error, "inbox command settlement failed");
            self.hold_inbox_session_command_locked(session_id, reservation, item_id)
                .await;
            return false;
        }
        reservation
            .pending_turn_queue
            .lock()
            .expect("pending queue mutex poisoned")
            .retain(|item| item.id != item_id);
        self.broadcast_queue_updated(session_id, QueueChange::Drained, item_id, turn_id)
            .await;
        true
    }

    async fn hold_inbox_session_command_locked(
        &self,
        session_id: SessionId,
        reservation: &super::session_actor::snapshots::TurnReservationSnapshot,
        item_id: devo_protocol::QueueItemId,
    ) {
        if let Some(item) = reservation
            .pending_turn_queue
            .lock()
            .expect("pending queue mutex poisoned")
            .iter_mut()
            .find(|item| item.id == item_id)
        {
            hold_for_review(item);
        }
        self.broadcast_queue_updated(session_id, QueueChange::Updated, item_id, None)
            .await;
    }
}
