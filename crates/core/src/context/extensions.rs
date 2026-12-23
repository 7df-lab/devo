use std::collections::BTreeSet;
use std::fmt::Write as _;

use crate::{ContentBlock, Message, SessionContext, SessionState};

pub(crate) const EXTENSION_UPDATES: &str = "<extension_updates>";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ExtensionCatalog {
    skills: BTreeSet<String>,
    python: BTreeSet<String>,
    mcp: BTreeSet<String>,
}

impl ExtensionCatalog {
    fn new(
        entries: Option<&[String]>,
        instructions: Option<&str>,
        python: &[String],
        mcp: &[String],
    ) -> Self {
        let skills = match entries {
            Some(entries) => entries
                .iter()
                .map(|entry| entry.trim_start_matches("- ").to_owned())
                .collect(),
            None => legacy_skill_entries(instructions.unwrap_or_default()),
        };
        Self {
            skills,
            python: python.iter().cloned().collect(),
            mcp: mcp.iter().cloned().collect(),
        }
    }

    pub(crate) fn append_updates(
        session: &mut SessionState,
        initial: &SessionContext,
        mcp_servers: Option<&[String]>,
    ) {
        let mut current = Self::new(
            session.config.available_skill_entries.as_deref(),
            session.config.available_skills_instructions.as_deref(),
            &session.config.installed_python_skills,
            mcp_servers.unwrap_or_default(),
        );
        if mcp_servers.is_none()
            && let Some(previous) = session.prompt_extensions.as_ref().or_else(|| {
                session
                    .latest_turn_context
                    .as_ref()?
                    .prompt_extensions
                    .as_ref()
            })
        {
            current.mcp.clone_from(&previous.mcp);
        }
        if session.prompt_extensions.as_ref() == Some(&current) {
            return;
        }
        // A history rewrite can keep only part of the previous delta chain.
        // Supersede retained entries with a snapshot at the new suffix.
        let reset = session.prompt_extensions.is_none()
            && session.prompt_source_messages().iter().any(|message| {
                message.content.iter().any(|block| {
                    matches!(block, ContentBlock::Text { text } if text.starts_with(EXTENSION_UPDATES))
                })
            });
        let baseline = Self::new(
            initial.available_skill_entries.as_deref(),
            initial.available_skills.as_deref(),
            &initial.installed_python_skills,
            &[],
        );
        let previous = session.prompt_extensions.as_ref().unwrap_or(&baseline);
        let mut body = String::new();
        for (label, before, after) in [
            ("Skills", &previous.skills, &current.skills),
            ("Python skill bindings", &previous.python, &current.python),
            ("MCP servers", &previous.mcp, &current.mcp),
        ] {
            if reset {
                let _ = writeln!(body, "{label} now available");
                if after.is_empty() {
                    body.push_str("- None\n");
                }
                for entry in after {
                    let _ = writeln!(body, "- {entry}");
                }
                continue;
            }
            for (action, entries) in [
                ("Removed from", before.difference(after)),
                ("Added to", after.difference(before)),
            ] {
                for entry in entries {
                    let _ = writeln!(body, "{action} {label}: {entry}");
                }
            }
        }
        if !body.is_empty() {
            session.push_message(Message::user(format!(
                "{EXTENSION_UPDATES}\nThe current Devo extension catalog supersedes earlier entries for the changes below. Discover configured MCP tools in Python with await mcp.list_tools(server). Inspect skills with import rlm.skill and await rlm.skill.list_skills().\n{body}</extension_updates>"
            )));
        }
        if let Some(context) = session.latest_turn_context.as_mut() {
            context.prompt_extensions = Some(current.clone());
        }
        session.prompt_extensions = Some(current);
    }
}

fn legacy_skill_entries(instructions: &str) -> BTreeSet<String> {
    // Rollouts written before catalog rows were stored have only the rendered block.
    instructions
        .lines()
        .skip_while(|line| !matches!(*line, "### Available skills" | "## Available skills"))
        .skip(1)
        .take_while(|line| {
            !matches!(
                *line,
                "### How to use skills" | "## How to use skills" | "</available_skills>"
            )
        })
        .filter_map(|line| line.strip_prefix("- ").map(str::to_owned))
        .collect()
}
