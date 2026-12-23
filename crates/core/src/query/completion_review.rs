//! A separate prompt view for a one-shot review. The transcript remains intact.

use std::collections::HashSet;

use crate::{ContentBlock, Message, Role, SessionState};

pub(crate) struct ReviewSeed {
    instructions: &'static str,
    context: Vec<Message>,
    transcript_start: usize,
}

impl ReviewSeed {
    pub(super) fn capture(session: &SessionState, instructions: &'static str) -> Self {
        Self {
            instructions,
            context: session.prompt_source_messages().to_vec(),
            transcript_start: session.messages.len(),
        }
    }

    pub(super) fn start(mut self, session: &mut SessionState) {
        // Keep original scope, subsequent steering, and every failed call with its
        // result. Tool failures can contain denials or describe partial writes.
        // No heuristic based on localized error strings can classify them safely.
        let work = &session.messages[self.transcript_start..];
        let failed = work
            .iter()
            .flat_map(|message| &message.content)
            .filter_map(|block| match block {
                ContentBlock::ToolResult {
                    tool_use_id,
                    is_error: true,
                    ..
                } => Some(tool_use_id),
                _ => None,
            })
            .collect::<HashSet<_>>();
        for message in work {
            // Images attached to a result belong to the preceding call,
            // whereas images supplied in user steering remain in scope.
            let mut keep_image = message.role != Role::Assistant;
            let content: Vec<_> = message
                .content
                .iter()
                .filter(|block| match block {
                    ContentBlock::ToolUse { id, .. } => failed.contains(id),
                    ContentBlock::ToolResult { is_error, .. } => {
                        keep_image = *is_error;
                        *is_error
                    }
                    ContentBlock::Text { .. } => message.role != Role::Assistant,
                    ContentBlock::Image { .. } => keep_image,
                    ContentBlock::Reasoning { .. }
                    | ContentBlock::ProviderReasoning { .. }
                    | ContentBlock::HostedToolUse { .. } => false,
                })
                .cloned()
                .collect();
            if !content.is_empty() {
                self.context.push(Message {
                    role: message.role,
                    content,
                });
            }
        }
        session.set_prompt_messages(self.context);
        let instructions = self.instructions;
        session.push_message(Message::user(format!(
            "{instructions}\nEarlier work already ran in this workspace. The draft and successful calls are intentionally omitted. Prior changes, running jobs and external effects may persist. Inspect before acting. Never replay irreversible work, retry denied actions, or remove artifacts whose ownership is uncertain."
        )));
    }
}
