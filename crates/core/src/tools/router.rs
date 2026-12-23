use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use devo_config::ResolvedLocalWebSearchConfig;
use devo_protocol::SessionId;
use devo_protocol::TurnId;
use devo_safety::ResourceKind;
use devo_tools::contracts::ToolBudgets;
use devo_tools::contracts::ToolProgress;
use futures::StreamExt;
use futures::future::BoxFuture;
use futures::stream::FuturesUnordered;
use tokio::sync::RwLock;
use tokio::sync::mpsc;
use tracing::info;
use tracing::warn;

use crate::invocation::ToolContent;
use crate::registry::ToolRegistry;
use crate::shell_exec::{requested_workdir, resolve_shell_dirs};
use crate::tool_spec::ToolCapabilityTag;
use crate::tools::deferred_loading::is_subagent_agent_coordination_tool;
use devo_tools::AgentToolCoordinator;
use devo_tools::ClientFilesystem;
use devo_tools::FileReadLedger;
use devo_tools::ToolAgentScope;
use tokio_util::sync::CancellationToken;

type ProgressCallback = dyn Fn(String, ToolProgress) -> BoxFuture<'static, ()> + Send + Sync;
type ProgressCallbackArc = Arc<ProgressCallback>;
type CompletionCallback = dyn Fn(ToolCallResult) -> BoxFuture<'static, ()> + Send + Sync;
type CompletionCallbackArc = Arc<CompletionCallback>;
type ExecutionStartCallback = dyn Fn(ToolCall) -> BoxFuture<'static, ()> + Send + Sync;
type ExecutionStartCallbackArc = Arc<ExecutionStartCallback>;
type PermissionFuture = futures::future::BoxFuture<'static, Result<PermissionGrant, String>>;
type PermissionCheckFn = dyn Fn(ToolPermissionRequest) -> PermissionFuture + Send + Sync;
const PROGRESS_DRAIN_GRACE_MS: u64 = 50;
/// Content written into a tool-result item when a tool is cancelled mid-execution.
pub const INTERRUPTED_TOOL_RESULT_MESSAGE: &str = "tool execution was interrupted";

#[derive(Debug, Clone)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: serde_json::Value,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ToolOutputKind {
    #[default]
    Ordinary,
    ArtifactPage,
}

#[derive(Debug, Clone)]
pub struct ToolCallResult {
    pub output_artifacts: Vec<devo_tools::output_store::OutputArtifact>,
    pub output_kind: ToolOutputKind,
    pub tool_use_id: String,
    pub content: ToolContent,
    pub is_error: bool,
    pub display_content: Option<String>,
    /// Vision attachments to inject next to the tool_result string payload.
    pub images: Vec<devo_tools::contracts::ToolResultImage>,
}

impl ToolCallResult {
    pub fn success(tool_use_id: &str, content: ToolContent) -> Self {
        ToolCallResult {
            output_artifacts: Vec::new(),
            output_kind: ToolOutputKind::Ordinary,
            tool_use_id: tool_use_id.to_string(),
            content,
            is_error: false,
            display_content: None,
            images: Vec::new(),
        }
    }

    pub fn error(tool_use_id: &str, message: &str) -> Self {
        ToolCallResult {
            output_artifacts: Vec::new(),
            output_kind: ToolOutputKind::Ordinary,
            tool_use_id: tool_use_id.to_string(),
            content: ToolContent::Text(message.to_string()),
            is_error: true,
            display_content: None,
            images: Vec::new(),
        }
    }
}

pub struct ToolRuntime {
    registry: Arc<ToolRegistry>,
    permission: PermissionChecker,
    gate: RwLock<()>,
    context: ToolRuntimeContext,
    execution_options: ToolExecutionOptions,
}

#[derive(Clone, Copy)]
enum ExecutionTarget {
    Inline,
    HostBash,
}

impl ToolRuntime {
    pub fn new(registry: Arc<ToolRegistry>, permission: PermissionChecker) -> Self {
        ToolRuntime {
            registry,
            permission,
            gate: RwLock::new(()),
            context: ToolRuntimeContext::default(),
            execution_options: ToolExecutionOptions::default(),
        }
    }

    pub fn new_with_context(
        registry: Arc<ToolRegistry>,
        permission: PermissionChecker,
        context: ToolRuntimeContext,
    ) -> Self {
        ToolRuntime {
            registry,
            permission,
            gate: RwLock::new(()),
            context,
            execution_options: ToolExecutionOptions::default(),
        }
    }

    pub fn new_with_context_and_options(
        registry: Arc<ToolRegistry>,
        permission: PermissionChecker,
        context: ToolRuntimeContext,
        execution_options: ToolExecutionOptions,
    ) -> Self {
        ToolRuntime {
            registry,
            permission,
            gate: RwLock::new(()),
            context,
            execution_options,
        }
    }

    /// Create an execution view that exposes only selected handlers while keeping
    /// this runtime's permission policy, context, and execution options.
    pub fn restricted_to_specs(&self, names: &[&str]) -> Self {
        Self {
            registry: Arc::new(self.registry.restricted_to_specs(names)),
            permission: self.permission.clone(),
            gate: RwLock::new(()),
            context: self.context.clone(),
            execution_options: self.execution_options.clone(),
        }
    }

    pub fn new_without_permissions(registry: Arc<ToolRegistry>) -> Self {
        ToolRuntime {
            registry,
            permission: PermissionChecker::always_allow(),
            gate: RwLock::new(()),
            context: ToolRuntimeContext::default(),
            execution_options: ToolExecutionOptions::default(),
        }
    }

    pub fn cancel_token(&self) -> &CancellationToken {
        &self.execution_options.cancel_token
    }

    /// Immutable capability context for host-request adapters outside the tool registry.
    pub fn context(&self) -> &ToolRuntimeContext {
        &self.context
    }

    /// Reuse this runtime's authorization policy for host-owned operations.
    pub fn permission_checker(&self) -> &PermissionChecker {
        &self.permission
    }

    pub async fn execute_batch(&self, calls: &[ToolCall]) -> Vec<ToolCallResult> {
        self.execute_batch_inner(
            calls, /*on_progress*/ None, /*on_completion*/ None,
        )
        .await
    }

    pub async fn execute_batch_streaming(
        &self,
        calls: &[ToolCall],
        on_progress: impl Fn(String, ToolProgress) -> BoxFuture<'static, ()> + Send + Sync + 'static,
    ) -> Vec<ToolCallResult> {
        self.execute_batch_inner(
            calls,
            Some(Box::new(on_progress)),
            /*on_completion*/ None,
        )
        .await
    }

    pub async fn execute_batch_streaming_with_completion(
        &self,
        calls: &[ToolCall],
        on_progress: impl Fn(String, ToolProgress) -> BoxFuture<'static, ()> + Send + Sync + 'static,
        on_completion: impl Fn(ToolCallResult) -> BoxFuture<'static, ()> + Send + Sync + 'static,
    ) -> Vec<ToolCallResult> {
        self.execute_batch_inner(
            calls,
            Some(Box::new(on_progress)),
            Some(Box::new(on_completion)),
        )
        .await
    }

    async fn execute_batch_inner(
        &self,
        calls: &[ToolCall],
        on_progress: Option<Box<ProgressCallback>>,
        on_completion: Option<Box<CompletionCallback>>,
    ) -> Vec<ToolCallResult> {
        // Wrap the Box in an Arc so it can be shared across spawned tasks
        let on_progress: Option<ProgressCallbackArc> = on_progress.map(Arc::from);
        let on_completion: Option<CompletionCallbackArc> = on_completion.map(Arc::from);

        let mut indexed_results = Vec::with_capacity(calls.len());

        let (parallel, exclusive): (Vec<_>, Vec<_>) =
            calls.iter().enumerate().partition(|(_, call)| {
                let tool_name = canonical_tool_name(&self.registry, &call.name);
                self.registry.supports_parallel(tool_name)
            });

        if !parallel.is_empty() {
            let _guard = self.gate.read().await;
            let mut futures: FuturesUnordered<_> = parallel
                .iter()
                .map(|(index, call)| {
                    let on_progress = on_progress.clone();
                    async move { (*index, self.execute_single(call, &on_progress).await) }
                })
                .collect();
            while let Some((index, result)) = futures.next().await {
                if let Some(callback) = &on_completion {
                    callback(result.clone()).await;
                }
                indexed_results.push((index, result));
            }
        }

        for (index, call) in exclusive {
            let _guard = self.gate.write().await;
            let result = self.execute_single(call, &on_progress).await;
            if let Some(callback) = &on_completion {
                callback(result.clone()).await;
            }
            indexed_results.push((index, result));
        }

        indexed_results.sort_by_key(|(index, _)| *index);
        indexed_results
            .into_iter()
            .map(|(_, result)| result)
            .collect()
    }

    pub fn agent_scope(&self) -> ToolAgentScope {
        self.context.agent_scope
    }

    /// Authorize a host shell through the normal tool pipeline before returning a handle.
    pub async fn start_host_bash(
        &self,
        request_id: String,
        input: serde_json::Value,
    ) -> ToolCallResult {
        self.execute_single_target(
            &ToolCall {
                id: request_id,
                name: "bash".to_string(),
                input,
            },
            &None,
            ExecutionTarget::HostBash,
        )
        .await
    }

    /// Inspect or cancel shell handles scoped to this runtime's session.
    pub fn control_host_bash(&self, action: &str, params: &serde_json::Value) -> serde_json::Value {
        super::host_bash::control(self.context.session_id.as_str(), action, params)
    }

    /// Control an admitted interactive task owned by this session.
    pub async fn interact_host_bash(
        &self,
        action: &str,
        params: &serde_json::Value,
    ) -> serde_json::Value {
        super::host_bash::control_async(self.context.session_id.as_str(), action, params).await
    }

    pub(crate) async fn execute_single(
        &self,
        call: &ToolCall,
        on_progress: &Option<ProgressCallbackArc>,
    ) -> ToolCallResult {
        self.execute_single_target(call, on_progress, ExecutionTarget::Inline)
            .await
    }

    async fn execute_single_target(
        &self,
        call: &ToolCall,
        on_progress: &Option<ProgressCallbackArc>,
        target: ExecutionTarget,
    ) -> ToolCallResult {
        let tool_name = canonical_tool_name(&self.registry, &call.name);
        if self.context.agent_scope == ToolAgentScope::Subagent
            && (is_subagent_agent_coordination_tool(&call.name)
                || is_subagent_agent_coordination_tool(tool_name))
        {
            return ToolCallResult::error(
                &call.id,
                "sub-agents cannot use parent-agent coordination tools",
            );
        }
        if let Some(reason) = super::hook_events::pre_tool_use_block_reason(
            self.context.hooks.as_ref(),
            call,
            tool_name,
        )
        .await
        {
            super::hook_events::post_tool_use_failure(
                self.context.hooks.as_ref(),
                call,
                tool_name,
                &reason,
            )
            .await;
            return ToolCallResult::error(&call.id, &format!("blocked by hook: {reason}"));
        }
        let tool = match self
            .registry
            .get(tool_name)
            .or_else(|| self.registry.get(&call.name))
        {
            Some(t) => t.clone(),
            None => {
                warn!(tool = %call.name, "tool not found");
                let message = format!("unknown tool: {}", call.name);
                super::hook_events::post_tool_use_failure(
                    self.context.hooks.as_ref(),
                    call,
                    tool_name,
                    &message,
                )
                .await;
                return ToolCallResult::error(&call.id, &message);
            }
        };

        if tool_name == "read"
            && let Some(store) = &self.execution_options.output_store
            && let Some(path) = call.input["filePath"].as_str()
        {
            match store.read(Path::new(path), &call.input) {
                Ok(Some(text)) => {
                    let mut result = ToolCallResult::success(&call.id, ToolContent::Text(text));
                    result.output_kind = ToolOutputKind::ArtifactPage;
                    return result;
                }
                Ok(None) => {}
                Err(error) => {
                    return ToolCallResult::error(
                        &call.id,
                        &format!("output artifact read failed: {error}"),
                    );
                }
            }
        }

        let mut sandbox_profile = match &self.context.sandbox_profile_live {
            Some(live) => live
                .lock()
                .expect("sandbox profile live mutex poisoned")
                .clone(),
            None => self.context.sandbox_profile.clone(),
        };
        let mut already_bypassed_sandbox = sandbox_profile_is_inactive(sandbox_profile.as_deref());
        // `already_approved`: only user/session/auto-review approvals unlock
        // a silent unsandbox retry after SANDBOX_DENIED (UnlessTrusted). Policy
        // Allow without asking stays false so denial surfaces for require_escalated.
        let mut already_approved = false;
        let permission_request = match self.permission_request_for_call(call, tool_name) {
            Ok(request) => request,
            Err(reason) => {
                let message = format!("invalid sandbox permission request: {reason}");
                super::hook_events::post_tool_use_failure(
                    self.context.hooks.as_ref(),
                    call,
                    tool_name,
                    &message,
                )
                .await;
                return ToolCallResult::error(&call.id, &message);
            }
        };
        let mut sandbox_permission_overlay = None;
        if let Some(request) = permission_request {
            match self.permission.check(request).await {
                Ok(grant) => {
                    already_approved = grant.already_approved;
                    sandbox_permission_overlay = grant.sandbox_permission_overlay.clone();
                    if grant.bypass_sandbox {
                        // `unsandboxed_execution_allowed`: deny-read policies
                        // must stay sandboxed even after escalation approval.
                        if devo_sandbox::unsandboxed_execution_allowed(
                            sandbox_profile.as_deref(),
                            &self.context.cwd,
                        ) {
                            sandbox_profile = Some("off".to_string());
                            already_bypassed_sandbox = true;
                        } else {
                            info!(
                                tool = %tool_name,
                                id = %call.id,
                                "keeping sandbox after escalation because profile has deny-read paths"
                            );
                        }
                    }
                }
                Err(reason) => {
                    let message = format!("permission denied: {reason}");
                    super::hook_events::post_tool_use_failure(
                        self.context.hooks.as_ref(),
                        call,
                        tool_name,
                        &message,
                    )
                    .await;
                    return ToolCallResult::error(&call.id, &message);
                }
            }
        }

        if let Some(callback) = &self.execution_options.on_tool_execution_start {
            callback(call.clone()).await;
        }
        info!(tool = %tool_name, id = %call.id, "executing tool");
        // Anchor for the cancel message below: the model is told how long an
        // interrupted call had been running so it can reason about hangs.
        let tool_started_at = std::time::Instant::now();

        let build_ctx = |sandbox_profile: Option<String>| crate::contracts::ToolContext {
            output_store: self.execution_options.output_store.clone(),
            tool_call_id: crate::invocation::ToolCallId(call.id.clone()),
            session_id: self.context.session_id,
            turn_id: self.context.turn_id,
            workspace_root: self.context.cwd.clone(),
            budgets: self.execution_options.budgets,
            cancel_token: self.execution_options.cancel_token.clone(),
            agent_scope: self.context.agent_scope,
            collaboration_mode: self.context.collaboration_mode,
            agent_coordinator: self.context.agent_coordinator.clone(),
            client_filesystem: self.context.client_filesystem.clone(),
            file_read_ledger: Some(Arc::clone(&self.context.file_read_ledger)),
            network_proxy: self.context.network_proxy.clone(),
            network_no_proxy: self.context.network_no_proxy.clone(),
            sandbox_profile,
            sandbox_permission_overlay: sandbox_permission_overlay.clone(),
            kernel: self.context.active_kernel(),
            python_cell_first_wait_ms: self
                .context
                .live_turn_settings
                .as_ref()
                .and_then(|live| {
                    live.lock()
                        .ok()
                        .and_then(|guard| guard.python_cell_first_wait_ms)
                })
                .or(self.context.python_cell_first_wait_ms),
            python_cell_watch: self.context.python_cell_watch.clone(),
            python_cell_completion: self.context.python_cell_completion.clone(),
            session_dir: self.context.session_dir.clone(),
        };

        let (progress_sender, progress_task) = match on_progress {
            Some(callback) => {
                let (progress_tx, mut progress_rx) = mpsc::unbounded_channel::<ToolProgress>();
                let callback = Arc::clone(callback);
                let tool_use_id = call.id.clone();
                let task = tokio::spawn(async move {
                    while let Some(progress) = progress_rx.recv().await {
                        callback(tool_use_id.clone(), progress).await;
                    }
                });
                (Some(progress_tx), Some(task))
            }
            None => (None, None),
        };

        let input = self.input_for_tool_call(tool_name, &call.input);
        let cancel_token = self.execution_options.cancel_token.clone();
        let result = tokio::select! {
            biased;
            () = cancel_token.cancelled() => {
                // Dropping the handle future alone does not stop the Python cell;
                // interrupt the session kernel so long bash/sleep ends promptly.
                if let Some(kernel) = self.context.active_kernel() {
                    let _ = kernel.interrupt(None).await;
                }
                Err(crate::contracts::ToolCallError::Cancelled)
            }
            result = async {
                match target {
                    ExecutionTarget::Inline => tool.handle(build_ctx(sandbox_profile.clone()), input.clone(), progress_sender).await,
                    ExecutionTarget::HostBash => {
                        let retry = if !already_bypassed_sandbox && already_approved
                            && sandbox_permission_overlay.is_none()
                            && devo_sandbox::unsandboxed_execution_allowed(sandbox_profile.as_deref(), &self.context.cwd)
                        {
                            super::host_bash::SandboxRetry::ApprovedDenial
                        } else {
                            super::host_bash::SandboxRetry::Never
                        };
                        let kernel_lifetime = self.context.active_kernel().map(|kernel| kernel.lifetime_token());
                        let reply = super::host_bash::start(build_ctx(sandbox_profile.clone()), input.clone(), retry, kernel_lifetime);
                        if reply["status"] == "error" {
                            Err(crate::contracts::ToolCallError::ExecutionFailed(reply["error"].as_str().unwrap_or("host bash start failed").to_string()))
                        } else {
                            Ok(crate::contracts::ToolResult::success(crate::contracts::ToolResultContent::Json(reply["result"].clone()), "host bash started"))
                        }
                    }
                }
            } => result,
        };

        // UnlessTrusted-style failure upgrade (tool orchestrator):
        // only silently retry sandbox-off once when this call was already
        // user-/session-/auto-review-approved. Otherwise return the denial so
        // the model can re-call with `sandbox_permissions: require_escalated`.
        // Deny-read profiles never silent-unsandbox (`unsandboxed_execution_allowed`).
        let result = match result {
            Ok(output)
                if !already_bypassed_sandbox
                    && already_approved
                    && is_shell_family_tool(tool_name)
                    && tool_result_is_sandbox_denied(&output) =>
            {
                if !devo_sandbox::unsandboxed_execution_allowed(
                    sandbox_profile.as_deref(),
                    &self.context.cwd,
                ) || sandbox_permission_overlay.is_some()
                {
                    info!(
                        tool = %tool_name,
                        id = %call.id,
                        "skipping unsandbox retry after SANDBOX_DENIED because the request must remain sandboxed"
                    );
                    Ok(output)
                } else {
                    info!(
                        tool = %tool_name,
                        id = %call.id,
                        "retrying tool without sandbox after SANDBOX_DENIED (already approved)"
                    );
                    tokio::select! {
                        biased;
                        () = cancel_token.cancelled() => {
                            Err(crate::contracts::ToolCallError::Cancelled)
                        }
                        result = tool.handle(
                            build_ctx(Some("off".to_string())),
                            input,
                            None,
                        ) => result,
                    }
                }
            }
            other => other,
        };

        if let Some(progress_task) = progress_task
            && tokio::time::timeout(
                Duration::from_millis(PROGRESS_DRAIN_GRACE_MS),
                progress_task,
            )
            .await
            .is_err()
        {
            warn!(tool = %tool_name, id = %call.id, "timed out draining tool progress");
        }

        match result {
            Ok(output) => {
                let content = match output.content {
                    crate::contracts::ToolResultContent::Text(text) => {
                        crate::invocation::ToolContent::Text(text)
                    }
                    crate::contracts::ToolResultContent::Json(json) => {
                        crate::invocation::ToolContent::Json(json)
                    }
                    crate::contracts::ToolResultContent::Mixed { text, json } => {
                        crate::invocation::ToolContent::Mixed { text, json }
                    }
                };
                let is_error = matches!(
                    output.structured_status,
                    crate::contracts::ToolTerminalStatus::Failed(_)
                        | crate::contracts::ToolTerminalStatus::Denied { .. }
                        | crate::contracts::ToolTerminalStatus::BlockedByMode { .. }
                );
                let result = ToolCallResult {
                    output_artifacts: output.output_artifacts,
                    output_kind: ToolOutputKind::Ordinary,
                    tool_use_id: call.id.clone(),
                    content,
                    is_error,
                    display_content: output.display_content,
                    images: output.images,
                };
                if result.is_error {
                    super::hook_events::post_tool_use_failure(
                        self.context.hooks.as_ref(),
                        call,
                        tool_name,
                        &result.content.clone().into_string(),
                    )
                    .await;
                } else {
                    super::hook_events::post_tool_use(
                        self.context.hooks.as_ref(),
                        call,
                        tool_name,
                        &result,
                    )
                    .await;
                }
                result
            }
            Err(crate::contracts::ToolCallError::Cancelled) => {
                let elapsed_ms = tool_started_at.elapsed().as_millis();
                let message = format!("{INTERRUPTED_TOOL_RESULT_MESSAGE} after {elapsed_ms}ms");
                super::hook_events::post_tool_use_failure(
                    self.context.hooks.as_ref(),
                    call,
                    tool_name,
                    &message,
                )
                .await;
                ToolCallResult::error(&call.id, &message)
            }
            Err(e) => {
                let message = e.to_string();
                super::hook_events::post_tool_use_failure(
                    self.context.hooks.as_ref(),
                    call,
                    tool_name,
                    &message,
                )
                .await;
                ToolCallResult::error(&call.id, &message)
            }
        }
    }

    fn input_for_tool_call(&self, tool_name: &str, input: &serde_json::Value) -> serde_json::Value {
        if tool_name != "web_search" {
            return input.clone();
        }
        let mut input = input.clone();
        if let Some(config) = &self.context.local_web_search
            && let Some(object) = input.as_object_mut()
            && let Ok(value) = serde_json::to_value(config)
        {
            object.insert("__devo_local_web_search".to_string(), value);
        }
        input
    }

    fn permission_request_for_call(
        &self,
        call: &ToolCall,
        tool_name: &str,
    ) -> Result<Option<ToolPermissionRequest>, String> {
        let Some(spec) = self.registry.spec(tool_name) else {
            return Ok(None);
        };
        let resource = resource_kind_for_tool(tool_name, &spec.capability_tags);
        let needs_permission = spec.execution_mode == crate::tool_spec::ToolExecutionMode::Mutating
            || resource_requires_permission(&resource);
        if !needs_permission {
            return Ok(None);
        }

        // Shell approvals, command matching, and the child spawn must name the
        // same canonical directory. Resolve relative workdirs against the
        // session workspace, never the process cwd.
        let approval_cwd = if matches!(tool_name, "bash" | "shell_command" | "exec_command") {
            let requested = requested_workdir(&call.input)
                .map_err(|error| format!("invalid workdir: {error}"))?;
            resolve_shell_dirs(&self.context.cwd, requested)
                .map_err(|error| format!("invalid workdir: {error}"))?
                .cwd
        } else {
            self.context.cwd.clone()
        };

        let path = path_for_tool_input(tool_name, &call.input, &approval_cwd);
        let host = host_for_tool_input(tool_name, &call.input);
        let target = target_for_tool_input(tool_name, &call.input);
        let command_prefix = command_prefix_for_tool_input(tool_name, &call.input);
        let command_argv =
            command_str_for_tool_input(tool_name, &call.input).and_then(safe_shell_argv);
        let command_pattern = command_str_for_tool_input(tool_name, &call.input)
            .and_then(|command| generalize_command_pattern(command, &approval_cwd));
        let mut action_summary =
            crate::tool_summary::tool_summary(tool_name, &call.input, &approval_cwd);
        let (command_prefix, command_pattern) = if matches!(tool_name, "bash" | "shell_command")
            && call.input.get("mode").is_some()
            && super::host_bash::BashMode::parse(&call.input)? != super::host_bash::BashMode::Pipe
        {
            action_summary = format!(
                "Start persistent interactive process (subsequent input may execute commands): {action_summary}"
            );
            (None, None)
        } else {
            (command_prefix, command_pattern)
        };
        Ok(Some(ToolPermissionRequest {
            tool_call_id: call.id.clone(),
            tool_name: tool_name.to_string(),
            input: call.input.clone(),
            cwd: approval_cwd,
            session_id: self.context.session_id,
            turn_id: self.context.turn_id,
            resource,
            action_summary,
            justification: justification_for_tool_input(&call.input),
            path,
            host,
            target,
            command_prefix,
            command_argv,
            command_pattern,
            sandbox_permissions: sandbox_permission_request_from_input(&call.input)?,
        }))
    }
}

fn canonical_tool_name<'a>(registry: &ToolRegistry, tool_name: &'a str) -> &'a str {
    match tool_name {
        "bash" if registry.spec("shell_command").is_some() => "shell_command",
        "glob" if registry.spec("find").is_some() => "find",
        "websearch" | "web-search" if registry.spec("web_search").is_some() => "web_search",
        "web_fetch" | "web-fetch" | "fetch_url" | "fetch-url"
            if registry.spec("webfetch").is_some() =>
        {
            "webfetch"
        }
        _ => tool_name,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxPermissionRequest {
    Default,
    AdditionalPermissions(AdditionalSandboxPermissions),
    FullEscalation,
}

impl SandboxPermissionRequest {
    pub fn requests_escalation(&self) -> bool {
        !matches!(self, Self::Default)
    }

    pub fn bypasses_sandbox(&self) -> bool {
        matches!(self, Self::FullEscalation)
    }

    pub fn overlay(&self) -> Option<AdditionalSandboxPermissions> {
        match self {
            Self::AdditionalPermissions(permissions) => Some(permissions.clone()),
            Self::Default | Self::FullEscalation => None,
        }
    }
}

pub type AdditionalSandboxPermissions = devo_tools::SandboxPermissionOverlay;
pub type NetworkPermission = devo_tools::SandboxNetworkPermission;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PermissionGrant {
    /// When true, this invocation must run with sandbox profile off/None.
    pub bypass_sandbox: bool,
    /// When true, a user (or session-cache / auto-review) approval already
    /// covered this call — `already_approved`. Policy Allow without
    /// asking leaves this false.
    pub already_approved: bool,
    /// Additional capabilities to merge into the active sandbox profile.
    pub sandbox_permission_overlay: Option<AdditionalSandboxPermissions>,
}

impl PermissionGrant {
    /// Grant from an interactive (or session-cache / auto-review) approval.
    pub fn from_approval(request: &SandboxPermissionRequest) -> Self {
        Self {
            bypass_sandbox: request.bypasses_sandbox(),
            already_approved: true,
            sandbox_permission_overlay: request.overlay(),
        }
    }
}

#[derive(Clone)]
pub struct PermissionChecker {
    inner: Arc<PermissionCheckFn>,
}

impl PermissionChecker {
    pub fn new<F>(check: F) -> Self
    where
        F: Fn(ToolPermissionRequest) -> PermissionFuture + Send + Sync + 'static,
    {
        PermissionChecker {
            inner: Arc::new(check),
        }
    }

    pub fn always_allow() -> Self {
        PermissionChecker::new(|_| Box::pin(async { Ok(PermissionGrant::default()) }))
    }

    pub async fn check(&self, request: ToolPermissionRequest) -> Result<PermissionGrant, String> {
        (self.inner)(request).await
    }
}

#[derive(Clone)]
pub struct ToolRuntimeContext {
    pub session_id: SessionId,
    pub turn_id: Option<TurnId>,
    pub cwd: PathBuf,
    pub agent_scope: ToolAgentScope,
    pub collaboration_mode: devo_protocol::CollaborationMode,
    pub agent_coordinator: Option<Arc<dyn AgentToolCoordinator>>,
    pub client_filesystem: Option<Arc<dyn ClientFilesystem>>,
    pub file_read_ledger: Arc<FileReadLedger>,
    pub local_web_search: Option<ResolvedLocalWebSearchConfig>,
    pub hooks: Option<crate::hooks::HookRuntimeContext>,
    pub network_proxy: Option<String>,
    pub network_no_proxy: Option<String>,
    /// Active sandbox profile name for child processes spawned by tools.
    pub sandbox_profile: Option<String>,
    /// Live sandbox profile handle shared with the session's settings
    /// override channel (L2-DES-CONV-002 Phase 3). When present, each tool
    /// call reads the profile from this handle instead of the turn-start
    /// snapshot in `sandbox_profile`, so a mid-turn settings change takes
    /// effect at the next spawn.
    pub sandbox_profile_live: Option<Arc<std::sync::Mutex<Option<String>>>>,
    /// Session-scoped RLM kernel (spike / RLM surface).
    pub kernel: Option<Arc<devo_kernel::KernelSession>>,
    /// First foreground wait before Python cell wait-policy (ms). `None` → default 180s.
    pub python_cell_first_wait_ms: Option<u64>,
    /// Live settings shared with the turn (mid-turn first-wait overrides).
    pub live_turn_settings: Option<crate::query::SharedLiveTurnSettings>,
    /// Optional mid-tool wait-policy decider.
    pub python_cell_watch: Option<Arc<dyn devo_tools::PythonCellWatch>>,
    /// Optional completion hook for backgrounded Python cells.
    pub python_cell_completion: Option<Arc<dyn devo_tools::PythonCellCompletionHook>>,
    /// Session artifact directory for RLM kernel dill snapshot/restore.
    pub session_dir: Option<PathBuf>,
}

impl ToolRuntimeContext {
    /// A headless wait policy may have retired the original kernel.
    pub fn active_kernel(&self) -> Option<Arc<devo_kernel::KernelSession>> {
        self.python_cell_watch
            .as_ref()
            .and_then(|watch| watch.replacement_kernel())
            .or_else(|| self.kernel.clone())
    }
}

impl Default for ToolRuntimeContext {
    fn default() -> Self {
        Self {
            session_id: SessionId::from(""),
            turn_id: None,
            cwd: PathBuf::new(),
            agent_scope: ToolAgentScope::default(),
            collaboration_mode: devo_protocol::CollaborationMode::default(),
            agent_coordinator: None,
            client_filesystem: None,
            file_read_ledger: Arc::new(FileReadLedger::new()),
            local_web_search: None,
            hooks: None,
            network_proxy: None,
            network_no_proxy: None,
            sandbox_profile: None,
            sandbox_profile_live: None,
            kernel: None,
            python_cell_first_wait_ms: None,
            live_turn_settings: None,
            python_cell_watch: None,
            python_cell_completion: None,
            session_dir: None,
        }
    }
}

impl std::fmt::Debug for ToolRuntimeContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ToolRuntimeContext")
            .field("session_id", &self.session_id)
            .field("turn_id", &self.turn_id)
            .field("cwd", &self.cwd)
            .field("agent_scope", &self.agent_scope)
            .field("collaboration_mode", &self.collaboration_mode)
            .field(
                "agent_coordinator",
                &self.agent_coordinator.as_ref().map(|_| "<configured>"),
            )
            .field(
                "client_filesystem",
                &self.client_filesystem.as_ref().map(|_| "<configured>"),
            )
            .field("file_read_ledger", &"<configured>")
            .field(
                "local_web_search",
                &self
                    .local_web_search
                    .as_ref()
                    .map(|config| &config.provider_id),
            )
            .field("hooks", &self.hooks.as_ref().map(|_| "<configured>"))
            .field(
                "network_proxy",
                &self.network_proxy.as_ref().map(|_| "<configured>"),
            )
            .field(
                "network_no_proxy",
                &self.network_no_proxy.as_ref().map(|_| "<configured>"),
            )
            .finish()
    }
}

#[derive(Clone)]
pub struct ToolExecutionOptions {
    pub output_store: Option<Arc<devo_tools::output_store::OutputStore>>,
    pub budgets: ToolBudgets,
    pub cancel_token: CancellationToken,
    pub on_tool_execution_start: Option<ExecutionStartCallbackArc>,
}

impl std::fmt::Debug for ToolExecutionOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ToolExecutionOptions")
            .field("budgets", &self.budgets)
            .field("cancel_token", &self.cancel_token)
            .field(
                "on_tool_execution_start",
                &self
                    .on_tool_execution_start
                    .as_ref()
                    .map(|_| "<configured>"),
            )
            .finish()
    }
}

impl Default for ToolExecutionOptions {
    fn default() -> Self {
        Self {
            output_store: None,
            budgets: ToolBudgets {
                output_limit_bytes: 32 * 1024,
                wall_time_limit_ms: Some(6_000),
            },
            cancel_token: CancellationToken::new(),
            on_tool_execution_start: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ToolPermissionRequest {
    pub tool_call_id: String,
    pub tool_name: String,
    pub input: serde_json::Value,
    pub cwd: PathBuf,
    pub session_id: SessionId,
    pub turn_id: Option<TurnId>,
    pub resource: ResourceKind,
    pub action_summary: String,
    pub justification: Option<String>,
    pub path: Option<PathBuf>,
    pub host: Option<String>,
    pub target: Option<String>,
    pub command_prefix: Option<Vec<String>>,
    /// Shell argv for the command after safety screening (no metacharacters,
    /// no leading env assignment); used to match session command patterns.
    pub command_argv: Option<Vec<String>>,
    /// Generalized command pattern (e.g. `git add *`) offered as the
    /// session-scoped approval grant for shell tools.
    pub command_pattern: Option<Vec<String>>,
    pub sandbox_permissions: SandboxPermissionRequest,
}

fn resource_kind_for_tool(tool_name: &str, tags: &[ToolCapabilityTag]) -> ResourceKind {
    if tags
        .iter()
        .any(|tag| matches!(tag, ToolCapabilityTag::NetworkAccess))
    {
        return ResourceKind::Network;
    }
    if tags
        .iter()
        .any(|tag| matches!(tag, ToolCapabilityTag::ExecuteProcess))
    {
        return ResourceKind::ShellExec;
    }
    if tags
        .iter()
        .any(|tag| matches!(tag, ToolCapabilityTag::WriteFiles))
    {
        return ResourceKind::FileWrite;
    }
    if tags.iter().any(|tag| {
        matches!(
            tag,
            ToolCapabilityTag::ReadFiles | ToolCapabilityTag::SearchWorkspace
        )
    }) {
        return ResourceKind::FileRead;
    }
    ResourceKind::Custom(tool_name.to_string())
}

fn resource_requires_permission(resource: &ResourceKind) -> bool {
    matches!(
        resource,
        ResourceKind::FileRead
            | ResourceKind::FileWrite
            | ResourceKind::ShellExec
            | ResourceKind::Network
    )
}

fn path_for_tool_input(tool_name: &str, input: &serde_json::Value, cwd: &Path) -> Option<PathBuf> {
    let raw = match tool_name {
        "read" | "write" | "edit" => input
            .get("filePath")
            .and_then(serde_json::Value::as_str)
            .or_else(|| input.get("path").and_then(serde_json::Value::as_str)),
        "lsp" => input
            .get("filePath")
            .and_then(serde_json::Value::as_str)
            .or_else(|| input.get("path").and_then(serde_json::Value::as_str))
            .or_else(|| input.get("file_path").and_then(serde_json::Value::as_str))
            .or(Some(".")),
        "find" | "grep" | "glob" => input
            .get("path")
            .and_then(serde_json::Value::as_str)
            .or(Some(".")),
        _ => None,
    }?;
    let path = PathBuf::from(raw);
    Some(if path.is_absolute() {
        path
    } else {
        cwd.join(path)
    })
}

fn host_for_tool_input(tool_name: &str, input: &serde_json::Value) -> Option<String> {
    match tool_name {
        "webfetch" | "web_fetch" | "web-fetch" | "fetch_url" | "fetch-url" => input
            .get("url")
            .and_then(serde_json::Value::as_str)
            .and_then(host_from_url),
        "web_search" | "websearch" | "web-search" => input
            .get("query")
            .and_then(serde_json::Value::as_str)
            .map(|_| "web_search".to_string()),
        _ => None,
    }
}

fn host_from_url(url: &str) -> Option<String> {
    let after_scheme = url.split_once("://").map_or(url, |(_, rest)| rest);
    after_scheme
        .split('/')
        .next()
        .and_then(|host| (!host.is_empty()).then(|| host.to_string()))
}

fn target_for_tool_input(tool_name: &str, input: &serde_json::Value) -> Option<String> {
    match tool_name {
        "bash" | "shell_command" => input
            .get("command")
            .or_else(|| input.get("cmd"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        "exec_command" => input
            .get("cmd")
            .or_else(|| input.get("command"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        "webfetch" | "web_fetch" | "web-fetch" | "fetch_url" | "fetch-url" => input
            .get("url")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        "web_search" | "websearch" | "web-search" => input
            .get("query")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        _ => None,
    }
}

/// Derive a screened command-prefix suggestion using the shell tool policy.
pub fn command_prefix_for_tool_input(
    tool_name: &str,
    input: &serde_json::Value,
) -> Option<Vec<String>> {
    if crate::tools::tool_accepts_sandbox_escalation_fields(tool_name)
        && let Some(prefix_rule) = input.get("prefix_rule").and_then(prefix_rule_from_value)
    {
        if crate::tools::exec_policy_amend::is_banned_prefix_suggestion(&prefix_rule) {
            return None;
        }
        return Some(prefix_rule);
    }

    let command = command_str_for_tool_input(tool_name, input)?;
    command_prefix(command)
}

fn command_str_for_tool_input<'a>(
    tool_name: &str,
    input: &'a serde_json::Value,
) -> Option<&'a str> {
    match tool_name {
        "bash" | "shell_command" => input
            .get("command")
            .or_else(|| input.get("cmd"))
            .and_then(serde_json::Value::as_str),
        "exec_command" => input
            .get("cmd")
            .or_else(|| input.get("command"))
            .and_then(serde_json::Value::as_str),
        _ => None,
    }
}

fn prefix_rule_from_value(value: &serde_json::Value) -> Option<Vec<String>> {
    let prefix = value
        .as_array()?
        .iter()
        .map(serde_json::Value::as_str)
        .collect::<Option<Vec<_>>>()?;
    (!prefix.is_empty()).then(|| prefix.into_iter().map(str::to_string).collect())
}

pub fn sandbox_permissions_from_input(input: &serde_json::Value) -> String {
    input
        .get("sandbox_permissions")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string()
}

pub fn sandbox_permission_cache_key_from_input(input: &serde_json::Value) -> String {
    match sandbox_permission_request_from_input(input) {
        Ok(SandboxPermissionRequest::Default) => "default".to_string(),
        Ok(SandboxPermissionRequest::FullEscalation) => "full_escalation".to_string(),
        Ok(SandboxPermissionRequest::AdditionalPermissions(permissions)) => serde_json::json!({
            "tier": "additional_permissions",
            "network": matches!(permissions.network, NetworkPermission::Enabled),
            "read_paths": permissions.read_paths,
            "write_paths": permissions.write_paths,
        })
        .to_string(),
        Err(_) => serde_json::json!({
            "invalid": input.get("sandbox_permissions"),
            "additional_permissions": input.get("additional_permissions"),
        })
        .to_string(),
    }
}

pub fn sandbox_permission_request_from_input(
    input: &serde_json::Value,
) -> Result<SandboxPermissionRequest, String> {
    let mode = sandbox_permissions_from_input(input);
    let additional = input.get("additional_permissions");

    if mode == "require_escalated" {
        if additional.is_some() {
            return Err(
                "require_escalated cannot be combined with additional_permissions".to_string(),
            );
        }
        return Ok(SandboxPermissionRequest::FullEscalation);
    }

    let has_additional = additional.is_some();
    if !matches!(
        mode.as_str(),
        "" | "use_default" | "with_additional_permissions"
    ) {
        return Err(format!("unsupported sandbox_permissions value: {mode}"));
    }
    if mode == "with_additional_permissions" && !has_additional {
        return Err(
            "with_additional_permissions requires a non-empty additional_permissions object"
                .to_string(),
        );
    }
    let Some(additional) = additional else {
        return Ok(SandboxPermissionRequest::Default);
    };
    let permissions = parse_additional_sandbox_permissions(additional)?;
    if permissions.network == NetworkPermission::Unchanged
        && permissions.read_paths.is_empty()
        && permissions.write_paths.is_empty()
    {
        // An all-unchanged object requests no extra capability. Codex-style
        // clients always echo the full permissions object even when the tool
        // should run with defaults, so treat it as Default instead of
        // rejecting the call.
        return Ok(SandboxPermissionRequest::Default);
    }
    Ok(SandboxPermissionRequest::AdditionalPermissions(permissions))
}

fn parse_additional_sandbox_permissions(
    value: &serde_json::Value,
) -> Result<AdditionalSandboxPermissions, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "additional_permissions must be an object".to_string())?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "network" | "file_system"))
    {
        return Err("additional_permissions contains an unknown field".to_string());
    }
    let network = match object.get("network") {
        None => NetworkPermission::Unchanged,
        Some(network) => {
            let network = network
                .as_object()
                .ok_or_else(|| "additional_permissions.network must be an object".to_string())?;
            if network.keys().any(|key| key != "enabled") {
                return Err("additional_permissions.network contains an unknown field".to_string());
            }
            match network.get("enabled") {
                Some(value) if value.as_bool() == Some(true) => NetworkPermission::Enabled,
                Some(value) if value.as_bool() == Some(false) => NetworkPermission::Unchanged,
                Some(_) => {
                    return Err(
                        "additional_permissions.network.enabled must be a boolean".to_string()
                    );
                }
                None => NetworkPermission::Unchanged,
            }
        }
    };
    let file_system =
        match object.get("file_system") {
            None => None,
            Some(file_system) => Some(file_system.as_object().ok_or_else(|| {
                "additional_permissions.file_system must be an object".to_string()
            })?),
        };
    if let Some(file_system) = file_system
        && file_system
            .keys()
            .any(|key| !matches!(key.as_str(), "read" | "write"))
    {
        return Err("additional_permissions.file_system contains an unknown field".to_string());
    }
    let read_paths = parse_absolute_permission_paths(
        file_system.and_then(|fs| fs.get("read")),
        "additional_permissions.file_system.read",
    )?;
    let write_paths = parse_absolute_permission_paths(
        file_system.and_then(|fs| fs.get("write")),
        "additional_permissions.file_system.write",
    )?;
    Ok(AdditionalSandboxPermissions {
        network,
        read_paths,
        write_paths,
    })
}

fn parse_absolute_permission_paths(
    value: Option<&serde_json::Value>,
    field: &str,
) -> Result<Vec<PathBuf>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let paths = value
        .as_array()
        .ok_or_else(|| format!("{field} must be an array"))?;
    let mut paths = paths
        .iter()
        .map(|value| {
            let path = value
                .as_str()
                .ok_or_else(|| format!("{field} entries must be strings"))?;
            let path = PathBuf::from(path);
            if !path.is_absolute() {
                return Err(format!("{field} entries must be absolute paths"));
            }
            Ok(path)
        })
        .collect::<Result<Vec<_>, String>>()?;
    paths.sort();
    paths.dedup();
    Ok(paths)
}

fn sandbox_profile_is_inactive(profile: Option<&str>) -> bool {
    matches!(
        profile.map(str::trim),
        None | Some("") | Some("off") | Some("none")
    )
}

fn is_shell_family_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "bash" | "shell_command" | "exec_command" | "write_stdin"
    )
}

fn tool_result_is_sandbox_denied(output: &crate::contracts::ToolResult) -> bool {
    let text = match &output.content {
        crate::contracts::ToolResultContent::Text(text) => text.as_str(),
        crate::contracts::ToolResultContent::Mixed {
            text: Some(text), ..
        } => text.as_str(),
        crate::contracts::ToolResultContent::Json(_)
        | crate::contracts::ToolResultContent::Mixed { text: None, .. } => "",
    };
    // Only the structured prefix triggers router unsandbox retry. Free-form
    // keyword heuristics (`is_likely_sandbox_denied`) stay in
    // `devo_sandbox` where exit codes can exclude 2/126/127 false positives.
    text.starts_with("SANDBOX_DENIED:") || output.result_summary.starts_with("SANDBOX_DENIED:")
}

pub fn command_str_for_permission_request(request: &ToolPermissionRequest) -> Option<String> {
    request
        .target
        .clone()
        .or_else(|| {
            command_str_for_tool_input(&request.tool_name, &request.input).map(str::to_string)
        })
        .filter(|command| !command.is_empty())
}

fn command_prefix(command: &str) -> Option<Vec<String>> {
    let argv = safe_shell_argv(command)?;
    prefix_from_argv(&argv)
}

/// Splits a shell command string into argv, rejecting anything that makes
/// token-based matching unsafe: compound commands, expansions, redirects,
/// and leading env assignments. Returns `None` unless the command is a
/// single plain invocation.
pub fn safe_shell_argv(command: &str) -> Option<Vec<String>> {
    if command_contains_line_separators(command) {
        return None;
    }
    let argv = shlex::split(command)?;
    if argv
        .iter()
        .any(|token| shell_token_requires_user_scope(command, token))
        || argv
            .first()
            .is_some_and(|token| looks_like_env_assignment(token))
    {
        return None;
    }
    Some(argv)
}

fn command_contains_line_separators(command: &str) -> bool {
    command
        .as_bytes()
        .iter()
        .any(|b| matches!(b, b'\n' | b'\r' | 0x0b | 0x0c))
}

fn shell_token_requires_user_scope(command: &str, token: &str) -> bool {
    token.contains(['|', ';', '>', '<', '*', '?', '$', '(', ')'])
        || token.contains("$(")
        || command.contains("&&")
        || command.contains("||")
        || command.contains("$(")
        || command.contains('`')
        || command_contains_standalone_ampersand(command)
}

/// True when `command` has a background `&` (not `&&`).
///
/// Uses shlex tokenization so `&` inside quoted strings (e.g. URL query
/// strings) does not count. Also treats a token that *ends* with `&`
/// (`sleep 1& rm x` → `1&`) as a background operator — shells parse that
/// the same way as a spaced `&`.
fn command_contains_standalone_ampersand(command: &str) -> bool {
    shlex::split(command).is_some_and(|argv| {
        argv.iter()
            .any(|token| token_is_background_ampersand(token))
    })
}

fn token_is_background_ampersand(token: &str) -> bool {
    // `&&` is AND-list, not background. A lone `&`, or any other token that
    // ends with `&` (`1&`, `cmd&`), is background.
    token != "&&" && (token == "&" || token.ends_with('&'))
}

fn looks_like_env_assignment(token: &str) -> bool {
    let Some((name, value)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && !value.is_empty()
        && name
            .chars()
            .all(|ch| ch == '_' || ch.is_ascii_alphanumeric())
        && name
            .chars()
            .next()
            .is_some_and(|ch| ch == '_' || ch.is_ascii_alphabetic())
}

fn prefix_from_argv(argv: &[String]) -> Option<Vec<String>> {
    let executable = argv.first()?.clone();
    let second = argv
        .iter()
        .skip(1)
        .find(|token| !token.starts_with('-'))
        .cloned();
    Some(
        second
            .map(|token| vec![executable.clone(), token])
            .unwrap_or_else(|| vec![executable]),
    )
}

/// Upper bounds for generalized command patterns; commands beyond them fall
/// back to per-call approval instead of a session grant.
const COMMAND_PATTERN_MAX_TOKENS: usize = 16;
const COMMAND_PATTERN_MAX_WILDCARDS: usize = 8;

/// Programs whose arguments must never be generalized into a session approval
/// pattern: privilege escalation, shell re-entry, and argument-driven command
/// execution can each turn a broad pattern into an arbitrary command grant.
const COMMAND_PATTERN_PROGRAM_BLOCKLIST: &[&str] = &[
    "sudo",
    "doas",
    "run0",
    "sh",
    "bash",
    "zsh",
    "fish",
    "env",
    "xargs",
    "find",
    "eval",
    // Destructive / irreversible programs must never generalize to wildcards
    // (e.g. `rm foo` → `rm *` would auto-approve any rm for the session).
    "rm",
    "rmdir",
    "dd",
    "mkfs",
    "shred",
    "wipe",
    "chmod",
    "chown",
    "chgrp",
    "mv",
    "python",
    "python3",
    "perl",
    "ruby",
    "node",
    "php",
    "lua",
    "osascript",
];

/// Derives a generalized command pattern (e.g. `git add file.txt` ->
/// `["git", "add", "*"]`) used as a session-scoped approval grant. The
/// program, flags, and leading subcommand words stay verbatim; the first
/// value-like token and every later non-flag token become `*`. Returns
/// `None` when the command cannot be generalized safely (compound commands,
/// expansions, env assignments, blocklisted programs such as `sudo` or
/// `sh -c`, or patterns beyond the token/wildcard limits).
pub fn generalize_command_pattern(command: &str, cwd: &Path) -> Option<Vec<String>> {
    let argv = safe_shell_argv(command)?;
    command_pattern_from_argv(&argv, cwd)
}

fn command_pattern_from_argv(argv: &[String], _cwd: &Path) -> Option<Vec<String>> {
    if argv.is_empty() || argv.len() > COMMAND_PATTERN_MAX_TOKENS {
        return None;
    }
    let program = argv.first()?;
    if COMMAND_PATTERN_PROGRAM_BLOCKLIST.contains(&program_basename(program)) {
        return None;
    }
    let mut pattern = Vec::with_capacity(argv.len());
    pattern.push(program.clone());
    let mut wildcards = 0;
    let mut values_started = false;
    for token in &argv[1..] {
        // Flags stay verbatim in any position; subcommand words stay
        // verbatim only until the first value-like token appears.
        if token.starts_with('-') || (!values_started && is_subcommand_word(token)) {
            pattern.push(token.clone());
            continue;
        }
        values_started = true;
        wildcards += 1;
        if wildcards > COMMAND_PATTERN_MAX_WILDCARDS {
            return None;
        }
        pattern.push("*".to_string());
    }
    Some(pattern)
}

/// Matches a generalized command pattern against a concrete argv. An inner
/// `*` matches exactly one token; a trailing `*` matches one or more tokens.
/// Patterns without `*` require a full verbatim match.
pub fn command_pattern_matches(pattern: &[String], argv: &[String]) -> bool {
    let mut args = argv.iter();
    let mut tokens = pattern.iter().peekable();
    while let Some(token) = tokens.next() {
        if token.as_str() == "*" {
            if tokens.peek().is_none() {
                return args.next().is_some();
            }
            if args.next().is_none() {
                return false;
            }
            continue;
        }
        if args.next() != Some(token) {
            return false;
        }
    }
    args.next().is_none()
}

fn program_basename(program: &str) -> &str {
    program.rsplit(['/', '\\']).next().unwrap_or(program)
}

fn is_subcommand_word(token: &str) -> bool {
    // Subcommand words are short lowercase identifiers (`^[a-z][a-z0-9_-]{0,31}$`,
    // e.g. `add` in `git add`); the charset already excludes path and
    // assignment punctuation such as `.`, `/`, `=`, `:`, `~`.
    // Do not probe the filesystem: cwd existence would make patterns drift.
    let mut chars = token.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && token.len() <= 32
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '_')
}

fn justification_for_tool_input(input: &serde_json::Value) -> Option<String> {
    input
        .get("justification")
        .or_else(|| input.get("description"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

#[cfg(test)]
#[path = "router_tests.rs"]
mod tests;
