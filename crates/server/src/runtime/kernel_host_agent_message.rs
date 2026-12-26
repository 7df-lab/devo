//! Kernel `host_request("agent_message.send")` — nuclear-family messaging.

use std::sync::Arc;

use chrono::Utc;
use serde_json::json;

use super::ServerRuntime;
use super::agents::family::matching_family_agents;
use devo_protocol::native::ids::SessionId;

impl ServerRuntime {
    /// Kernel `host_request("agent_message.send")`.
    ///
    /// Reach is limited to self and the nuclear family (parent / sibling / child).
    /// `target: "all"` broadcasts to every family member except self.
    /// Every family message is admitted to the destination's ordered inbox.
    /// Acceptance does not imply that the model has consumed the message.
    pub(crate) async fn host_agent_message_send(
        self: &Arc<Self>,
        from_session_id: &str,
        params: &serde_json::Value,
    ) -> serde_json::Value {
        let from_sid = SessionId::from_string(from_session_id.to_owned());
        let broadcast = params
            .get("target")
            .and_then(|v| v.as_str())
            .is_some_and(|t| t.eq_ignore_ascii_case("all"));
        let message = params
            .get("message")
            .or_else(|| params.get("text"))
            .or_else(|| params.get("content"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if message.is_empty() {
            return json!({
                "status": "error",
                "error": "agent_message.send requires message"
            });
        }

        let delivery_mode = params.get("delivery_mode");
        if broadcast {
            if delivery_mode.is_some() {
                return json!({"status": "error", "error": "broadcast messages use follow-up delivery"});
            }
            let family = match self.observe_family_summaries(from_sid).await {
                Ok(family) => family,
                Err(error) => return json!({"status": "error", "error": error}),
            };
            let mut receipts = Vec::new();
            for agent in family {
                let relationship = agent
                    .get("relationship")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if relationship == "self" {
                    continue;
                }
                let Some(to_sid) = agent
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .map(|s| SessionId::from_string(s.to_owned()))
                else {
                    continue;
                };
                let name = agent
                    .get("sessionName")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                match self
                    .deliver_family_agent_message(
                        from_sid,
                        to_sid,
                        relationship,
                        &message,
                        devo_protocol::native::host_message::HostMessageDelivery::FollowUp,
                    )
                    .await
                {
                    Ok(mut receipt) => {
                        if let Some(obj) = receipt.as_object_mut() {
                            obj.insert("receiverRole".into(), relationship.into());
                            if let Some(name) = name {
                                obj.insert("receiverName".into(), name.into());
                            }
                            obj.insert("targetSessionId".into(), to_sid.to_string().into());
                        }
                        receipts.push(receipt);
                    }
                    Err(err) => {
                        receipts.push(json!({
                            "targetSessionId": to_sid.to_string(),
                            "receiverRole": relationship,
                            "receiverName": name,
                            "error": err,
                        }));
                    }
                }
            }
            super::kernel_host::push_bash_notice(
                from_session_id,
                json!({
                    "kind": "agent_message",
                    "params": params,
                }),
            );
            return json!({
                "status": "ok",
                "receipts": receipts,
            });
        }

        let role = params
            .get("receiver_role")
            .or_else(|| params.get("role"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_ascii_lowercase());
        let Some(role) = role else {
            return json!({
                "status": "error",
                "error": "agent_message.send requires receiver_role (parent|sibling|child|self) or target=\"all\""
            });
        };
        use devo_protocol::native::host_message::HostMessageDelivery;
        let delivery = match (role.as_str(), delivery_mode) {
            ("parent", Some(serde_json::Value::String(mode))) if mode == "steer" => {
                HostMessageDelivery::Steer
            }
            (_, None) => HostMessageDelivery::FollowUp,
            _ => {
                return json!({"status": "error", "error": "delivery_mode='steer' is available for parent messages"});
            }
        };
        let receiver_name = params
            .get("receiver_name")
            .or_else(|| params.get("target"))
            .or_else(|| params.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        match role.as_str() {
            "parent" | "self" => {
                if receiver_name.is_some() {
                    return json!({
                        "status": "error",
                        "error": "receiver_name must be omitted for parent or self messages"
                    });
                }
                match self
                    .deliver_family_agent_message(
                        from_sid,
                        from_sid,
                        role.as_str(),
                        &message,
                        delivery,
                    )
                    .await
                {
                    Ok(receipt) => {
                        super::kernel_host::push_bash_notice(
                            from_session_id,
                            json!({
                                "kind": "agent_message",
                                "params": params,
                            }),
                        );
                        receipt
                    }
                    Err(err) => json!({
                        "status": "error",
                        "error": err,
                    }),
                }
            }
            "sibling" | "child" => {
                let Some(ref name) = receiver_name else {
                    return json!({
                        "status": "error",
                        "error": format!(
                            "agent_message.send to {role} requires receiver_name"
                        )
                    });
                };
                let family = match self.observe_family_summaries(from_sid).await {
                    Ok(family) => family,
                    Err(error) => return json!({"status": "error", "error": error}),
                };
                let matched = matching_family_agents(
                    family
                        .into_iter()
                        .filter(|agent| agent["relationship"] == role),
                    name,
                );
                if matched.len() != 1 {
                    return json!({
                        "status": "error",
                        "error": format!(
                            "agent_message.send: expected exactly one {role} matching '{name}', found {}",
                            matched.len()
                        ),
                    });
                }
                let Some(to_sid) = matched[0]
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .map(|s| SessionId::from_string(s.to_owned()))
                else {
                    return json!({
                        "status": "error",
                        "error": "agent_message.send: matched agent missing sessionId"
                    });
                };
                match self
                    .deliver_family_agent_message(
                        from_sid,
                        to_sid,
                        role.as_str(),
                        &message,
                        delivery,
                    )
                    .await
                {
                    Ok(mut receipt) => {
                        if let Some(obj) = receipt.as_object_mut() {
                            obj.insert("receiverRole".into(), role.clone().into());
                            let resolved_name = matched[0]["sessionName"]
                                .as_str()
                                .filter(|name| !name.trim().is_empty())
                                .unwrap_or(name);
                            obj.insert("receiverName".into(), resolved_name.into());
                            obj.insert("targetSessionId".into(), to_sid.to_string().into());
                        }
                        super::kernel_host::push_bash_notice(
                            from_session_id,
                            json!({
                                "kind": "agent_message",
                                "params": params,
                            }),
                        );
                        receipt
                    }
                    Err(err) => json!({
                        "status": "error",
                        "error": err,
                    }),
                }
            }
            other => json!({
                "status": "error",
                "error": format!(
                    "receiver_role must be parent|sibling|child|self, got '{other}'"
                )
            }),
        }
    }

    /// Deliver one nuclear-family message. For `role == "parent"`, `to_session_id`
    /// is ignored and the sender's parent is resolved.
    async fn deliver_family_agent_message(
        self: &Arc<Self>,
        from_session_id: SessionId,
        to_session_id: SessionId,
        role: &str,
        message: &str,
        delivery: devo_protocol::native::host_message::HostMessageDelivery,
    ) -> Result<serde_json::Value, String> {
        let target = if role == "parent" {
            self.restore_family_parent(from_session_id)
                .await?
                .ok_or_else(|| {
                    "agent_message.send to parent: no parent for this session".to_string()
                })?
        } else {
            to_session_id
        };
        let metadata = if role == "child" {
            Some(super::subagent_usage_owner_pending_metadata(
                from_session_id,
                self.active_turn_id_for_session(from_session_id).await,
            ))
        } else {
            None
        };
        let event_id = uuid::Uuid::new_v4().to_string();
        let message = if role == "self"
            || delivery == devo_protocol::native::host_message::HostMessageDelivery::Steer
        {
            super::host_messages::HostMessage::agent_steer(
                from_session_id,
                event_id,
                message.to_string(),
            )
        } else {
            super::host_messages::HostMessage::agent(from_session_id, event_id, message.to_string())
        };
        let accepted = self
            .deliver_host_message(target, message, metadata)
            .await
            .map_err(|error| error.to_string())?;
        let mut receipt = json!({
            "status": "ok",
            "delivered": true,
            "deliveryStatus": "queued",
            "queued": true,
            "queuedAt": Utc::now().to_rfc3339(),
            "taskId": target.to_string(),
            "receiverRole": role,
            "targetSessionId": target.to_string(),
            "queueItemId": accepted.queue_item_id.to_string(),
        });
        if role == "parent" {
            receipt["parentSessionId"] = target.to_string().into();
        }
        if matches!(role, "parent" | "self")
            && let Some(session) = self.session(target).await
            && let Some(summary) = session.summary().await
            && let Some(name) = summary.agent_message_label()
        {
            receipt["receiverName"] = name.into();
        }
        Ok(receipt)
    }
}
