//! Decode outbound agent-message receipts from the bundled Python skill.

use serde_json::{Value, json};

const MIME: &str = "application/vnd.agent-message+json";

pub(super) fn parse(data: &Value) -> Option<Value> {
    let receipt = data.get(MIME)?;
    if receipt.get("status").is_some_and(|status| status != "ok")
        || receipt.get("error").is_some_and(|error| !error.is_null())
    {
        return None;
    }
    let status = match receipt.get("deliveryStatus")?.as_str()? {
        "delivered" => "delivered",
        "accepted" | "queued" => "queued",
        _ => return None,
    };
    let id = receipt.get("queueItemId")?.as_str()?;
    let session_id = receipt.get("targetSessionId")?.as_str()?;
    let message = receipt.get("message")?.as_str()?;
    if id.trim().is_empty() || session_id.trim().is_empty() || message.trim().is_empty() {
        return None;
    }
    let mut sent = json!({
        "id": id,
        "message": message,
        "deliveryStatus": status,
        "target": {
            // Native addressing uses the same id for live and restored sessions.
            "activeSessionId": session_id,
            "sessionId": session_id,
        },
    });
    if let Some(role @ ("parent" | "sibling" | "child" | "self")) =
        receipt.get("receiverRole").and_then(Value::as_str)
    {
        sent["receiverRole"] = json!(role);
    }
    if let Some(name) = receipt.get("receiverName").and_then(Value::as_str)
        && !name.trim().is_empty()
    {
        sent["target"]["sessionName"] = json!(name);
    }
    Some(sent)
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn normalizes_a_queued_receipt_for_live_and_replayed_tool_results() {
        let data = json!({
            (MIME): {
                "status": "ok",
                "deliveryStatus": "queued",
                "queueItemId": "queue-1",
                "targetSessionId": "session-1",
                "receiverRole": "self",
                "receiverName": "Verifier",
                "message": "  Check the result.\nConsider the failure case.",
            },
            "text/plain": "Agent message queued",
        });
        assert_eq!(
            parse(&data),
            Some(json!({
                "id": "queue-1",
                "message": "  Check the result.\nConsider the failure case.",
                "deliveryStatus": "queued",
                "receiverRole": "self",
                "target": {
                    "activeSessionId": "session-1",
                    "sessionId": "session-1",
                    "sessionName": "Verifier",
                },
            }))
        );
    }

    #[test]
    fn ignores_failures_and_incomplete_receipts() {
        let good = json!({
            "deliveryStatus": "delivered",
            "queueItemId": "queue-1",
            "targetSessionId": "session-1",
            "message": "Check the result.",
        });
        for (field, value) in [
            ("deliveryStatus", json!("failed")),
            ("status", json!("error")),
            ("error", json!("session closed")),
            ("message", Value::Null),
            ("queueItemId", json!("")),
            ("targetSessionId", Value::Null),
        ] {
            let mut receipt = good.clone();
            receipt[field] = value;
            assert_eq!(parse(&json!({ (MIME): receipt })), None, "field {field}");
        }
    }
}
