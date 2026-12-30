use super::session_interactive::ControlReply;
use super::*;
use devo_protocol::native::event::ControlRequestKind;
use devo_protocol::native::item::{Item, ItemState};
use devo_protocol::native::wire_projector::typed_item_envelope;

impl ServerRuntime {
    pub(super) async fn request_user_input_for_tool(
        self: &Arc<Self>,
        session_id: SessionId,
        turn_id: TurnId,
        args: RequestUserInputArgs,
    ) -> Result<RequestUserInputResponse, ToolCallError> {
        if self.session(session_id).await.is_none() {
            return Err(ToolCallError::ExecutionFailed(
                "session does not exist".into(),
            ));
        }
        let host = self.permission_host_session_id(session_id).await;
        let lifetime = self
            .active_turns
            .interaction_owner(session_id, turn_id)
            .await
            .map_err(ToolCallError::ExecutionFailed)?
            .child_token();
        let _guard = lifetime.clone().drop_guard();
        let item_id = devo_protocol::native::ids::ItemId::new();
        let request_id = item_id.to_string();
        let seq = self.allocate_item_sequence(&session_id).await;
        let mut item = Item::UserInputRequest {
            request_id: request_id.clone(),
            target_item_id: None,
            questions: super::interaction_items::native_questions(&args.questions),
            answers: None,
        };
        let envelope = typed_item_envelope(
            session_id,
            turn_id,
            item_id,
            seq,
            &item,
            ItemState::Waiting,
            Utc::now(),
            /*created_at*/ None,
        );
        let mut replies = self
            .register_control(
                host,
                ControlRequestKind::UserInput,
                envelope,
                lifetime.clone(),
            )
            .await
            .map_err(ToolCallError::ExecutionFailed)?;
        let owner_connection_id = self.active_turns.active_connection_id(host).await;
        let (ready, enqueued) = oneshot::channel();
        let params = serde_json::to_value(&item).expect("serialize user-input control");
        let direct = self.request_user_input_from_native_controllers(
            host,
            owner_connection_id,
            super::control_requests::UserInputControllerRequest { params, ready },
            lifetime.clone(),
        );
        // Losing every current transport leaves the original tool listening
        // for a newly attached controller. Only the tool consumes the answer.
        let wait = async {
            tokio::select! {
                biased;
                _ = lifetime.cancelled() => None,
                Ok(response) = direct => Some(response),
                reply = replies.recv() => match reply {
                    Some(ControlReply::UserInput(answer)) => Some(answer),
                    Some(ControlReply::Approval(..)) | None => None,
                }
            }
        };
        let publish = async {
            if matches!(enqueued.await, Ok(Ok(()))) && !lifetime.is_cancelled() {
                self.broadcast_notification(
                    devo_protocol::native::event::ServerNotification::RequestUserInput {
                        request: devo_protocol::native::event::RequestUserInputNotification {
                            request_id: request_id.clone(),
                            request_kind: "item_tool_request_user_input".to_string(),
                            session_id,
                            turn_id: Some(turn_id),
                            item_id: Some(item_id),
                        },
                        questions: args.questions,
                    },
                )
                .await;
            }
        };
        let (response, ()) = tokio::join!(wait, publish);
        let Some(answer) = response else {
            let _ = self.finish_control(&request_id, /*response*/ None).await;
            return Err(ToolCallError::ExecutionFailed(
                "question interrupted".into(),
            ));
        };
        if let Item::UserInputRequest { answers, .. } = &mut item {
            *answers = Some(serde_json::to_value(&answer).expect("serialize user-input response"));
        }
        self.finish_control(&request_id, Some(item))
            .await
            .map_err(ToolCallError::ExecutionFailed)?;
        Ok(answer)
    }
}
