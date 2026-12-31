//! Normalization helpers for provider request messages.
//!
//! Some providers require tool results to appear immediately after the assistant
//! tool-use message that requested them. Devo can inject user-role context
//! messages between those records, so this pass groups the required tool results
//! first while preserving the remaining user content after them.

use std::collections::HashSet;
use std::collections::VecDeque;

use crate::RequestContent;
use crate::RequestMessage;
use crate::Role;

pub fn normalize_tool_result_messages(messages: &mut Vec<RequestMessage>) {
    let capacity = messages.len();
    let mut previous = VecDeque::from(std::mem::replace(messages, Vec::with_capacity(capacity)));
    while let Some(message) = previous.pop_front() {
        let message = reorder_user_tool_results(message);
        let Some(pending_tool_use_ids) = tool_use_ids(&message) else {
            messages.push(message);
            continue;
        };

        let tool_result_message =
            collect_tool_result_followup(&mut previous, &pending_tool_use_ids);
        messages.push(message);
        if let Some(tool_result_message) = tool_result_message {
            messages.push(tool_result_message);
        }
    }
}

fn tool_use_ids(message: &RequestMessage) -> Option<HashSet<&str>> {
    if message.role != Role::Assistant.as_str() {
        return None;
    }

    let mut ids = None::<HashSet<&str>>;
    for content in &message.content {
        match content {
            RequestContent::ToolUse { id, .. } => {
                ids.get_or_insert_with(|| HashSet::with_capacity(message.content.len()))
                    .insert(id.as_str());
            }
            RequestContent::Text { .. }
            | RequestContent::Reasoning { .. }
            | RequestContent::ProviderReasoning { .. }
            | RequestContent::HostedToolUse { .. }
            | RequestContent::ToolResult { .. }
            | RequestContent::Image { .. } => {}
        }
    }
    ids
}

fn collect_tool_result_followup(
    messages: &mut VecDeque<RequestMessage>,
    pending_tool_use_ids: &HashSet<&str>,
) -> Option<RequestMessage> {
    let mut found_ids = HashSet::with_capacity(pending_tool_use_ids.len());
    let mut consumed = 0;

    for message in messages.iter() {
        if message.role != Role::User.as_str() {
            break;
        }

        for content in &message.content {
            match content {
                RequestContent::ToolResult { tool_use_id, .. } => {
                    if pending_tool_use_ids.contains(tool_use_id.as_str()) {
                        found_ids.insert(tool_use_id.as_str());
                    }
                }
                RequestContent::Text { .. }
                | RequestContent::Reasoning { .. }
                | RequestContent::ProviderReasoning { .. }
                | RequestContent::HostedToolUse { .. }
                | RequestContent::ToolUse { .. }
                | RequestContent::Image { .. } => {}
            }
        }

        consumed += 1;
        if found_ids.len() == pending_tool_use_ids.len() {
            break;
        }
    }

    if consumed == 0 || found_ids.len() != pending_tool_use_ids.len() {
        return None;
    }

    let (tool_result_count, other_content_count) = messages
        .iter()
        .take(consumed)
        .flat_map(|message| &message.content)
        .fold((0, 0), |(tool_results, other_content), content| {
            if matches!(content, RequestContent::ToolResult { .. }) {
                (tool_results + 1, other_content)
            } else {
                (tool_results, other_content + 1)
            }
        });
    let mut tool_results = Vec::with_capacity(tool_result_count);
    let mut other_content = Vec::with_capacity(other_content_count);
    for _ in 0..consumed {
        let message = messages
            .pop_front()
            .expect("consumed count only includes queued messages");
        for content in message.content {
            match content {
                RequestContent::ToolResult { .. } => tool_results.push(content),
                RequestContent::Text { .. }
                | RequestContent::Reasoning { .. }
                | RequestContent::ProviderReasoning { .. }
                | RequestContent::HostedToolUse { .. }
                | RequestContent::ToolUse { .. }
                | RequestContent::Image { .. } => other_content.push(content),
            }
        }
    }

    tool_results.extend(other_content);
    Some(RequestMessage {
        role: Role::User.as_str().to_string(),
        content: tool_results,
    })
}

fn reorder_user_tool_results(mut message: RequestMessage) -> RequestMessage {
    if message.role != Role::User.as_str() {
        return message;
    }
    let tool_result_count = message
        .content
        .iter()
        .filter(|content| matches!(content, RequestContent::ToolResult { .. }))
        .count();
    if tool_result_count == 0 {
        return message;
    }

    let mut tool_results = Vec::with_capacity(tool_result_count);
    let mut other_content = Vec::with_capacity(message.content.len() - tool_result_count);
    for content in message.content {
        match content {
            RequestContent::ToolResult { .. } => tool_results.push(content),
            RequestContent::Text { .. }
            | RequestContent::Reasoning { .. }
            | RequestContent::ProviderReasoning { .. }
            | RequestContent::HostedToolUse { .. }
            | RequestContent::ToolUse { .. }
            | RequestContent::Image { .. } => other_content.push(content),
        }
    }
    tool_results.extend(other_content);
    message.content = tool_results;
    message
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use serde_json::json;

    use super::normalize_tool_result_messages;
    use crate::RequestContent;
    use crate::RequestMessage;
    use crate::Role;

    fn assert_normalizes(mut messages: Vec<RequestMessage>, expected: &[RequestMessage]) {
        normalize_tool_result_messages(&mut messages);
        assert_eq!(messages, expected);
        normalize_tool_result_messages(&mut messages);
        assert_eq!(messages, expected, "normalization must be idempotent");
    }

    fn assistant(content: Vec<RequestContent>) -> RequestMessage {
        RequestMessage {
            role: Role::Assistant.as_str().to_string(),
            content,
        }
    }

    fn user(content: Vec<RequestContent>) -> RequestMessage {
        RequestMessage {
            role: Role::User.as_str().to_string(),
            content,
        }
    }

    fn tool_use(id: &str) -> RequestContent {
        RequestContent::ToolUse {
            id: id.to_string(),
            name: "read".to_string(),
            input: json!({ "path": "Cargo.toml" }),
        }
    }

    fn tool_result(id: &str, content: &str) -> RequestContent {
        RequestContent::ToolResult {
            tool_use_id: id.to_string(),
            content: content.to_string(),
            is_error: None,
        }
    }

    fn text(content: &str) -> RequestContent {
        RequestContent::Text {
            text: content.to_string(),
        }
    }

    #[test]
    fn parallel_results_keep_arrival_order_across_message_boundaries() {
        let calls = assistant(vec![tool_use("call-1"), tool_use("call-2")]);
        let first = tool_result("call-1", "first");
        let second = tool_result("call-2", "second");
        let done = assistant(vec![text("done")]);
        for results in [[first.clone(), second.clone()], [second, first]] {
            let expected = [calls.clone(), user(results.to_vec()), done.clone()];
            assert_normalizes(
                vec![
                    calls.clone(),
                    user(vec![results[0].clone()]),
                    user(vec![results[1].clone()]),
                    done.clone(),
                ],
                &expected,
            );

            // All eight partitions of two context blocks interleaved with two results.
            let input = [
                text("before"),
                results[0].clone(),
                text("between"),
                results[1].clone(),
            ];
            let mut grouped = results.to_vec();
            grouped.extend([text("before"), text("between")]);
            let follow_up = user(vec![text("new request")]);
            let expected = [
                calls.clone(),
                user(grouped),
                follow_up.clone(),
                done.clone(),
            ];
            for cuts in 0..8 {
                let mut messages = vec![calls.clone(), user(Vec::new())];
                for (index, block) in input.iter().enumerate() {
                    if index > 0 && cuts & (1 << (index - 1)) != 0 {
                        messages.push(user(Vec::new()));
                    }
                    messages.last_mut().unwrap().content.push(block.clone());
                }
                messages.extend([follow_up.clone(), done.clone()]);
                assert_normalizes(messages, &expected);
            }
        }
    }

    #[test]
    fn a_result_precedes_user_context_in_the_same_or_a_separate_message() {
        let call = assistant(vec![tool_use("call-1")]);
        let result = tool_result("call-1", "ok");
        let done = assistant(vec![text("done")]);
        for context in [
            text("<context_changes>model changed</context_changes>"),
            text("result follows"),
        ] {
            let grouped = user(vec![result.clone(), context.clone()]);
            assert_normalizes(
                vec![
                    call.clone(),
                    user(vec![context.clone()]),
                    user(vec![result.clone()]),
                    done.clone(),
                ],
                &[call.clone(), grouped.clone(), done.clone()],
            );
            assert_normalizes(
                vec![call.clone(), user(vec![context, result.clone()])],
                &[call.clone(), grouped],
            );
        }
    }

    #[test]
    fn incomplete_results_never_pull_context_across_an_assistant_message() {
        let missing = vec![
            assistant(vec![tool_use("call-1")]),
            user(vec![text("follow up")]),
            assistant(vec![text("next")]),
        ];
        assert_normalizes(missing.clone(), &missing);
        for unexpected in ["call-1", "unrelated"] {
            let incomplete = vec![
                assistant(vec![tool_use("call-1"), tool_use("call-2")]),
                user(vec![text("follow up")]),
                user(vec![
                    tool_result("call-1", "first"),
                    tool_result(unexpected, "extra"),
                ]),
                assistant(vec![text("next")]),
                user(vec![tool_result("call-2", "late")]),
            ];
            assert_normalizes(incomplete.clone(), &incomplete);
        }
    }
}
