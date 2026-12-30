//! Reconstruct only inputs that committed before the next durable prompt boundary.
use std::collections::{HashMap, HashSet};

use anyhow::{Context, ensure};
use devo_core::durable_execution::RecoveryInput;
use devo_core::{CanonicalHistory, CompactionSnapshotLine, Message, SessionState};
use devo_protocol::native::ids::{ItemId, TurnId};
use devo_protocol::native::item::{Item, UserMessageEntry};

use crate::persisted_native_item::PersistedTurnItem;
use crate::runtime::session_actor::SessionActorState;
use crate::runtime::{ServerRuntime, TurnInputMode};

/// Only directives accepted by older clients could lack a history item.
/// Ordinary Inbox deliveries already own exactly one committed history item.
pub(super) struct RecoveryInputs {
    pending: Vec<RecoveryInput>,
    unprojected_legacy: HashSet<ItemId>,
}

impl RecoveryInputs {
    pub(super) fn select(
        turn_id: TurnId,
        history: CanonicalHistory,
        incorporated_ids: &[ItemId],
        legacy: Vec<RecoveryInput>,
    ) -> anyhow::Result<Self> {
        let incorporated: HashSet<_> = incorporated_ids.iter().copied().collect();
        let mut pending = Vec::new();
        let mut unprojected_legacy = HashSet::new();
        let mut seen = HashSet::new();
        // These directives predate Inbox delivery evidence. Some versions
        // committed directives to the execution journal before projecting them.
        for input in legacy {
            if incorporated.contains(&input.item_id) || !seen.insert(input.item_id) {
                continue;
            }
            if !history.items.iter().any(|row| row.id == input.item_id) {
                unprojected_legacy.insert(input.item_id);
            }
            pending.push(input);
        }
        let mut missing_delivery = false;
        for (owner, delivery) in history.inbox_deliveries {
            if owner != turn_id {
                continue;
            }
            let id = delivery.input.item_id;
            ensure!(seen.insert(id), "duplicate committed delivery for {id}");
            if incorporated.contains(&id) {
                ensure!(
                    !missing_delivery,
                    "checkpoint skipped an earlier delivery before {id}"
                );
                continue;
            }
            missing_delivery = true;
            pending.push(delivery.input);
        }
        Ok(Self {
            pending,
            unprojected_legacy,
        })
    }

    pub(super) fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    fn restore_prompt(
        self,
        core: &mut SessionState,
        rows: &[PersistedTurnItem],
        snapshot: Option<&CompactionSnapshotLine>,
        checkpoint: Option<Vec<Message>>,
    ) -> TurnInputMode {
        let input_ids: Vec<_> = self.pending.iter().map(|input| input.item_id).collect();
        let mut prompt = match checkpoint {
            Some(messages) => messages,
            None if input_ids.is_empty() => {
                return TurnInputMode::Recovery {
                    input_start: core.prompt_source_messages().len(),
                    input_ids,
                };
            }
            None => {
                // On restart the display projection may already contain these
                // items. Build the base by identity, then append the exact
                // resolved payloads without reading media or running hooks again.
                let missing: HashSet<_> = input_ids.iter().copied().collect();
                let base: Vec<_> = rows
                    .iter()
                    .filter(|row| !missing.contains(&row.item_id))
                    .cloned()
                    .collect();
                snapshot
                    .and_then(|snapshot| {
                        crate::persistence::build_prompt_messages_from_snapshot(&base, snapshot)
                    })
                    .unwrap_or_else(|| {
                        let mut messages = Vec::new();
                        let mut tools = HashMap::new();
                        for row in base {
                            if crate::persistence::prompt_visible_persisted_turn_item(&row) {
                                crate::prompt_from_native_item::apply_prompt_native_item(
                                    &mut messages,
                                    &mut tools,
                                    row.item,
                                );
                            }
                        }
                        messages
                    })
            }
        };
        let input_start = prompt.len();
        for input in self.pending {
            prompt.extend(devo_core::resolved_user_input(
                &input.prompt_text,
                &input.prompt_messages,
                &input.prompt_images,
            ));
        }
        // Updating only the model-facing prompt avoids duplicating transcript
        // rows on repeated recovery attempts before the next checkpoint.
        core.set_prompt_messages(prompt);
        TurnInputMode::Recovery {
            input_start,
            input_ids,
        }
    }
}

impl ServerRuntime {
    pub(super) async fn install_recovery_inputs(
        &self,
        state: &mut SessionActorState,
        turn_id: TurnId,
        checkpoint: Option<Vec<Message>>,
        inputs: RecoveryInputs,
    ) -> anyhow::Result<TurnInputMode> {
        let session_id = state.session_id();
        for input in &inputs.pending {
            if inputs.unprojected_legacy.contains(&input.item_id) {
                let seq = self.allocate_item_sequence(&session_id).await;
                let item = Item::UserMessage {
                    origin: None,
                    client_user_message_id: Some(input.item_id.to_string()),
                    content: input.content.clone(),
                    entry: UserMessageEntry::Steer,
                };
                let before = {
                    let stream = state.stream.lock().await;
                    let inline = stream
                        .turn_inline
                        .as_ref()
                        .context("missing recovered turn state")?;
                    (
                        inline.transcript_leaf_id,
                        inline.leaf_epoch,
                        inline.history_items.len(),
                        inline.persisted_turn_items.len(),
                    )
                };
                if let Err(error) = self
                    .persist_item(
                        session_id,
                        turn_id,
                        input.item_id,
                        seq,
                        item.clone(),
                        /*started_at*/ None,
                    )
                    .await
                {
                    let mut stream = state.stream.lock().await;
                    if let Some(inline) = stream.turn_inline.as_mut()
                        && inline.transcript_leaf_id == Some(input.item_id)
                    {
                        inline.transcript_leaf_id = before.0;
                        inline.leaf_epoch = before.1;
                        inline.history_items.truncate(before.2);
                        inline.persisted_turn_items.truncate(before.3);
                    }
                    return Err(error);
                }
                self.emit_native_item_started(
                    session_id,
                    turn_id,
                    input.item_id,
                    Some(seq),
                    item.clone(),
                )
                .await;
                self.emit_native_item_completed(
                    session_id,
                    turn_id,
                    input.item_id,
                    Some(seq),
                    item,
                )
                .await;
            }
        }
        Ok(inputs.restore_prompt(
            &mut state.core,
            &state.persisted_turn_items,
            state.latest_compaction_snapshot.as_ref(),
            checkpoint,
        ))
    }
}

#[cfg(test)]
mod tests;
