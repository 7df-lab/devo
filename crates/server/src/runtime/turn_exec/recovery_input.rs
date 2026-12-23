use anyhow::{Context, bail};
use devo_core::durable_execution::RecoveryInput;
use devo_protocol::native::ids::{ItemId, SessionId, TurnId};
use devo_protocol::native::item::{Item, UserInput, UserMessageEntry};

use crate::runtime::ServerRuntime;
use crate::runtime::handlers::queue::normalize_user_inputs;
use crate::runtime::session_actor::{SessionActorState, snapshots::TurnReservationSnapshot};

impl ServerRuntime {
    pub(super) async fn prepare_recovery_input(
        &self,
        session_id: SessionId,
        snapshot: &TurnReservationSnapshot,
        input: &[UserInput],
    ) -> anyhow::Result<RecoveryInput> {
        let content = normalize_user_inputs(input).map_err(anyhow::Error::msg)?;
        let resolved = snapshot
            .runtime_context
            .resolve_input_items(&content, Some(&snapshot.summary.cwd))?
            .context("Recovery input is empty.")?;
        let report = self
            .run_session_hook(
                session_id,
                devo_core::HookEvent::UserPromptSubmit,
                serde_json::Map::from_iter([(
                    "prompt".into(),
                    serde_json::Value::String(resolved.prompt_text.clone()),
                )]),
            )
            .await;
        if let Some(reason) = report.first_blocking_reason() {
            bail!("Recovery input blocked by hook: {reason}");
        }
        Ok(RecoveryInput {
            item_id: ItemId::new(),
            content,
            prompt_text: resolved.prompt_text,
            prompt_messages: resolved.prompt_messages,
            prompt_images: resolved.images,
        })
    }

    pub(super) async fn install_recovery_inputs(
        &self,
        state: &mut SessionActorState,
        turn_id: TurnId,
        restored_checkpoint: bool,
        inputs: Vec<RecoveryInput>,
    ) -> anyhow::Result<Vec<ItemId>> {
        let session_id = state.session_id();
        let mut appended = Vec::new();
        for input in inputs {
            let already_projected = state
                .persisted_turn_items
                .iter()
                .any(|item| item.item_id == input.item_id);
            if !already_projected {
                let seq = self.allocate_item_sequence(&session_id).await;
                let item = Item::UserMessage {
                    origin: None,
                    client_user_message_id: Some(input.item_id.to_string()),
                    content: input.content,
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
            // A restored checkpoint excludes journaled directives that have
            // not reached a model boundary yet. With no checkpoint, replay
            // already derives the prompt from any projected user item.
            if restored_checkpoint || !already_projected {
                appended.push(input.item_id);
                super::query::push_resolved_user_input(
                    &mut state.core,
                    &input.prompt_text,
                    &input.prompt_messages,
                    &input.prompt_images,
                );
            }
        }
        Ok(appended)
    }
}
