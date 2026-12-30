//! Single inbox admission serialization point. No await separates durable and live order.
use super::handlers::queue_steer::inbox_head_index;
use super::*;

impl ServerRuntime {
    pub(super) fn spawn_inbox_drain(self: &Arc<Self>, session_id: SessionId) {
        let runtime = Arc::clone(self);
        tokio::spawn(async move { runtime.drain_queue_if_idle(session_id).await });
    }

    /// Call under the state-change gate. Only a new human admission may wake a stopped FIFO.
    pub(super) fn persist_human_inbox_item(
        &self,
        handle: &session_actor::SessionHandle,
        reservation: &session_actor::snapshots::TurnReservationSnapshot,
        item: &devo_protocol::PendingInputItem,
        destination: InboxDestination,
    ) -> anyhow::Result<bool> {
        let session_id = reservation.summary.session_id();
        // A live follow-up must not forfeit recovery for a future failure.
        // A send during Stop's unwind does supersede that stopped attempt.
        let supersedes = match &reservation.active_turn {
            Some(turn) if self.background_input_suspended(session_id) => Some(turn.turn_id()),
            Some(_) => None,
            None => reservation
                .latest_turn
                .as_ref()
                .filter(|turn| {
                    turn.native.status != devo_protocol::native::turn::TurnStatus::Completed
                })
                .map(crate::turn::RuntimeTurn::turn_id),
        };
        let accepted = self.persist_inbox_item(
            reservation,
            item,
            crate::db::AdmissionEffect::Human { supersedes },
            destination,
        )?;
        if accepted {
            handle
                .human_admissions
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        Ok(accepted)
    }

    pub(super) fn persist_inbox_item(
        &self,
        reservation: &session_actor::snapshots::TurnReservationSnapshot,
        item: &devo_protocol::PendingInputItem,
        effect: crate::db::AdmissionEffect,
        destination: InboxDestination,
    ) -> anyhow::Result<bool> {
        let session_id = reservation.summary.session_id();
        let ephemeral = reservation.ephemeral;
        let inbox = &reservation.pending_turn_queue;
        let mut queue = inbox.lock().expect("pending queue mutex poisoned");
        let immediate = matches!(destination, InboxDestination::StartingTurn);
        if immediate && inbox_head_index(&queue).is_some() {
            return Ok(false);
        }
        if queue.iter().any(|existing| {
            existing.id == item.id
                || item
                    .host_message_origin()
                    .zip(existing.host_message_origin())
                    .is_some_and(|(a, b)| a.same_event(&b))
        }) {
            return Ok(false);
        }
        if ephemeral {
            let key = (session_id, item.admission_key());
            let mut receipts = self
                .ephemeral_inbox_receipts
                .lock()
                .expect("inbox receipts poisoned");
            if receipts.contains_key(&key)
                || self
                    .ephemeral_inbox_consumed
                    .lock()
                    .expect("consumption poisoned")
                    .contains(&key)
            {
                return Ok(false);
            }
            receipts.insert(key, item.id);
        } else if !self.deps.db.admit_with_effect(&session_id, item, effect)? {
            return Ok(false);
        }
        if !immediate {
            queue.push_back(item.clone());
        }
        if !immediate && !matches!(effect, crate::db::AdmissionEffect::Preserve) {
            self.resume_background_input(session_id);
        }
        Ok(true)
    }
}

#[derive(Clone, Copy)]
pub(super) enum InboxDestination {
    Waiting,
    StartingTurn,
}

impl ServerRuntime {
    /// Caller holds the admission gate. A Stop leaves the whole FIFO intact;
    /// a max-turn limit also leaves waiting input in place without claiming it.
    pub(super) async fn inbox_dispatch_suspended(&self, session_id: SessionId) -> bool {
        let Some(reservation) = self.session_turn_reservation_snapshot(session_id).await else {
            return true;
        };
        let reached = reservation.max_turns.is_some_and(|limit| {
            limit == 0
                || reservation
                    .active_turn
                    .as_ref()
                    .into_iter()
                    .chain(reservation.latest_turn.as_ref())
                    .any(|turn| turn.native.sequence >= limit)
        });
        let suspended = self.background_input_suspended(session_id);
        if !reached && !suspended {
            return false;
        }
        if let Some(parent) = reservation.summary.parent_session_id() {
            let queue = reservation
                .pending_turn_queue
                .lock()
                .expect("pending queue mutex poisoned");
            for item in queue.iter() {
                self.complete_background_work(
                    parent,
                    format!("agent:{session_id}:queued:{}", item.id),
                    String::new(),
                );
            }
        }
        true
    }
}
