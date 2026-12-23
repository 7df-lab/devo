use std::sync::Arc;

use devo_core::tools::handlers::{KernelNamespaceRestoreState, ensure_kernel_with_skills};
use devo_core::tools::{
    AgentToolCoordinator, ClientFilesystem, ToolAgentScope, ToolCall, ToolExecutionOptions,
    ToolPlanConfig, ToolRuntime, ToolRuntimeContext,
};
use devo_core::{ContentBlock, Message, QueryEvent, QueryOptions, Role, TurnConfig, query};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::super::*;
use super::event_stream::enqueue_query_event;
use super::tool_display::without_agent_coordination_tools;
use super::types::TurnQueryOutcome;

pub(crate) struct TurnModelQueryParams<'a> {
    pub state: &'a mut SessionActorState,
    pub turn_id: devo_protocol::native::ids::TurnId,
    pub turn_config: &'a TurnConfig,
    pub input: &'a str,
    pub input_messages: &'a [String],
    pub input_images: &'a [devo_protocol::PromptImagePart],
    pub collaboration_mode: devo_protocol::CollaborationMode,
    pub input_mode: super::super::TurnInputMode,
    pub usage_parent_session_id: Option<devo_core::SessionId>,
    pub event_tx: mpsc::Sender<super::TurnStreamEvent>,
}

impl ServerRuntime {
    pub(crate) async fn run_turn_model_query(
        self: &Arc<Self>,
        params: TurnModelQueryParams<'_>,
    ) -> TurnQueryOutcome {
        let TurnModelQueryParams {
            state,
            turn_id,
            turn_config,
            input,
            input_messages,
            input_images,
            collaboration_mode,
            input_mode,
            usage_parent_session_id,
            event_tx,
        } = params;
        let session_id = state.session_id();
        let agent_identity = self.agent_prompt_identity(&state.summary).await;
        // Turn-latency triage: the pre-query phase (kernel spawn, MCP registry
        // build) is the historically silent window between "started turn" and
        // "starting turn"; instrument its sub-phases.
        let turn_task_started = std::time::Instant::now();
        let agent_scope = if state.summary.parent_session_id().is_some() {
            ToolAgentScope::Subagent
        } else {
            ToolAgentScope::Parent
        };
        let agent_tool_policy = state.agent_tool_policy;
        let runtime_context = Arc::clone(&state.runtime_context);
        let mcp_manager = self
            .live_mcp_manager(&runtime_context, Some(&state.core.cwd))
            .await;
        let session_tool_registry = self.tool_registry_for_actor_state(state);
        let mut turn_config = turn_config.clone();
        self.suppress_rejected_hosted_tools(&runtime_context, &mut turn_config);
        let turn_goal = match &input_mode {
            super::super::TurnInputMode::VisibleUserMessage
            | super::super::TurnInputMode::HostMessage(_) => {
                let stores = self.goal_stores.lock().await;
                stores
                    .get(&session_id)
                    .and_then(crate::GoalStore::get)
                    .map(crate::goal::Goal::to_thread_goal)
            }
            super::super::TurnInputMode::HiddenGoalContinuation { goal } => Some(goal.clone()),
            super::super::TurnInputMode::ApprovalResume
            | super::super::TurnInputMode::Recovery { .. } => None,
        };
        state.core.config.token_budget = turn_config
            .token_budget_for_session(state.core.config.effective_context_window_override);
        state.core.collaboration_mode = collaboration_mode;
        state.summary.collaboration_mode = collaboration_mode;
        self.set_background_goal_active(
            session_id,
            turn_goal
                .as_ref()
                .is_some_and(|goal| goal.status == devo_protocol::ThreadGoalStatus::Active),
        );
        if let Some(goal) = turn_goal {
            state.core.set_active_goal(goal);
        } else if !matches!(input_mode, super::super::TurnInputMode::Recovery { .. }) {
            state.core.clear_active_goal();
        }
        let input_start = state.core.prompt_source_messages().len();
        if input_mode.emits_user_message() {
            if let Some(origin) = input_mode.host_origin() {
                state
                    .core
                    .push_message(Message::user(devo_core::render_host_message(origin, input)));
            } else {
                push_resolved_user_input(&mut state.core, input, input_messages, input_images);
            }
        }
        let mut turn_user_inputs = Vec::new();
        let (recovery_input_ids, recovery_user_inputs) = match &input_mode {
            TurnInputMode::Recovery {
                input_start,
                input_ids,
            } => (
                input_ids.as_slice(),
                state.core.prompt_source_messages()[*input_start..].to_vec(),
            ),
            TurnInputMode::VisibleUserMessage
            | TurnInputMode::ApprovalResume
            | TurnInputMode::HostMessage(_)
            | TurnInputMode::HiddenGoalContinuation { .. } => (&[][..], Vec::new()),
        };
        match input_mode {
            super::super::TurnInputMode::VisibleUserMessage => {
                turn_user_inputs
                    .extend_from_slice(&state.core.prompt_source_messages()[input_start..]);
            }
            super::super::TurnInputMode::Recovery { .. }
            | super::super::TurnInputMode::ApprovalResume => {
                // Older checkpoints lack resolved input positions. Native text is a
                // fallback hint; current checkpoints restore the exact text and images.
                let stream = state.stream.lock().await;
                let live = stream
                    .turn_inline
                    .iter()
                    .flat_map(|t| &t.persisted_turn_items);
                let mut seen = std::collections::HashSet::new();
                for record in state.persisted_turn_items.iter().chain(live) {
                    if record.turn_id == turn_id
                        && !recovery_input_ids.contains(&record.item_id)
                        && let devo_protocol::native::item::Item::UserMessage {
                            origin: None,
                            content,
                            ..
                        } = &record.item
                        && seen.insert(record.item_id)
                    {
                        turn_user_inputs.extend(content.iter().filter_map(|part| match part {
                            devo_protocol::native::item::UserInput::Text { text } => {
                                Some(Message::user(text.clone()))
                            }
                            _ => None,
                        }));
                    }
                }
            }
            super::super::TurnInputMode::HostMessage(_)
            | super::super::TurnInputMode::HiddenGoalContinuation { .. } => {}
        }
        let event_callback_tx = event_tx.clone();
        let callback: devo_core::EventCallback = std::sync::Arc::new(move |event: QueryEvent| {
            let event_callback_tx = event_callback_tx.clone();
            Box::pin(async move {
                enqueue_query_event(&event_callback_tx, event).await;
            })
        });
        let tool_execution_start_tx = event_tx.clone();
        let registry = match agent_tool_policy {
            devo_protocol::AgentToolPolicy::Inherit if usage_parent_session_id.is_some() => {
                Arc::new(without_agent_coordination_tools(&session_tool_registry))
            }
            devo_protocol::AgentToolPolicy::Inherit => session_tool_registry,
            devo_protocol::AgentToolPolicy::DenyAll => {
                Arc::new(devo_core::tools::ToolRegistry::new())
            }
        };
        let permission_mode = state.core.config.permission_mode;
        let permission_profile = state.core.config.permission_profile.clone();
        let hook_context = Self::hook_context_from_actor_state(state, session_id);
        // Share the turn's live sandbox handle with tool execution so a
        // mid-turn settings override applies at the next spawn (Phase 3).
        let sandbox_profile_live = if let Some(stream) = self.active_stream_state(session_id).await
        {
            let stream = stream.lock().await;
            stream
                .turn_inline
                .as_ref()
                .map(|inline| Arc::clone(&inline.sandbox_profile_live))
        } else {
            None
        };
        // Same for the live turn-settings channel (Phase 4): seed it with the
        // turn-start config so a mid-turn model/effort overlay has a base to
        // modify; an overlay that already landed (generation > 0) wins.
        let live_turn_settings = if let Some(stream) = self.active_stream_state(session_id).await {
            let stream = stream.lock().await;
            stream
                .turn_inline
                .as_ref()
                .map(|inline| Arc::clone(&inline.live_turn_settings))
        } else {
            None
        };
        let live_goal = if let Some(stream) = self.active_stream_state(session_id).await {
            let stream = stream.lock().await;
            stream
                .turn_inline
                .as_ref()
                .map(|inline| Arc::clone(&inline.live_goal))
        } else {
            None
        };
        let last_model_request = if let Some(stream) = self.active_stream_state(session_id).await {
            let stream = stream.lock().await;
            stream
                .turn_inline
                .as_ref()
                .map(|inline| Arc::clone(&inline.last_model_request))
        } else {
            None
        };
        if let Some(live) = &live_turn_settings {
            let mut live = live.lock().expect("live settings mutex poisoned");
            if live.generation == 0 && live.turn_config.is_none() {
                live.turn_config = Some(turn_config.clone());
            }
            if live.python_cell_first_wait_ms.is_none() {
                live.python_cell_first_wait_ms = state.summary.settings.python_cell_first_wait_ms;
            }
        }
        let turn_cancel_token = self
            .active_turns
            .cancel_token(session_id)
            .await
            .unwrap_or_else(CancellationToken::new);
        let query_cancel_token = turn_cancel_token.clone();
        let end_turn_requested = Arc::new(std::sync::atomic::AtomicBool::new(/*v*/ false));
        let provider_http = runtime_context
            .config_store
            .lock()
            .expect("app config store mutex should not be poisoned")
            .effective_config()
            .provider_http
            .clone();
        let output_store = state.rollout_path.as_ref().map(|path| {
            Arc::new(devo_core::tools::output_store::OutputStore::new(
                path.with_extension("outputs"),
                session_id.to_string(),
            ))
        });
        let session_dir = state.summary.session_dir.clone();
        let harness_digest = session_dir.as_deref().and_then(|dir| {
            // Cold-boundary inject: after skills (prefix), before goal in query.
            // HarnessDigestInjector fails closed on corrupt JSON (empty omit).
            // Must use the per-session artifact dir: a child sharing the
            // root journal has `sessions/` as its journal parent, whose harness
            // state nothing writes, so persisted memories would never surface
            // in the digest.
            // The digest merges the global harness store (`<home>/harness/`)
            // so memories refined with `global_=True` reach every session.
            let global_dir = devo_util_paths::find_devo_home().ok();
            let digest = match global_dir {
                Some(home) => {
                    devo_harness::HarnessDigestInjector::digest_or_empty_with_global(dir, &home)
                }
                None => devo_harness::HarnessDigestInjector::digest_or_empty(dir),
            };
            if digest.is_empty() {
                None
            } else {
                tracing::info!(
                    bytes = digest.len(),
                    "harness digest injected into turn prompt"
                );
                Some(digest)
            }
        });
        if let (Some(store), Some(path)) = (&output_store, &state.rollout_path) {
            let path = path.clone();
            let session_id = state.summary.session_id();
            match tokio::task::spawn_blocking(move || {
                devo_core::output_replay::read_output_references_for_session(&path, &session_id)
            })
            .await
            {
                Ok(Ok(artifacts)) => store.restore_references(artifacts),
                error => tracing::warn!(?error, "output references could not be restored"),
            }
        }
        // Session-scoped RLM kernel: create on the turn task (not the actor mailbox).
        // Soft-fail when the runtime is unavailable so Discrete sessions still run.
        let kernel_phase_started = std::time::Instant::now();
        tracing::info!(
            pre_kernel_ms = turn_task_started.elapsed().as_millis() as u64,
            kernel_already_spawned = state.kernel.is_some(),
            "turn task: entering kernel phase"
        );
        let execution_surface = runtime_context
            .config_store
            .lock()
            .expect("app config store mutex should not be poisoned")
            .effective_config()
            .tools
            .execution_surface;
        let python_skills = runtime_context
            .refresh_skill_context(&mut state.core)
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "skill catalog unavailable; retaining the previous selection");
                state.core.config.selected_python_skills.clone()
            });
        state.core.config.installed_python_skills.clear();
        let kernel = if agent_tool_policy == devo_protocol::AgentToolPolicy::DenyAll {
            None
        } else if execution_surface == devo_core::ToolExecutionSurface::Discrete {
            tracing::info!("tool execution surface forced Discrete; skipping RLM kernel");
            None
        } else {
            match ensure_kernel_with_skills(
                &state.kernel,
                &state.core.cwd,
                session_dir.as_deref(),
                collaboration_mode,
                &python_skills,
            )
            .await
            {
                Ok((arc, namespace_state, imports)) => {
                    state.core.config.installed_python_skills = imports;
                    // Persist the actual restore outcome so the TUI can show the
                    // same state notice live and when the history is reopened.
                    if let Some(namespace_state) = namespace_state {
                        let (code, message) = match namespace_state {
                            KernelNamespaceRestoreState::Restored => {
                                ("ipythonKernelStateRestored", "Restored Python kernel state")
                            }
                            KernelNamespaceRestoreState::Fresh => {
                                ("ipythonKernelStateFresh", "Started fresh Python kernel")
                            }
                        };
                        self.emit_turn_native_item(
                            session_id,
                            turn_id,
                            devo_protocol::native::item::Item::Warning {
                                code: code.to_string(),
                                message: message.to_string(),
                                retryable: false,
                            },
                        )
                        .await;
                    }
                    state.kernel = Some(Arc::clone(&arc));
                    Some(arc)
                }
                Err(err) => {
                    // A mode transition may have shut down the previous kernel.
                    // Do not retain a stale (or still-writable) session after
                    // a failed Plan spawn.
                    state.kernel = None;
                    tracing::warn!(%err, "RLM kernel unavailable; model tools are disabled for this turn");
                    self.emit_turn_native_item(
                        session_id,
                        turn_id,
                        devo_protocol::native::item::Item::Warning {
                            code: "ipythonKernelUnavailable".to_string(),
                            message: "Python could not start, so local execution tools are unavailable \
                                      for this turn. Check the Devo server log for the startup error."
                                .to_string(),
                            retryable: true,
                        },
                    )
                    .await;
                    None
                }
            }
        };
        tracing::info!(
            kernel_phase_ms = kernel_phase_started.elapsed().as_millis() as u64,
            kernel_ok = kernel.is_some(),
            "turn task: kernel phase completed"
        );
        let permission =
            self.build_permission_checker(session_id, turn_id, permission_mode, permission_profile);
        if let Some(ref kernel) = kernel {
            let host_bridge = Arc::new(super::super::kernel_host_bridge::HostBridge {
                session_id,
                history_events: Some(event_tx.downgrade()),
                turn_id: Some(turn_id),
                cwd: state.core.cwd.clone(),
                session_dir: session_dir.clone(),
                collaboration_mode,
                permission: permission.clone(),
                client_filesystem: Some(Arc::clone(self) as Arc<dyn ClientFilesystem>),
                file_read_ledger: Arc::clone(&state.file_read_ledger),
                sandbox_profile: state.core.config.sandbox_profile.clone(),
                cancel_token: turn_cancel_token.clone(),
                end_turn_requested: Some(Arc::clone(&end_turn_requested)),
                kernel_lifetime: Some(kernel.lifetime_token()),
                mcp_manager: Some(Arc::clone(&mcp_manager)),
                runtime_context: Some(Arc::clone(&runtime_context)),
                agent_scope,
                local_web_search: match &turn_config.web_search {
                    devo_core::ResolvedWebSearchConfig::Local(config) => {
                        serde_json::to_value(config).ok()
                    }
                    _ => None,
                },
                web_routes: super::super::kernel_host_bridge::WebRoutes::for_turn(
                    &runtime_context,
                    &turn_config.web_search,
                    &turn_config.web_fetch,
                ),
                network_proxy: provider_http.proxy_url.clone(),
                network_no_proxy: provider_http.no_proxy.clone(),
                runtime: Arc::downgrade(self),
                model_id: Some(turn_config.model.slug.clone()),
                input_modalities: turn_config.model.input_modalities.clone(),
                context_window: Some(turn_config.model.context_window),
            });
            kernel
                .set_host_handler(Some(super::super::kernel_host::host_handler_for_bridge(
                    host_bridge,
                )))
                .await;
            kernel
                .set_idle_bash_completion_handler(Some(
                    super::super::kernel_idle_bash::for_session(Arc::downgrade(self), session_id),
                ))
                .await;
        }
        // Internal handlers remain available only when the RLM kernel is live.
        // The registry builder and query boundary expose `ipython` alone.
        // A denied child, Discrete configuration, or kernel spawn failure gets
        // no model-facing tools.
        let registry = if kernel.is_some()
            && execution_surface != devo_core::ToolExecutionSurface::Discrete
            && agent_tool_policy != devo_protocol::AgentToolPolicy::DenyAll
        {
            let plan = ToolPlanConfig {
                execution_surface: devo_kernel::ExecutionSurface::Rlm,
                ..Default::default()
            };
            Arc::new(
                devo_core::tools::handlers::build_registry_from_plan_with_session_mcp(
                    &plan,
                    Arc::clone(&mcp_manager),
                    registry.as_ref(),
                )
                .await,
            )
        } else {
            Arc::new(registry.restricted_to_specs(&[]))
        };
        let runtime = ToolRuntime::new_with_context_and_options(
            Arc::clone(&registry),
            permission,
            ToolRuntimeContext {
                session_id,
                turn_id: Some(turn_id),
                cwd: state.core.cwd.clone(),
                agent_scope,
                collaboration_mode,
                agent_coordinator: Some(Arc::clone(self) as Arc<dyn AgentToolCoordinator>),
                client_filesystem: Some(Arc::clone(self) as Arc<dyn ClientFilesystem>),
                file_read_ledger: Arc::clone(&state.file_read_ledger),
                local_web_search: match &turn_config.web_search {
                    devo_core::ResolvedWebSearchConfig::Local(config) => Some(config.clone()),
                    _ => None,
                },
                hooks: hook_context,
                network_proxy: provider_http.proxy_url,
                network_no_proxy: provider_http.no_proxy,
                sandbox_profile: state.core.config.sandbox_profile.clone(),
                sandbox_profile_live,
                kernel,
                python_cell_first_wait_ms: state.summary.settings.python_cell_first_wait_ms,
                live_turn_settings: live_turn_settings.clone(),
                python_cell_watch: Some(Arc::new(
                    crate::runtime::python_cell_watch::ServerPythonCellWatch::new(
                        Arc::clone(self),
                        session_id,
                        turn_id,
                    ),
                )),
                python_cell_completion: Some(Arc::new(
                    crate::runtime::python_cell_watch::ServerPythonCellCompletionHook::new(
                        Arc::clone(self),
                    ),
                )),
                session_dir: session_dir.clone(),
            },
            ToolExecutionOptions {
                output_store: output_store.clone(),
                cancel_token: turn_cancel_token,
                on_tool_execution_start: Some(Arc::new(move |call: ToolCall| {
                    let tool_execution_start_tx = tool_execution_start_tx.clone();
                    Box::pin(async move {
                        enqueue_query_event(
                            &tool_execution_start_tx,
                            QueryEvent::ToolExecutionStart { id: call.id },
                        )
                        .await;
                    })
                })),
                ..ToolExecutionOptions::default()
            },
        );
        // Turn I/O runs on the spawned active-turn task (not the session actor).
        // Race the query against the turn cancel token so interrupt unblocks
        // promptly even when the join handle has not been aborted yet.
        //
        // The stream-loop's biased select! checks the cancel token before every
        // chunk.  On interrupt it breaks immediately, the post-processing stage
        // commits partial assistant/reasoning text to session, then the cancel
        // guard before tool execution skips incomplete tool calls and ends the
        // turn cleanly.  The tool-execution cancel guard already handles the
        // "cancel during tools" case.
        let result = {
            let backend = runtime_context.provider_for_route(turn_config.provider_route.clone());
            let provider = self.usage_ledger.instrumented_provider(
                Arc::clone(&backend),
                session_id,
                Some(turn_id),
                devo_protocol::native::usage::UsagePurpose::TurnQuery,
            );
            let compaction_provider = self.usage_ledger.instrumented_provider(
                backend,
                session_id,
                Some(turn_id),
                devo_protocol::native::usage::UsagePurpose::Compaction,
            );
            let mcp_server_names = if runtime.context().kernel.is_some() {
                match mcp_manager.statuses().await {
                    Ok(statuses) => Some(
                        statuses
                            .into_iter()
                            .filter(|status| {
                                status.startup_state != devo_core::McpStartupState::Disabled
                            })
                            .map(|status| status.server_id.0)
                            .collect(),
                    ),
                    Err(error) => {
                        tracing::warn!(%error, "MCP catalog unavailable; retaining advertised servers");
                        None
                    }
                }
            } else {
                Some(Vec::new())
            };
            let mut query_future = std::pin::pin!(query(
                &mut state.core,
                &turn_config,
                provider,
                registry,
                &runtime,
                Some(callback),
                QueryOptions {
                    completion_review: None,
                    turn_user_inputs,
                    recovery_user_inputs,
                    inbox_boundary: Some({
                        let runtime = Arc::clone(self);
                        Arc::new(move || {
                            let runtime = Arc::clone(&runtime);
                            Box::pin(async move {
                                runtime.claim_inbox_steers(session_id, turn_id).await
                            })
                        })
                    }),
                    agent_identity,
                    output_store,
                    journal: state.rollout_path.as_ref().map(|path| {
                        Arc::new(super::journal::RolloutToolJournal::new(
                            Arc::clone(self),
                            path.clone(),
                            session_id,
                            turn_id,
                        ))
                            as Arc<dyn devo_core::durable_execution::ToolIntentJournal>
                    }),
                    cancel_token: Some(query_cancel_token.clone()),
                    end_turn_requested: Some(end_turn_requested),
                    compaction_provider: Some(compaction_provider),
                    live_settings: live_turn_settings.clone(),
                    live_goal,
                    last_model_request,
                    harness_digest,
                    background_work_results: self.take_background_work_results(session_id),
                    mcp_server_names,
                },
            ));
            tokio::select! {
                biased;
                () = query_cancel_token.cancelled() => {
                    // Give the query a brief window so the stream-loop cancel
                    // check and post-processing commit can complete, then map
                    // any completion (including Aborted from the tool-execution
                    // guard) to the Interrupted status.
                    match tokio::time::timeout(
                        std::time::Duration::from_millis(100),
                        &mut query_future,
                    )
                    .await
                    {
                        Ok(Ok(())) | Ok(Err(devo_core::AgentError::Aborted)) | Err(_) => {
                            Err(devo_core::AgentError::Aborted)
                        }
                        Ok(Err(error)) => Err(error),
                    }
                }
                result = &mut query_future => result,
            }
        };
        if let Err(devo_core::AgentError::Provider(error)) = &result
            && devo_provider::recovery_hint_for_anyhow(error).as_deref()
                == Some(devo_provider::AUTH_HINT)
            && let devo_provider::ProviderRoute::Connection { provider_id, .. } =
                &turn_config.provider_route
        {
            self.notify_provider_auth_stale(
                provider_id.clone(),
                Some(
                    if error.to_string().to_ascii_lowercase().contains("oauth") {
                        "OAuth credential expired or refresh failed; run /login to reconnect"
                            .to_string()
                    } else {
                        "provider rejected the configured credential".to_string()
                    },
                ),
            )
            .await;
        }
        TurnQueryOutcome::from_session(&state.core, result)
    }
}

pub(super) fn push_resolved_user_input(
    session: &mut devo_core::SessionState,
    input: &str,
    input_messages: &[String],
    input_images: &[devo_protocol::PromptImagePart],
) {
    if input_images.is_empty() {
        if input_messages.is_empty() {
            session.push_message(Message::user(input.to_string()));
        } else {
            for input_message in input_messages {
                session.push_message(Message::user(input_message.clone()));
            }
        }
        return;
    }

    let mut content = Vec::new();
    if input_messages.is_empty() {
        if !input.trim().is_empty() {
            content.push(ContentBlock::Text {
                text: input.to_string(),
            });
        }
    } else {
        for input_message in input_messages {
            if !input_message.trim().is_empty() {
                content.push(ContentBlock::Text {
                    text: input_message.clone(),
                });
            }
        }
    }
    for image in input_images {
        content.push(ContentBlock::Image {
            mime_type: image.mime_type.clone(),
            data_base64: image.data_base64.clone(),
        });
    }
    if !content.is_empty() {
        session.push_message(Message {
            role: Role::User,
            content,
        });
    }
}
