use anyhow::Context;
use anyhow::Result;
use clap::ValueEnum;
use devo_core::AppConfig;
use devo_core::AppConfigLoader;
use devo_core::EventCallback;
use devo_core::FileSystemAppConfigLoader;
use devo_core::ModelCatalog;
use devo_core::PresetModelCatalog;
use devo_core::QueryEvent;
use devo_core::TurnConfig;
use devo_core::default_base_instructions;
use devo_core::provider_request_config;
use devo_core::tools::ToolPlanConfig;
use devo_core::tools::handlers;
use devo_provider::ModelProviderSDK;
use devo_provider::ProviderRoute;
use devo_provider::ProviderRouter;
use devo_util_paths::find_devo_home;
use futures::Stream;
use serde::Serialize;
use std::io::Write;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub(crate) enum PromptOutputFormat {
    Text,
    Json,
    Jsonl,
}

mod cell_watch;
mod web;

pub(crate) const COMPLETION_REVIEW: &str = include_str!("prompt_command/review.md");

pub(crate) async fn run_prompt(
    input: &str,
    model_override: Option<&str>,
    log_level: Option<&str>,
    output_format: PromptOutputFormat,
    completion_review: Option<&'static str>,
    cell_timeout_secs: Option<std::num::NonZeroU32>,
) -> Result<()> {
    if let Some(level) = log_level {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::new(level))
            .try_init();
    }
    use devo_core::SessionState;
    use devo_core::tools::ToolRuntime;

    let cwd = std::env::current_dir()?;
    let home_dir = find_devo_home()?;
    let app_config = FileSystemAppConfigLoader::new(home_dir.clone())
        .load(Some(cwd.as_path()))
        .context("failed to load prompt configuration")?;
    let session_config = crate::prompt_session::session_config(&app_config, &cwd)?;
    let resolved_provider =
        devo_server::load_server_provider(&app_config, model_override, &home_dir).await?;
    let model_catalog = PresetModelCatalog::load_from_provider_config_with_home(
        &app_config.provider_catalog_config(),
        &app_config.provider.model_overrides,
        Some(home_dir.as_path()),
    )?;
    let turn_config = prompt_turn_config(
        &app_config,
        &model_catalog,
        model_override,
        &resolved_provider.default_model,
        Some(home_dir.as_path()),
    )?;
    let selected_model = turn_config.model.slug.clone();

    let mut session_state = SessionState::new(session_config, cwd.clone());
    session_state.push_message(devo_core::Message::user(input.to_string()));

    if output_format == PromptOutputFormat::Jsonl {
        write_jsonl(&PromptJsonlEvent::SessionStarted {
            session_id: session_state.id.as_str(),
            model: selected_model.as_str(),
            cwd: cwd.as_path(),
        })?;
        write_jsonl(&PromptJsonlEvent::TurnStarted {
            session_id: session_state.id.as_str(),
            model: selected_model.as_str(),
        })?;
    }

    use devo_core::SkillCatalog;
    let mut skill_catalog = devo_core::FileSystemSkillCatalog::with_devo_home(
        app_config.skills.clone(),
        home_dir.clone(),
        cwd.clone(),
        app_config.project_root_markers.clone(),
    );
    let python_skills = skill_catalog.python_skills(Some(&cwd))?;
    session_state
        .config
        .set_available_skills(skill_catalog.available_skills(Some(&cwd), None)?);
    let tool_plan = ToolPlanConfig {
        web_search: turn_config.web_search.is_local(),
        web_fetch: turn_config.web_fetch.is_local(),
        ..ToolPlanConfig::from_app_config(&app_config)
    };
    let kernel = if app_config.tools.execution_surface == devo_core::ToolExecutionSurface::Rlm {
        let (kernel, _, imports) = handlers::ensure_kernel_with_skills(
            &None,
            &cwd,
            None,
            devo_protocol::CollaborationMode::Build,
            &python_skills,
        )
        .await?;
        session_state.config.installed_python_skills = imports;
        Some(kernel)
    } else {
        None
    };
    let registry = Arc::new(handlers::build_prompt_registry(&tool_plan));
    let cell_wait_ms = cell_timeout_secs
        .map(|seconds| u64::from(seconds.get()) * 1000)
        .or_else(|| completion_review.map(|_| devo_core::tools::PYTHON_CELL_FIRST_WAIT_MS_DEFAULT));
    let cell_watch =
        cell_wait_ms.map(|_| Arc::new(cell_watch::InterruptOverdueCell::new(python_skills)));
    let runtime = Arc::new(ToolRuntime::new_with_context(
        std::sync::Arc::clone(&registry),
        crate::prompt_host::permission_checker(),
        devo_core::tools::ToolRuntimeContext {
            session_id: session_state.id.as_str().into(),
            turn_id: None,
            cwd: cwd.clone(),
            agent_scope: devo_core::tools::ToolAgentScope::Parent,
            collaboration_mode: devo_protocol::CollaborationMode::Build,
            agent_coordinator: None,
            client_filesystem: None,
            file_read_ledger: std::sync::Arc::new(devo_core::tools::FileReadLedger::new()),
            local_web_search: match &turn_config.web_search {
                devo_core::ResolvedWebSearchConfig::Local(config) => Some(config.clone()),
                _ => None,
            },
            hooks: (!app_config.hooks.is_empty()).then(|| devo_core::HookRuntimeContext {
                runner: devo_core::HookRunner::new(app_config.hooks.clone()),
                base: devo_core::HookBaseInput {
                    session_id: session_state.id.as_str().into(),
                    transcript_path: String::new(),
                    cwd: cwd.clone(),
                    permission_mode: Some("yolo".to_string()),
                    agent_id: None,
                    agent_type: None,
                },
            }),
            network_proxy: tool_plan.network_proxy,
            network_no_proxy: tool_plan.network_no_proxy,
            sandbox_profile: session_state.config.sandbox_profile.clone(),
            sandbox_profile_live: None,
            kernel: kernel.clone(),
            python_cell_first_wait_ms: cell_wait_ms,
            live_turn_settings: None,
            python_cell_watch: cell_watch
                .as_ref()
                .map(|watch| watch.clone() as Arc<dyn devo_core::tools::PythonCellWatch>),
            python_cell_completion: None,
            session_dir: None,
        },
    ));
    if let Some(kernel) = &kernel {
        let host = crate::prompt_host::host_request_handler(&runtime, skill_catalog);
        let idle = crate::prompt_host::idle_host_request_handler(session_state.id.to_string());
        if let Some(watch) = &cell_watch {
            watch.bind_handlers(Arc::clone(&host), Arc::clone(&idle));
        }
        kernel.set_host_handler(Some(host)).await;
        kernel.set_idle_bash_completion_handler(Some(idle)).await;
    }
    let provider = Arc::new(RoutedPromptProvider::new(
        Arc::clone(&resolved_provider.provider_router),
        turn_config.provider_route.clone(),
    ));

    eprintln!("devo [prompt] model={selected_model} sending...");

    let session_id_for_events = session_state.id.as_str().into();
    let result = devo_core::query(
        &mut session_state,
        &turn_config,
        provider,
        registry,
        &runtime,
        jsonl_event_callback(output_format, session_id_for_events),
        devo_core::QueryOptions {
            agent_identity: devo_core::AgentPromptIdentity::Headless,
            completion_review,
            ..Default::default()
        },
    )
    .await;

    devo_core::tools::host_bash::cancel_session(session_state.id.as_str());
    if let Some(kernel) = runtime.context().active_kernel() {
        kernel.set_host_handler(None).await;
        kernel.set_idle_bash_completion_handler(None).await;
        if let Err(err) = kernel.shutdown().await {
            eprintln!("devo [prompt] kernel shutdown failed: {err}");
        }
    }

    match result {
        Ok(()) => match latest_assistant_text(session_state.prompt_source_messages()) {
            Some(text) => match output_format {
                PromptOutputFormat::Text => println!("{}", text),
                PromptOutputFormat::Json => write_json(&PromptResult {
                    r#type: "result",
                    status: "completed",
                    session_id: session_state.id.as_str(),
                    model: selected_model.as_str(),
                    message: text,
                    usage: PromptUsage::from_session(&session_state),
                })?,
                PromptOutputFormat::Jsonl => write_jsonl(&PromptJsonlEvent::Result {
                    session_id: session_state.id.as_str(),
                    status: "completed",
                    message: text,
                    usage: PromptUsage::from_session(&session_state),
                })?,
            },
            None => anyhow::bail!("prompt completed without a user-visible answer"),
        },
        Err(e) => {
            if output_format == PromptOutputFormat::Jsonl {
                let message = e.to_string();
                write_jsonl(&PromptJsonlEvent::Error {
                    session_id: session_state.id.as_str(),
                    message: &message,
                })?;
                write_jsonl(&PromptJsonlEvent::TurnFailed {
                    session_id: session_state.id.as_str(),
                    message: &message,
                })?;
            }
            anyhow::bail!("prompt failed: {e}");
        }
    }

    Ok(())
}

struct RoutedPromptProvider {
    router: Arc<dyn ProviderRouter>,
    route: ProviderRoute,
}

impl RoutedPromptProvider {
    fn new(router: Arc<dyn ProviderRouter>, route: ProviderRoute) -> Self {
        Self { router, route }
    }
}

#[async_trait::async_trait]
impl ModelProviderSDK for RoutedPromptProvider {
    async fn completion(
        &self,
        request: devo_protocol::ModelRequest,
    ) -> anyhow::Result<devo_protocol::ModelResponse> {
        self.router
            .complete(self.route.clone(), request)
            .await
            .map_err(Into::into)
    }

    async fn completion_stream(
        &self,
        request: devo_protocol::ModelRequest,
    ) -> anyhow::Result<
        Pin<Box<dyn Stream<Item = anyhow::Result<devo_protocol::StreamEvent>> + Send>>,
    > {
        self.router
            .stream(self.route.clone(), request)
            .await
            .map_err(Into::into)
    }

    fn name(&self) -> &str {
        self.router.name()
    }
}

fn prompt_turn_config(
    app_config: &AppConfig,
    model_catalog: &PresetModelCatalog,
    requested_model: Option<&str>,
    default_model: &str,
    home_dir: Option<&Path>,
) -> Result<TurnConfig> {
    let catalog_model = |model_slug: &str| {
        model_catalog
            .get(model_slug)
            .cloned()
            .unwrap_or_else(|| devo_core::Model {
                slug: model_slug.to_string(),
                base_instructions: default_base_instructions().to_string(),
                ..Default::default()
            })
    };

    let provider_config = app_config.provider_catalog_config();
    let effective = devo_core::effective_provider_catalog_with_home(&provider_config, home_dir)
        .unwrap_or_else(|_| provider_config.clone());
    let selected_model = requested_model
        .or(effective.model.as_deref())
        .or(Some(default_model));
    let selection = if let Some(requested) = requested_model {
        Some(effective.resolve_model(Some(requested)).map_err(|error| {
            anyhow::anyhow!("cannot select requested model `{requested}`: {error}")
        })?)
    } else {
        selected_model
            .and_then(|model| effective.resolve_model(Some(model)).ok())
            .or_else(|| effective.resolve_model(None).ok())
    };
    if let Some(selection) = selection {
        let model_reference = format!("{}/{}", selection.provider_id, selection.model_id);
        let provider = effective.providers.get(&selection.provider_id);
        let mut model_config = provider
            .and_then(|provider| provider.models.get(&selection.model_id))
            .cloned();
        if let Some(model) = model_config.as_mut() {
            model.migrate_reasoning_implementation_into_variants();
        }
        let reasoning_effort_selection = effective.reasoning_effort.clone().or_else(|| {
            model_config
                .as_ref()
                .and_then(|model| model.default_reasoning_selection.clone())
        });
        let variant_id = model_config.as_ref().and_then(|model| {
            model.resolve_turn_variant_id(
                selection.variant_id.as_deref(),
                reasoning_effort_selection.as_deref(),
            )
        });
        let (request_defaults, request_headers) = provider_request_config(
            &effective,
            &selection.provider_id,
            &selection.model_id,
            variant_id.as_deref(),
        );
        let provider_request_models = provider
            .into_iter()
            .flat_map(|provider| provider.models.iter())
            .map(|(model_id, model)| {
                (
                    format!("{}/{model_id}", selection.provider_id),
                    model
                        .request_model
                        .clone()
                        .unwrap_or_else(|| model_id.clone()),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        let provider_request_models =
            devo_core::ProviderRequestModelMap::new(provider_request_models)
                .with_request_config(request_defaults, request_headers);
        let request_model = provider_request_models
            .get(&model_reference)
            .map(str::to_owned)
            .unwrap_or(selection.model_id);
        let mut turn_config = TurnConfig::with_provider_route(
            catalog_model(&model_reference),
            request_model,
            provider_request_models,
            ProviderRoute::connection(selection.provider_id.clone(), selection.wire_api),
            reasoning_effort_selection,
        );
        turn_config.model_binding_id = Some(model_reference);
        turn_config.variant = variant_id;
        web::configure(
            &mut turn_config,
            app_config,
            provider,
            model_config.as_ref(),
            home_dir,
        );
        return Ok(turn_config);
    }

    let selected_model = requested_model.unwrap_or(default_model);
    let mut turn_config = TurnConfig::new(
        catalog_model(selected_model),
        provider_config.reasoning_effort.clone(),
    );
    web::configure(
        &mut turn_config,
        app_config,
        /*provider*/ None,
        /*model*/ None,
        home_dir,
    );
    Ok(turn_config)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct PromptUsage {
    input_tokens: usize,
    output_tokens: usize,
    total_tokens: usize,
    cache_creation_input_tokens: usize,
    cache_read_input_tokens: usize,
}

impl PromptUsage {
    fn from_session(session: &devo_core::SessionState) -> Self {
        Self {
            input_tokens: session.total_input_tokens,
            output_tokens: session.total_output_tokens,
            total_tokens: session.total_tokens,
            cache_creation_input_tokens: session.total_cache_creation_tokens,
            cache_read_input_tokens: session.total_cache_read_tokens,
        }
    }
}

#[derive(Debug, Serialize)]
struct PromptResult<'a> {
    r#type: &'static str,
    status: &'static str,
    session_id: &'a str,
    model: &'a str,
    message: &'a str,
    usage: PromptUsage,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum PromptJsonlEvent<'a> {
    #[serde(rename = "session.started")]
    SessionStarted {
        session_id: &'a str,
        model: &'a str,
        cwd: &'a Path,
    },
    #[serde(rename = "turn.started")]
    TurnStarted { session_id: &'a str, model: &'a str },
    #[serde(rename = "item.updated")]
    AssistantMessageDelta {
        session_id: &'a str,
        item_type: &'static str,
        delta: &'a str,
    },
    #[serde(rename = "item.updated")]
    ReasoningDelta {
        session_id: &'a str,
        item_type: &'static str,
        delta: &'a str,
    },
    #[serde(rename = "item.completed")]
    ReasoningCompleted {
        session_id: &'a str,
        item_type: &'static str,
    },
    #[serde(rename = "item.started")]
    ToolCallStarted {
        session_id: &'a str,
        item_type: &'static str,
        tool_call_id: &'a str,
        tool_name: &'a str,
        input: &'a serde_json::Value,
    },
    #[serde(rename = "item.updated")]
    ToolProgress {
        session_id: &'a str,
        item_type: &'static str,
        tool_call_id: &'a str,
        delta: &'a str,
    },
    #[serde(rename = "item.updated")]
    ToolCallInputDelta {
        session_id: &'a str,
        item_type: &'static str,
        tool_call_id: &'a str,
        delta: &'a str,
    },
    #[serde(rename = "item.completed")]
    ToolResult {
        session_id: &'a str,
        item_type: &'static str,
        tool_call_id: &'a str,
        tool_name: &'a str,
        input: &'a serde_json::Value,
        content: &'a devo_core::tools::ToolContent,
        display_content: &'a Option<String>,
        is_error: bool,
        summary: &'a str,
    },
    #[serde(rename = "turn.provider_retry_status")]
    ProviderRetryStatus {
        session_id: &'a str,
        attempt: usize,
        backoff_ms: u64,
        provider: &'a str,
        model: &'a str,
        phase: &'static str,
        message: &'a str,
    },
    #[serde(rename = "session.compaction.started")]
    ContextCompactionStarted { session_id: &'a str },
    #[serde(rename = "session.compaction.completed")]
    ContextCompactionCompleted { session_id: &'a str },
    #[serde(rename = "session.compaction.failed")]
    ContextCompactionFailed {
        session_id: &'a str,
        message: &'a str,
    },
    #[serde(rename = "turn.usage_delta")]
    UsageDelta {
        session_id: &'a str,
        usage: PromptUsageDelta,
    },
    #[serde(rename = "turn.usage")]
    Usage {
        session_id: &'a str,
        usage: PromptUsageDelta,
    },
    #[serde(rename = "turn.completed")]
    TurnCompleted {
        session_id: &'a str,
        stop_reason: &'a devo_core::StopReason,
    },
    #[serde(rename = "turn.failed")]
    TurnFailed {
        session_id: &'a str,
        message: &'a str,
    },
    #[serde(rename = "error")]
    Error {
        session_id: &'a str,
        message: &'a str,
    },
    #[serde(rename = "result")]
    Result {
        session_id: &'a str,
        status: &'static str,
        message: &'a str,
        usage: PromptUsage,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
struct PromptUsageDelta {
    input_tokens: usize,
    output_tokens: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_output_tokens: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_tokens: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_creation_input_tokens: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_read_input_tokens: Option<usize>,
}

impl PromptUsageDelta {
    fn new(usage: &devo_protocol::Usage) -> Self {
        Self {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            reasoning_output_tokens: usage.reasoning_output_tokens,
            total_tokens: usage.total_tokens,
            cache_creation_input_tokens: usage.cache_creation_input_tokens,
            cache_read_input_tokens: usage.cache_read_input_tokens,
        }
    }
}

fn jsonl_event_callback(
    output_format: PromptOutputFormat,
    session_id: devo_protocol::SessionId,
) -> Option<EventCallback> {
    if output_format != PromptOutputFormat::Jsonl {
        return None;
    }

    Some(Arc::new(move |event| {
        Box::pin(async move {
            if let Err(error) = write_query_event_jsonl(session_id.as_str(), &event) {
                eprintln!("devo [prompt] failed to write jsonl event: {error}");
            }
        })
    }))
}

fn write_query_event_jsonl(session_id: &str, event: &QueryEvent) -> Result<()> {
    match event {
        QueryEvent::TextDelta(text) => write_jsonl(&PromptJsonlEvent::AssistantMessageDelta {
            session_id,
            item_type: "agent_message",
            delta: text,
        }),
        QueryEvent::ReasoningDelta(text) => write_jsonl(&PromptJsonlEvent::ReasoningDelta {
            session_id,
            item_type: "reasoning",
            delta: text,
        }),
        QueryEvent::ReasoningCompleted => write_jsonl(&PromptJsonlEvent::ReasoningCompleted {
            session_id,
            item_type: "reasoning",
        }),
        QueryEvent::ProviderRetryStatus(status) => {
            write_jsonl(&PromptJsonlEvent::ProviderRetryStatus {
                session_id,
                attempt: status.attempt,
                backoff_ms: status.backoff_ms,
                provider: status.provider.as_str(),
                model: status.model.as_str(),
                phase: match status.phase {
                    devo_core::ModelQueryRetryPhase::Scheduled => "scheduled",
                    devo_core::ModelQueryRetryPhase::Resumed => "resumed",
                },
                message: status.message.as_str(),
            })
        }
        QueryEvent::ProviderQueryFailed { .. } => Ok(()),
        QueryEvent::ContextCompactionStarted => {
            write_jsonl(&PromptJsonlEvent::ContextCompactionStarted { session_id })
        }
        QueryEvent::ContextCompactionCompleted { .. } => {
            write_jsonl(&PromptJsonlEvent::ContextCompactionCompleted { session_id })
        }
        QueryEvent::ContextCompactionFailed { message } => {
            write_jsonl(&PromptJsonlEvent::ContextCompactionFailed {
                session_id,
                message,
            })
        }
        QueryEvent::ContextEstimate { .. } | QueryEvent::ModelResponseCompleted => Ok(()),
        QueryEvent::UsageDelta { usage } => write_jsonl(&PromptJsonlEvent::UsageDelta {
            session_id,
            usage: PromptUsageDelta::new(usage),
        }),
        QueryEvent::ToolUseStart { id, name, input } => {
            write_jsonl(&PromptJsonlEvent::ToolCallStarted {
                session_id,
                item_type: "tool_call",
                tool_call_id: id,
                tool_name: name,
                input,
            })
        }
        QueryEvent::ToolUseInputDelta { id, partial_json } => {
            write_jsonl(&PromptJsonlEvent::ToolCallInputDelta {
                session_id,
                item_type: "tool_call",
                tool_call_id: id,
                delta: partial_json,
            })
        }
        QueryEvent::ToolExecutionStart { .. } => Ok(()),
        QueryEvent::ToolProgress {
            tool_use_id,
            progress,
        } => {
            let delta = match progress {
                devo_core::tools::ToolProgress::OutputDelta { delta } => Some(delta.as_str()),
                devo_core::tools::ToolProgress::StatusUpdate { message, .. } => {
                    Some(message.as_str())
                }
                devo_core::tools::ToolProgress::Completion { summary } => Some(summary.as_str()),
            };
            if let Some(delta) = delta {
                write_jsonl(&PromptJsonlEvent::ToolProgress {
                    session_id,
                    item_type: "tool_result",
                    tool_call_id: tool_use_id,
                    delta,
                })
            } else {
                Ok(())
            }
        }
        QueryEvent::ToolResult {
            tool_use_id,
            tool_name,
            input,
            content,
            display_content,
            is_error,
            summary,
        } => write_jsonl(&PromptJsonlEvent::ToolResult {
            session_id,
            item_type: "tool_result",
            tool_call_id: tool_use_id,
            tool_name,
            input,
            content,
            display_content,
            is_error: *is_error,
            summary,
        }),
        QueryEvent::TurnComplete { stop_reason } => write_jsonl(&PromptJsonlEvent::TurnCompleted {
            session_id,
            stop_reason,
        }),
        QueryEvent::Usage { usage } => write_jsonl(&PromptJsonlEvent::Usage {
            session_id,
            usage: PromptUsageDelta::new(usage),
        }),
    }
}

fn write_json<T: Serialize>(value: &T) -> Result<()> {
    let stdout = std::io::stdout();
    let mut stdout = stdout.lock();
    serde_json::to_writer(&mut stdout, value)?;
    writeln!(stdout)?;
    Ok(())
}

fn write_jsonl<T: Serialize>(value: &T) -> Result<()> {
    write_json(value)
}

fn latest_assistant_text(messages: &[devo_core::Message]) -> Option<&str> {
    // Only the last model response can be the answer. Never return a previous
    // draft or private reasoning after an empty or interrupted review.
    let last = messages.last()?;
    if last.role != devo_core::Role::Assistant {
        return None;
    }
    last.content.iter().find_map(|block| match block {
        devo_core::ContentBlock::Text { text } if !text.trim().is_empty() => Some(text.as_str()),
        devo_core::ContentBlock::Text { .. }
        | devo_core::ContentBlock::Reasoning { .. }
        | devo_core::ContentBlock::ProviderReasoning { .. }
        | devo_core::ContentBlock::ToolUse { .. }
        | devo_core::ContentBlock::HostedToolUse { .. }
        | devo_core::ContentBlock::ToolResult { .. }
        | devo_core::ContentBlock::Image { .. } => None,
    })
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::latest_assistant_text;
    use super::{PromptJsonlEvent, PromptResult, PromptUsage};
    use devo_core::ContentBlock;
    use devo_core::Message;
    use devo_core::Role;

    #[test]
    fn prompt_result_serializes_completed_json_shape() {
        let value = serde_json::to_value(PromptResult {
            r#type: "result",
            status: "completed",
            session_id: "session-1",
            model: "model-1",
            message: "done",
            usage: PromptUsage {
                input_tokens: 3,
                output_tokens: 5,
                total_tokens: 8,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 2,
            },
        })
        .expect("serialize prompt result");

        assert_eq!(
            value,
            serde_json::json!({
                "type": "result",
                "status": "completed",
                "session_id": "session-1",
                "model": "model-1",
                "message": "done",
                "usage": {
                    "input_tokens": 3,
                    "output_tokens": 5,
                    "total_tokens": 8,
                    "cache_creation_input_tokens": 0,
                    "cache_read_input_tokens": 2
                }
            })
        );
    }

    #[test]
    fn prompt_jsonl_compaction_lifecycle_uses_session_event_shapes() {
        assert_eq!(
            serde_json::to_value(PromptJsonlEvent::ContextCompactionStarted {
                session_id: "session-1",
            })
            .expect("serialize compaction started"),
            serde_json::json!({
                "type": "session.compaction.started",
                "session_id": "session-1"
            })
        );
        assert_eq!(
            serde_json::to_value(PromptJsonlEvent::ContextCompactionCompleted {
                session_id: "session-1",
            })
            .expect("serialize compaction completed"),
            serde_json::json!({
                "type": "session.compaction.completed",
                "session_id": "session-1"
            })
        );
        assert_eq!(
            serde_json::to_value(PromptJsonlEvent::ContextCompactionFailed {
                session_id: "session-1",
                message: "compaction provider failed",
            })
            .expect("serialize compaction failed"),
            serde_json::json!({
                "type": "session.compaction.failed",
                "session_id": "session-1",
                "message": "compaction provider failed"
            })
        );
    }

    #[test]
    fn latest_assistant_text_returns_none_for_empty_messages() {
        assert_eq!(latest_assistant_text(&[]), None);
    }

    #[test]
    fn latest_assistant_text_ignores_user_messages() {
        assert_eq!(latest_assistant_text(&[Message::user("hello")]), None);
    }

    #[test]
    fn latest_assistant_text_returns_latest_assistant_text() {
        let messages = vec![
            Message::assistant_text("older"),
            Message::user("next"),
            Message::assistant_text("newer"),
        ];

        assert_eq!(latest_assistant_text(&messages), Some("newer"));
    }

    #[test]
    fn latest_assistant_text_does_not_return_a_stale_draft() {
        let messages = vec![
            Message::assistant_text("fallback"),
            Message {
                role: Role::Assistant,
                content: vec![ContentBlock::ToolUse {
                    id: "tool-call".to_string(),
                    name: "tool".to_string(),
                    input: serde_json::json!({}),
                }],
            },
        ];

        assert_eq!(latest_assistant_text(&messages), None);
    }

    #[test]
    fn reasoning_only_review_does_not_expose_private_text() {
        let messages = vec![
            Message::assistant_text("draft"),
            Message::user("review"),
            Message {
                role: Role::Assistant,
                content: vec![ContentBlock::Reasoning {
                    text: "private".into(),
                }],
            },
        ];
        assert_eq!(latest_assistant_text(&messages), None);
    }

    #[test]
    fn latest_assistant_text_uses_first_text_block_within_latest_assistant_message() {
        let messages = vec![Message {
            role: Role::Assistant,
            content: vec![
                ContentBlock::ToolResult {
                    tool_use_id: "tool-call".to_string(),
                    content: "ignored".to_string(),
                    is_error: false,
                },
                ContentBlock::Text {
                    text: "first text".to_string(),
                },
                ContentBlock::Text {
                    text: "second text".to_string(),
                },
            ],
        }];

        assert_eq!(latest_assistant_text(&messages), Some("first text"));
    }

    #[test]
    fn latest_assistant_text_prefers_text_over_reasoning() {
        let messages = vec![Message {
            role: Role::Assistant,
            content: vec![
                ContentBlock::Reasoning {
                    text: "internal summary".to_string(),
                },
                ContentBlock::Text {
                    text: "final answer".to_string(),
                },
            ],
        }];

        assert_eq!(latest_assistant_text(&messages), Some("final answer"));
    }
}

#[cfg(test)]
mod prompt_routing_tests;
