use std::env;
use std::fmt::Write as _;
use std::path::Path;
use std::path::PathBuf;

use serde::Deserialize;
use serde::Serialize;

use devo_protocol::CollaborationMode;
use devo_protocol::Message;
use devo_protocol::Model;
use devo_protocol::ReasoningEffort;
use devo_protocol::native::item::UserInput;

use crate::SessionState;
use crate::TurnConfig;
use crate::context::AgentsMdDiff;
use crate::context::AgentsMdManager;
use crate::context::AgentsMdSnapshot;
use crate::context::ContextChangesFragment;
use crate::context::ContextualUserFragment;
use crate::context::MetadataContextChange;
use crate::context::user_instructions::UserInstructions;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Persona {
    #[default]
    Default,
}

impl Persona {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Default => "default",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SystemPromptMode {
    #[default]
    CodingAgent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvironmentContext {
    pub cwd: PathBuf,
    pub shell: String,
    pub current_date: String,
    pub timezone: String,
}

impl EnvironmentContext {
    pub fn capture(cwd: &Path) -> Self {
        Self {
            cwd: cwd.to_path_buf(),
            shell: shell_basename(),
            current_date: chrono::Local::now().format("%Y-%m-%d").to_string(),
            timezone: iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".to_string()),
        }
    }
}

impl ContextualUserFragment for EnvironmentContext {
    const ROLE: &'static str = "user";
    const START_MARKER: &'static str = "<environment_context>";
    const END_MARKER: &'static str = "</environment_context>";

    fn body(&self) -> String {
        format!(
            "\n  <cwd>{}</cwd>\n  <shell>{}</shell>\n  <current_date>{}</current_date>\n  <timezone>{}</timezone>\n",
            self.cwd.display(),
            self.shell,
            self.current_date,
            self.timezone,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LanguageContext {
    pub language_preference: String,
}

impl Default for LanguageContext {
    fn default() -> Self {
        Self {
            language_preference: crate::rlm_prompts::LANGUAGE_PREFERENCE_PROMPT.to_string(),
        }
    }
}

impl ContextualUserFragment for LanguageContext {
    const ROLE: &'static str = "user";
    const START_MARKER: &'static str = "<language_preference>";
    const END_MARKER: &'static str = "</language_preference>";

    fn body(&self) -> String {
        self.language_preference.clone()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionContext {
    pub base_instructions: String,
    #[serde(default)]
    pub available_skills: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_skill_entries: Option<Vec<String>>,
    #[serde(default)]
    pub installed_python_skills: Vec<String>,
    pub workspace_instructions: Option<String>,
    pub locked_agents_snapshot: Option<AgentsMdSnapshot>,
    pub environment: EnvironmentContext,
    #[serde(default)]
    pub language: LanguageContext,
    pub persona: Persona,
    pub model: Model,
    pub reasoning_effort_selection: Option<String>,
    pub reasoning_effort: Option<ReasoningEffort>,
    #[serde(default)]
    pub system_prompt_mode: SystemPromptMode,
}

impl SessionContext {
    pub fn capture(
        model: &Model,
        reasoning_effort_selection: Option<&str>,
        cwd: &Path,
        locked_agents_snapshot: Option<AgentsMdSnapshot>,
        available_skills: Option<String>,
        available_skill_entries: Option<Vec<String>>,
    ) -> Self {
        let normalized_reasoning_effort_selection =
            model.normalize_reasoning_effort_selection(reasoning_effort_selection);
        let resolved = model
            .resolve_reasoning_effort_selection(normalized_reasoning_effort_selection.as_deref());
        let workspace_instructions = locked_agents_snapshot
            .as_ref()
            .map(|snapshot| snapshot.rendered_instructions.clone());
        Self {
            base_instructions: model.base_instructions.clone(),
            available_skills,
            available_skill_entries,
            installed_python_skills: Vec::new(),
            workspace_instructions,
            locked_agents_snapshot,
            environment: EnvironmentContext::capture(cwd),
            language: LanguageContext::default(),
            persona: Persona::Default,
            model: model.clone(),
            reasoning_effort_selection: normalized_reasoning_effort_selection,
            reasoning_effort: resolved.effective_reasoning_effort,
            system_prompt_mode: SystemPromptMode::CodingAgent,
        }
    }

    pub fn build_system_prompt(&self, collaboration_mode: CollaborationMode) -> String {
        self.build_system_prompt_for_agent(collaboration_mode, &crate::AgentPromptIdentity::Root)
    }

    /// Build the shared system contract for the host's current agent identity.
    pub fn build_system_prompt_for_agent(
        &self,
        collaboration_mode: CollaborationMode,
        identity: &crate::AgentPromptIdentity,
    ) -> String {
        // Product / RLM path: REPL doctrine (cwd + skills already in
        // the RLM base). Append only the active collaboration-mode instructions
        // to limit prompt tokens. Environment, workspace instructions, and
        // available_skills stay on the user-prefix path via `prefix_user_inputs`.
        let cwd = self
            .environment
            .cwd
            .display()
            .to_string()
            .replace('\\', "/");
        let mut base = match identity {
            crate::AgentPromptIdentity::Headless => {
                let language = crate::rlm_prompts::LANGUAGE_PREFERENCE_PROMPT;
                let instructions = include_str!("../../prompts/rlm/headless.md").trim();
                format!("{instructions}\n\n{language}\nWorking directory: {cwd}")
            }
            crate::AgentPromptIdentity::Root | crate::AgentPromptIdentity::Child { .. } => {
                let mut options = if let crate::AgentPromptIdentity::Child { depth, parent } =
                    identity
                {
                    crate::RlmPromptOptions::child(cwd, "not persisted", (*depth).max(1), parent)
                } else {
                    crate::RlmPromptOptions::root(cwd, "not persisted")
                };
                options.installed_skills = self.installed_python_skills.clone();
                crate::build_rlm_base_prompt(&options)
            }
        };
        // Allow catalog/custom model instructions as additional guidance only
        // when they differ from the legacy static default (avoid double doctrine).
        let catalog = self.base_instructions.trim();
        if !catalog.is_empty() && catalog != crate::default_base_instructions().trim() {
            base.push_str("\n\n# Additional Guidance\n\n");
            base.push_str(catalog);
        }
        let mode_prompt =
            crate::collaboration_mode_prompts::mode_introductions_prompt(collaboration_mode);
        if !mode_prompt.trim().is_empty() {
            base.push_str("\n\n");
            base.push_str(mode_prompt.trim());
        }
        base
    }

    pub fn prefix_user_inputs(&self) -> Vec<UserInput> {
        let mut inputs = Vec::new();
        if let Some(text) = self
            .available_skills
            .as_ref()
            .filter(|text| !text.trim().is_empty())
        {
            inputs.push(UserInput::Text {
                text: text.trim().to_string(),
            });
        }
        if let Some(text) = self
            .workspace_instructions
            .as_ref()
            .filter(|text| !text.trim().is_empty())
        {
            inputs.push(UserInput::Text {
                text: UserInstructions {
                    directory: self.environment.cwd.display().to_string(),
                    text: text.clone(),
                }
                .render(),
            });
        }
        inputs.push(UserInput::Text {
            text: self.environment.render(),
        });
        inputs.push(UserInput::Text {
            text: self.language.render(),
        });
        inputs
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TurnContext {
    pub environment: EnvironmentContext,
    pub persona: Persona,
    pub model: Model,
    pub reasoning_effort_selection: Option<String>,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub observed_agents_snapshot: Option<AgentsMdSnapshot>,
    /// Bindings advertised in the locked system prompt, captured when the first kernel starts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompt_python_skills: Vec<String>,
    /// Catalog delivered by the latest model request in this turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_extensions: Option<super::extensions::ExtensionCatalog>,
    /// Associates a durable prompt checkpoint with its transcript path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_checkpoint_anchor: Option<PromptCheckpointAnchor>,
    #[serde(default)]
    pub collaboration_mode: CollaborationMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptCheckpointAnchor {
    pub leaf_id: Option<devo_protocol::native::ids::ItemId>,
    pub leaf_epoch: u64,
    pub compaction_summary_id: Option<crate::ItemId>,
}

impl TurnContext {
    pub fn capture(
        session: &SessionState,
        turn_config: &TurnConfig,
        observed_agents_snapshot: Option<AgentsMdSnapshot>,
    ) -> Self {
        let model = &turn_config.model;
        let reasoning_effort_selection = turn_config.reasoning_effort_selection.as_deref();
        let cwd = &session.cwd;
        let collaboration_mode = session.collaboration_mode;
        let normalized_reasoning_effort_selection =
            model.normalize_reasoning_effort_selection(reasoning_effort_selection);
        let resolved = model
            .resolve_reasoning_effort_selection(normalized_reasoning_effort_selection.as_deref());
        Self {
            environment: EnvironmentContext::capture(cwd),
            persona: Persona::Default,
            model: model.clone(),
            reasoning_effort_selection: normalized_reasoning_effort_selection,
            reasoning_effort: resolved.effective_reasoning_effort,
            observed_agents_snapshot,
            prompt_python_skills: session
                .session_context
                .as_ref()
                .map(|context| context.installed_python_skills.clone())
                .unwrap_or_default(),
            prompt_extensions: session.prompt_extensions.clone(),
            prompt_checkpoint_anchor: None,
            collaboration_mode,
        }
    }

    /// Returns a context-changes fragment when there is something to communicate.
    ///
    /// The first turn (no previous context) always emits a fragment with the current
    /// collaboration mode. Later turns emit a fragment only when collaboration mode
    /// or other turn metadata actually changed.
    pub fn context_changes_since(
        &self,
        previous: Option<&TurnContext>,
    ) -> Option<ContextChangesFragment> {
        let mut metadata = Vec::new();
        let mut previous_collaboration_mode = None;
        let mut collaboration_mode_note = None;

        let Some(previous) = previous else {
            return Some(ContextChangesFragment::new(
                self.collaboration_mode,
                previous_collaboration_mode,
                collaboration_mode_note,
                metadata,
            ));
        };

        if self.environment.cwd != previous.environment.cwd {
            metadata.push(MetadataContextChange::new(
                "cwd",
                previous.environment.cwd.display().to_string(),
                self.environment.cwd.display().to_string(),
            ));
        }
        if self.environment.shell != previous.environment.shell {
            metadata.push(MetadataContextChange::new(
                "shell",
                previous.environment.shell.clone(),
                self.environment.shell.clone(),
            ));
        }
        if self.environment.current_date != previous.environment.current_date {
            metadata.push(MetadataContextChange::new(
                "current_date",
                previous.environment.current_date.clone(),
                self.environment.current_date.clone(),
            ));
        }
        if self.environment.timezone != previous.environment.timezone {
            metadata.push(MetadataContextChange::new(
                "timezone",
                previous.environment.timezone.clone(),
                self.environment.timezone.clone(),
            ));
        }
        if self.persona != previous.persona {
            metadata.push(MetadataContextChange::new(
                "persona",
                previous.persona.as_str().to_string(),
                self.persona.as_str().to_string(),
            ));
        }
        if self.model.slug != previous.model.slug {
            metadata.push(MetadataContextChange::new(
                "model",
                previous.model.slug.clone(),
                self.model.slug.clone(),
            ));
        }
        if self.reasoning_effort_selection != previous.reasoning_effort_selection {
            metadata.push(MetadataContextChange::new(
                "reasoning_effort_selection",
                format!("{:?}", previous.reasoning_effort_selection),
                format!("{:?}", self.reasoning_effort_selection),
            ));
        }
        if self.reasoning_effort != previous.reasoning_effort {
            metadata.push(MetadataContextChange::new(
                "reasoning_effort",
                format!("{:?}", previous.reasoning_effort),
                format!("{:?}", self.reasoning_effort),
            ));
        }
        if self.collaboration_mode != previous.collaboration_mode {
            previous_collaboration_mode = Some(previous.collaboration_mode);
            collaboration_mode_note = Some(
                "any previous instructions for other modes (e.g. Plan mode) are no longer active."
                    .to_string(),
            );
        }
        let fragment = ContextChangesFragment::new(
            self.collaboration_mode,
            previous_collaboration_mode,
            collaboration_mode_note,
            metadata,
        );
        fragment.has_changes().then_some(fragment)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentsMdDiffFragment {
    diff: AgentsMdDiff,
}

impl AgentsMdDiffFragment {
    pub fn new(diff: AgentsMdDiff) -> Self {
        Self { diff }
    }

    pub fn to_message(&self) -> Message {
        Message::user(self.render())
    }
}

impl ContextualUserFragment for AgentsMdDiffFragment {
    const ROLE: &'static str = "user";
    const START_MARKER: &'static str = "<user_instructions_updates>";
    const END_MARKER: &'static str = "</user_instructions_updates>";

    fn body(&self) -> String {
        let mut body = String::from("\n");
        let mut has_line = false;
        for path in &self.diff.added {
            if has_line {
                body.push('\n');
            }
            let _ = write!(body, "added: {}", path.display());
            has_line = true;
        }
        for path in &self.diff.removed {
            if has_line {
                body.push('\n');
            }
            let _ = write!(body, "removed: {}", path.display());
            has_line = true;
        }
        for path in &self.diff.changed {
            if has_line {
                body.push('\n');
            }
            let _ = write!(body, "changed: {}", path.display());
            has_line = true;
        }
        body.push('\n');
        body
    }
}

pub fn load_workspace_instructions(
    cwd: &Path,
    manager: &AgentsMdManager,
) -> Option<AgentsMdSnapshot> {
    manager.load(cwd)
}

fn default_shell_name() -> String {
    #[cfg(target_os = "windows")]
    {
        return default_shell_windows();
    }

    #[cfg(target_os = "android")]
    {
        return default_shell_android();
    }

    #[cfg(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    {
        return default_shell_unix();
    }

    #[allow(unreachable_code)]
    "sh".to_string()
}

#[cfg(target_os = "windows")]
fn default_shell_windows() -> String {
    if let Some(shell) = env::var_os("COMSPEC")
        && !shell.is_empty()
    {
        return shell.to_string_lossy().into_owned();
    }

    "cmd.exe".to_string()
}

#[cfg(target_os = "android")]
fn default_shell_android() -> String {
    if let Some(shell) = env::var_os("SHELL")
        && !shell.is_empty()
    {
        return shell.to_string_lossy().into_owned();
    }

    "/system/bin/sh".to_string()
}

#[cfg(any(
    target_os = "linux",
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
fn default_shell_unix() -> String {
    if let Some(shell) = env::var_os("SHELL")
        && !shell.is_empty()
    {
        return shell.to_string_lossy().into_owned();
    }

    "/bin/sh".to_string()
}

fn shell_basename() -> String {
    let shell = default_shell_name();

    Path::new(&shell)
        .file_name()
        .and_then(|name| name.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or(shell.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::path::PathBuf;

    use devo_protocol::native::item::UserInput;
    use pretty_assertions::assert_eq;

    use super::AgentsMdDiffFragment;
    use super::EnvironmentContext;
    use super::LanguageContext;
    use super::SessionContext;
    use super::TurnContext;
    use crate::AgentsMdDiff;
    use crate::AgentsMdSnapshot;
    use crate::ContextualUserFragment;
    use crate::Model;
    use crate::ReasoningCapability;
    use crate::ReasoningEffort;
    use crate::context::user_instructions::UserInstructions;

    #[test]
    fn session_context_prefix_contains_locked_environment() {
        let context = SessionContext::capture(
            &Model {
                base_instructions: "base".into(),
                ..Model::default()
            },
            Some("enabled"),
            Path::new("/tmp/project"),
            Some(AgentsMdSnapshot {
                cwd: PathBuf::from("/tmp/project"),
                project_root: PathBuf::from("/tmp"),
                documents: Vec::new(),
                rendered_instructions: "workspace".into(),
            }),
            Some("<available_skills>skills</available_skills>".to_string()),
            /*available_skill_entries*/ None,
        );

        let prefix = context.prefix_user_inputs();
        assert_eq!(
            prefix,
            vec![
                UserInput::Text {
                    text: "<available_skills>skills</available_skills>".to_string(),
                },
                UserInput::Text {
                    text: UserInstructions {
                        directory: "/tmp/project".to_string(),
                        text: "workspace".to_string(),
                    }
                    .render(),
                },
                UserInput::Text {
                    text: context.environment.render(),
                },
                UserInput::Text {
                    text: context.language.render(),
                },
            ]
        );
    }

    #[test]
    fn language_context_renders_language_preference() {
        let context = LanguageContext::default();

        assert_eq!(
            context.render(),
            format!(
                "<language_preference>{}</language_preference>",
                crate::rlm_prompts::LANGUAGE_PREFERENCE_PROMPT
            )
        );
    }

    #[test]
    fn execution_context_fragments_match_their_markers() {
        let environment = EnvironmentContext {
            cwd: PathBuf::from("/tmp/project"),
            shell: "bash".into(),
            current_date: "2026-06-23".into(),
            timezone: "Asia/Shanghai".into(),
        };
        let language = LanguageContext::default();

        assert!(EnvironmentContext::matches_text(&environment.render()));
        assert!(LanguageContext::matches_text(&language.render()));
        assert!(!EnvironmentContext::matches_text(&language.render()));
        assert!(!LanguageContext::matches_text(&environment.render()));
    }

    #[test]
    fn agents_md_diff_fragment_preserves_line_order() {
        let fragment = AgentsMdDiffFragment::new(AgentsMdDiff {
            added: vec![PathBuf::from("added.md")],
            removed: vec![PathBuf::from("removed.md")],
            changed: vec![PathBuf::from("changed.md")],
        });

        assert_eq!(
            fragment.render(),
            "<user_instructions_updates>\nadded: added.md\nremoved: removed.md\nchanged: changed.md\n</user_instructions_updates>"
        );
    }

    #[test]
    fn turn_context_diff_reports_model_and_reasoning_changes() {
        let previous = TurnContext {
            environment: EnvironmentContext {
                cwd: PathBuf::from("/tmp/a"),
                shell: "bash".into(),
                current_date: "2026-04-27".into(),
                timezone: "UTC".into(),
            },
            persona: super::Persona::Default,
            model: Model {
                slug: "a".into(),
                ..Model::default()
            },
            reasoning_effort_selection: Some("enabled".into()),
            reasoning_effort: Some(ReasoningEffort::Medium),
            observed_agents_snapshot: None,
            prompt_python_skills: Vec::new(),
            prompt_extensions: None,
            prompt_checkpoint_anchor: None,
            collaboration_mode: devo_protocol::CollaborationMode::Build,
        };
        let current = TurnContext {
            environment: EnvironmentContext {
                cwd: PathBuf::from("/tmp/b"),
                shell: "bash".into(),
                current_date: "2026-04-28".into(),
                timezone: "UTC".into(),
            },
            persona: super::Persona::Default,
            model: Model {
                slug: "b".into(),
                reasoning_capability: ReasoningCapability::Toggle,
                ..Model::default()
            },
            reasoning_effort_selection: Some("disabled".into()),
            reasoning_effort: None,
            observed_agents_snapshot: None,
            prompt_python_skills: Vec::new(),
            prompt_extensions: None,
            prompt_checkpoint_anchor: None,
            collaboration_mode: devo_protocol::CollaborationMode::Build,
        };

        let diff = current
            .context_changes_since(Some(&previous))
            .expect("metadata changes should produce a fragment");
        let rendered = diff.render();
        assert!(rendered.contains("<metadata>"));
        assert!(rendered.contains("<name>model</name>"));
        assert!(rendered.contains("<previous>a</previous>"));
        assert!(rendered.contains("<current>b</current>"));
        assert!(rendered.contains("<name>reasoning_effort_selection</name>"));
        assert!(rendered.contains("<name>reasoning_effort</name>"));
        assert!(rendered.contains("<previous>/tmp/a</previous>"));
        assert!(rendered.contains("<current>/tmp/b</current>"));
    }

    #[test]
    fn context_changes_fragment_roundtrips_to_message() {
        let context = TurnContext {
            environment: EnvironmentContext {
                cwd: PathBuf::from("/tmp/a"),
                shell: "bash".into(),
                current_date: "2026-04-27".into(),
                timezone: "UTC".into(),
            },
            persona: super::Persona::Default,
            model: Model::default(),
            reasoning_effort_selection: None,
            reasoning_effort: None,
            observed_agents_snapshot: None,
            prompt_python_skills: Vec::new(),
            prompt_extensions: None,
            prompt_checkpoint_anchor: None,
            collaboration_mode: devo_protocol::CollaborationMode::Build,
        };
        let fragment = context
            .context_changes_since(None)
            .expect("first turn should emit context changes");

        let message = fragment.to_message();
        assert_eq!(message.role, devo_protocol::Role::User);
        assert_eq!(message.content.len(), 1);
    }

    /// Verifies: Turn context diffs include collaboration-mode changes without full mode prompts.
    #[test]
    fn turn_context_diff_reports_collaboration_mode_changes_without_prompt() {
        let previous = TurnContext {
            environment: EnvironmentContext {
                cwd: PathBuf::from("/tmp/a"),
                shell: "bash".into(),
                current_date: "2026-04-27".into(),
                timezone: "UTC".into(),
            },
            persona: super::Persona::Default,
            model: Model {
                slug: "model-a".into(),
                ..Model::default()
            },
            reasoning_effort_selection: None,
            reasoning_effort: None,
            observed_agents_snapshot: None,
            prompt_python_skills: Vec::new(),
            prompt_extensions: None,
            prompt_checkpoint_anchor: None,
            collaboration_mode: devo_protocol::CollaborationMode::Plan,
        };
        let current = TurnContext {
            collaboration_mode: devo_protocol::CollaborationMode::Build,
            ..previous.clone()
        };

        let diff = current
            .context_changes_since(Some(&previous))
            .expect("mode change should produce a fragment");
        let rendered = diff.render();

        assert!(rendered.contains("<collaboration_mode>"));
        assert!(rendered.contains("<previous>plan</previous>"));
        assert!(rendered.contains("<current>build</current>"));
        assert!(rendered.contains("<transition>plan -> build</transition>"));
        assert!(rendered.contains(
            "<note>any previous instructions for other modes (e.g. Plan mode) are no longer active.</note>"
        ));
        assert!(!rendered.contains("<collaboration_mode_build>"));
        assert!(!rendered.contains("<collaboration_mode_plan>"));
    }

    #[test]
    fn turn_context_diff_skips_unchanged_subsequent_turns() {
        let previous = TurnContext {
            environment: EnvironmentContext {
                cwd: PathBuf::from("/tmp/a"),
                shell: "bash".into(),
                current_date: "2026-04-27".into(),
                timezone: "UTC".into(),
            },
            persona: super::Persona::Default,
            model: Model {
                slug: "model-a".into(),
                ..Model::default()
            },
            reasoning_effort_selection: None,
            reasoning_effort: None,
            observed_agents_snapshot: None,
            prompt_python_skills: Vec::new(),
            prompt_extensions: None,
            prompt_checkpoint_anchor: None,
            collaboration_mode: devo_protocol::CollaborationMode::Build,
        };
        let current = previous.clone();

        assert_eq!(current.context_changes_since(Some(&previous)), None);
    }

    #[test]
    fn one_shot_contract_keeps_catalog_guidance_without_promising_a_future_turn() {
        let cwd = std::env::temp_dir();
        let context = SessionContext::capture(
            &Model {
                base_instructions: "custom provider guidance".into(),
                ..Model::default()
            },
            /*reasoning_effort_selection*/ None,
            &cwd,
            /*locked_agents_snapshot*/ None,
            /*available_skills*/ None,
            /*available_skill_entries*/ None,
        );
        let prompt = context.build_system_prompt_for_agent(
            devo_protocol::CollaborationMode::Build,
            &crate::AgentPromptIdentity::Headless,
        );
        assert!(prompt.contains("custom provider guidance"));
        assert!(prompt.contains("Finish the work in this turn"));
        assert!(prompt.contains("rlm.shell("));
        assert!(prompt.contains("<collaboration_mode_build>"));
        for unavailable in [
            "rlm.spawn(",
            "rlm.history.",
            "Pre-installed Python packages",
            "otherwise end the turn",
        ] {
            assert!(!prompt.contains(unavailable), "{unavailable}");
        }
    }

    #[test]
    fn session_context_system_prompt_uses_rlm_base_plus_mode_introductions() {
        let context = SessionContext::capture(
            &Model {
                base_instructions: "base instructions".into(),
                ..Model::default()
            },
            None,
            Path::new("/tmp/a"),
            None,
            /*available_skills*/ None,
            /*available_skill_entries*/ None,
        );

        let prompt = context.build_system_prompt(devo_protocol::CollaborationMode::Build);
        assert!(prompt.contains("Python REPL"), "expected RLM base doctrine");
        assert!(prompt.contains("# Additional Guidance"));
        assert!(prompt.contains("base instructions"));
        assert!(
            prompt.contains(
                crate::collaboration_mode_prompts::mode_introductions_prompt(
                    devo_protocol::CollaborationMode::Build
                )
                .trim()
                .lines()
                .next()
                .unwrap_or("collaboration_mode")
            )
        );
    }
}
