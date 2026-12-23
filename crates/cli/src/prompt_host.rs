mod harness;

use std::sync::{Arc, Mutex};

use devo_core::FileSystemSkillCatalog;
use devo_core::tools::{PermissionChecker, PermissionGrant, ToolCall, ToolContent, ToolRuntime};
use devo_kernel::HostRequestHandler;
use serde_json::{Map, Value, json};

/// Preserve the headless command's static-allow policy while delivering requested grants.
pub(crate) fn permission_checker() -> PermissionChecker {
    PermissionChecker::new(|request| {
        Box::pin(async move {
            Ok(PermissionGrant {
                bypass_sandbox: request.sandbox_permissions.bypasses_sandbox(),
                already_approved: false,
                sandbox_permission_overlay: request.sandbox_permissions.overlay(),
            })
        })
    })
}

pub(crate) fn host_request_handler(
    runtime: &Arc<ToolRuntime>,
    skill_catalog: FileSystemSkillCatalog,
) -> HostRequestHandler {
    // The runtime holds the kernel, which in turn retains this callback.
    let runtime = Arc::downgrade(runtime);
    let skill_catalog = Arc::new(Mutex::new(skill_catalog));
    Arc::new(move |request_id, data| {
        let runtime = runtime.upgrade();
        let skill_catalog = Arc::clone(&skill_catalog);
        Box::pin(async move {
            let Some(runtime) = runtime else {
                return error_reply("the prompt runtime has stopped");
            };
            let (action, params) = devo_kernel::parse_host_request_data(&data);
            if matches!(action.as_str(), "skill.list" | "skill.read") {
                let mut catalog = skill_catalog.lock().expect("skill catalog mutex");
                return devo_server::dispatch_skill_catalog_request(
                    &mut *catalog,
                    &runtime.context().cwd,
                    &action,
                    params,
                );
            }
            dispatch_host_request(&runtime, request_id, data).await
        })
    })
}

/// Keep detached handle polling available between Python cells, without allowing new work.
pub(crate) fn idle_host_request_handler(session_id: String) -> HostRequestHandler {
    Arc::new(move |_request_id, data| {
        let session_id = session_id.clone();
        Box::pin(async move {
            let (action, params) = devo_kernel::parse_host_request_data(&data);
            match action.as_str() {
                "bash.poll" | "bash.kill" | "bash.forget" | "bash.list" | "bash.attach"
                | "bash.read" | "bash.write" | "bash.close_stdin" | "bash.resize" => {
                    devo_core::tools::host_bash::control_async(&session_id, &action, &params).await
                }
                // One-shot prompts have no persisted completion-notice inbox.
                "bash.completed" => json!({"status":"ok", "result":{"accepted":true}}),
                "bash.consumed" => {
                    let snapshot =
                        devo_core::tools::host_bash::control(&session_id, "bash.poll", &params);
                    consumed_reply(&params, snapshot)
                }
                _ => error_reply(format!("idle host request denied: {action}")),
            }
        })
    })
}

async fn dispatch_host_request(runtime: &ToolRuntime, request_id: String, data: Value) -> Value {
    let Some(action) = data
        .get("type")
        .or_else(|| data.get("action"))
        .and_then(Value::as_str)
    else {
        return error_reply("host request is missing a type");
    };

    if action.starts_with("harness.") {
        let (_, params) = devo_kernel::parse_host_request_data(&data);
        let home = match devo_util_paths::find_devo_home() {
            Ok(home) => home,
            Err(error) => return error_reply(error.to_string()),
        };
        return harness::handle_harness(runtime, request_id, action, &params, &home).await;
    }

    if matches!(
        action,
        "bash.poll"
            | "bash.kill"
            | "bash.forget"
            | "bash.list"
            | "bash.attach"
            | "bash.read"
            | "bash.write"
            | "bash.close_stdin"
            | "bash.resize"
    ) {
        let (_, params) = devo_kernel::parse_host_request_data(&data);
        return runtime.interact_host_bash(action, &params).await;
    }
    if action == "bash.consumed" {
        let (_, params) = devo_kernel::parse_host_request_data(&data);
        let snapshot = runtime.interact_host_bash("bash.poll", &params).await;
        return consumed_reply(&params, snapshot);
    }
    if action == "bash.start" {
        let mut input = data.as_object().cloned().unwrap_or_default();
        input.remove("type");
        input.remove("action");
        let result = runtime
            .start_host_bash(request_id, Value::Object(input))
            .await;
        return if result.is_error {
            error_reply(result.content.into_string())
        } else {
            json!({ "status": "ok", "result": content_as_json(result.content) })
        };
    }

    let (tool_name, input) = match action {
        "bash" => {
            let mut input = data.as_object().cloned().unwrap_or_default();
            input.remove("type");
            input.remove("action");
            ("bash", Value::Object(input))
        }
        "web.search" => (
            "web_search",
            json!({ "query": data.get("query").cloned().unwrap_or(Value::Null) }),
        ),
        "web.fetch" => {
            let mut input = Map::new();
            for key in ["url", "format", "timeout"] {
                if let Some(value) = data.get(key) {
                    input.insert(key.to_string(), value.clone());
                }
            }
            ("webfetch", Value::Object(input))
        }
        "plan.update" => ("update_plan", devo_kernel::parse_host_request_data(&data).1),
        "question" => {
            return error_reply("interactive user questions are unavailable in `devo prompt`");
        }
        _ => return error_reply(format!("unsupported host request: {action}")),
    };

    let results = runtime
        .execute_batch(&[ToolCall {
            id: request_id,
            name: tool_name.to_string(),
            input,
        }])
        .await;
    let Some(result) = results.into_iter().next() else {
        return error_reply("host tool returned no result");
    };
    if result.is_error {
        return error_reply(result.content.into_string());
    }

    let mut body = content_as_json(result.content);
    // Native exposes shell output as stdout. Keep content for older CLI scripts.
    if action == "bash"
        && body.get("stdout").is_none()
        && let Some(output) = body.get("content").and_then(Value::as_str)
    {
        body["stdout"] = json!(output);
    }
    json!({ "status": "ok", "result": body })
}

/// Headless prompts have no durable completion inbox. Verify the owned terminal
/// handle, then acknowledge that no follow-up remains to be delivered here.
fn consumed_reply(params: &Value, snapshot: Value) -> Value {
    if params["managed"] != true {
        return json!({"status":"ok", "result":{"accepted":true}});
    }
    if snapshot["status"] != "ok" {
        return snapshot;
    }
    if snapshot["result"]["running"] != false {
        return error_reply("bash is still running");
    }
    if !matches!(
        snapshot["result"]["mode"].as_str(),
        Some("interactive" | "pty")
    ) {
        return error_reply("managed consumption requires an interactive bash handle");
    }
    json!({"status":"ok", "result":{"accepted":true, "disposition":"consumed"}})
}

fn content_as_json(content: ToolContent) -> Value {
    match content {
        ToolContent::Text(text) => json!({ "content": text }),
        ToolContent::Json(value) => value,
        ToolContent::Mixed { text, json } => {
            let mut result = json
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(text) = text {
                result.insert("content".to_string(), Value::String(text));
            }
            if let Some(metadata) = json.filter(|value| !value.is_object()) {
                result.insert("metadata".to_string(), metadata);
            }
            Value::Object(result)
        }
    }
}

fn error_reply(error: impl Into<String>) -> Value {
    json!({ "status": "error", "error": error.into() })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use devo_core::tools::{
        ToolCallError, ToolContext, ToolHandler, ToolProgressSender, ToolRegistry,
        ToolRegistryBuilder, ToolResult, ToolResultContent, ToolRuntime, ToolSpec,
    };
    use pretty_assertions::assert_eq;
    use serde_json::json;

    use super::{content_as_json, dispatch_host_request, permission_checker};

    #[tokio::test]
    async fn retained_host_callback_does_not_keep_a_prompt_runtime_alive() {
        let runtime = Arc::new(ToolRuntime::new(
            Arc::new(ToolRegistry::new()),
            permission_checker(),
        ));
        let host = super::host_request_handler(
            &runtime,
            devo_core::FileSystemSkillCatalog::new(Default::default()),
        );
        let weak = Arc::downgrade(&runtime);
        drop(runtime);
        assert!(weak.upgrade().is_none());
        assert_eq!(
            host("late".into(), json!({"type": "skill.list"})).await,
            json!({"status": "error", "error": "the prompt runtime has stopped"})
        );
    }

    #[tokio::test]
    async fn headless_policy_delivers_requested_grants_as_static_allows() {
        use devo_core::tools::{
            AdditionalSandboxPermissions, NetworkPermission, PermissionGrant,
            SandboxPermissionRequest, ToolPermissionRequest,
        };
        let overlay = AdditionalSandboxPermissions {
            network: NetworkPermission::Enabled,
            read_paths: Vec::new(),
            write_paths: vec![std::env::temp_dir()],
        };
        for (permissions, expected) in [
            (
                SandboxPermissionRequest::Default,
                PermissionGrant::default(),
            ),
            (
                SandboxPermissionRequest::FullEscalation,
                PermissionGrant {
                    bypass_sandbox: true,
                    already_approved: false,
                    sandbox_permission_overlay: None,
                },
            ),
            (
                SandboxPermissionRequest::AdditionalPermissions(overlay.clone()),
                PermissionGrant {
                    bypass_sandbox: false,
                    already_approved: false,
                    sandbox_permission_overlay: Some(overlay),
                },
            ),
        ] {
            let request = ToolPermissionRequest {
                tool_call_id: "headless-shell".to_string(),
                tool_name: "bash".to_string(),
                input: json!({"command":"echo probe"}),
                cwd: std::env::temp_dir(),
                session_id: "ses_headless_shell".into(),
                turn_id: None,
                resource: devo_safety::ResourceKind::ShellExec,
                action_summary: "headless shell probe".to_string(),
                justification: None,
                path: None,
                host: None,
                target: Some("echo probe".to_string()),
                command_prefix: None,
                command_argv: None,
                command_pattern: None,
                sandbox_permissions: permissions,
            };
            assert_eq!(permission_checker().check(request).await, Ok(expected));
        }
    }

    struct ShellInputProbe {
        spec: ToolSpec,
    }

    #[async_trait::async_trait]
    impl ToolHandler for ShellInputProbe {
        fn spec(&self) -> &ToolSpec {
            &self.spec
        }

        async fn handle(
            &self,
            _ctx: ToolContext,
            input: serde_json::Value,
            _progress: Option<ToolProgressSender>,
        ) -> Result<ToolResult, ToolCallError> {
            Ok(ToolResult::success(ToolResultContent::Json(input), "probe"))
        }
    }

    #[tokio::test]
    async fn prompt_host_forwards_shell_requests_to_the_hidden_runtime_handler() {
        let mut builder = ToolRegistryBuilder::new();
        let mut spec = devo_core::tools::handlers::ShellCommandHandler::new()
            .spec()
            .clone();
        spec.name = "bash".to_string();
        builder.push_spec(spec.clone());
        builder.register_handler("bash", Arc::new(ShellInputProbe { spec }));
        builder.restrict_model_exposure_to(&["ipython"]);
        let runtime = ToolRuntime::new_without_permissions(Arc::new(builder.build()));
        for action in ["bash"] {
            assert_eq!(
                dispatch_host_request(
                    &runtime,
                    "shell-probe".to_string(),
                    json!({
                        "type": action,
                        "command": "echo headless",
                        "sandbox_permissions": "require_escalated",
                        "justification": "May I run the headless probe?",
                        "timeout_ms": 1000,
                        "prefix_rule": ["echo"],
                    })
                )
                .await,
                json!({
                    "status": "ok",
                    "result": {
                        "command": "echo headless",
                        "sandbox_permissions": "require_escalated",
                        "justification": "May I run the headless probe?",
                        "timeout_ms": 1000,
                        "prefix_rule": ["echo"],
                    }
                })
            );
        }
    }

    #[tokio::test]
    async fn prompt_host_start_preserves_runtime_permission_denial() {
        let mut builder = ToolRegistryBuilder::new();
        let handler = devo_core::tools::handlers::ShellCommandHandler::new();
        let mut spec = handler.spec().clone();
        spec.name = "bash".to_string();
        builder.push_spec(spec);
        builder.register_handler("bash", Arc::new(handler));
        let runtime = ToolRuntime::new(
            Arc::new(builder.build()),
            devo_core::tools::PermissionChecker::new(|request| {
                Box::pin(async move {
                    assert_eq!(request.input["command"], json!("echo denied"));
                    Err("declined".to_string())
                })
            }),
        );
        assert_eq!(
            dispatch_host_request(
                &runtime,
                "denied".to_string(),
                json!({"type":"bash.start", "command":"echo denied"})
            )
            .await,
            json!({"status":"error", "error":"permission denied: declined"}),
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prompt_host_shell_handles_complete_fail_and_cancel() {
        let mut builder = ToolRegistryBuilder::new();
        let handler = devo_core::tools::handlers::ShellCommandHandler::new();
        let mut spec = handler.spec().clone();
        spec.name = "bash".to_string();
        builder.push_spec(spec);
        builder.register_handler("bash", Arc::new(handler));
        let runtime = ToolRuntime::new_with_context(
            Arc::new(builder.build()),
            permission_checker(),
            devo_core::tools::ToolRuntimeContext {
                session_id: "ses_cli_lifecycle".into(),
                cwd: std::env::current_dir().expect("test cwd"),
                ..Default::default()
            },
        );
        for (command, expected_exit) in [
            ("printf cli-ok", Some(0)),
            ("exit 7", Some(7)),
            ("sleep 30", None),
        ] {
            let start = dispatch_host_request(
                &runtime,
                "start".to_string(),
                json!({"type":"bash.start", "command":command}),
            )
            .await;
            assert_eq!(start["status"], json!("ok"), "{start}");
            let handle_id = start["result"]["handle_id"].clone();
            if expected_exit.is_none() {
                let killed = dispatch_host_request(
                    &runtime,
                    "kill".to_string(),
                    json!({"type":"bash.kill", "handle_id":handle_id}),
                )
                .await;
                assert_eq!(killed["status"], json!("ok"));
            }
            let final_reply = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    let reply = dispatch_host_request(
                        &runtime,
                        "poll".to_string(),
                        json!({"type":"bash.poll", "handle_id":handle_id}),
                    )
                    .await;
                    if reply["result"]["running"] == false {
                        break reply;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("shell completion");
            if let Some(exit) = expected_exit {
                assert_eq!(
                    final_reply["result"]["exit_code"],
                    json!(exit),
                    "{final_reply}"
                );
            } else {
                assert!(final_reply["result"]["error"].is_string(), "{final_reply}");
            }
            assert_eq!(
                dispatch_host_request(
                    &runtime,
                    "forget".to_string(),
                    json!({"type":"bash.forget", "handle_id":handle_id})
                )
                .await,
                json!({"status":"ok", "result":{"forgotten":true}})
            );
        }
        devo_core::tools::host_bash::cancel_session("ses_cli_lifecycle");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prompt_kernel_interactive_bash_round_trip_and_reattach() {
        let cwd = std::env::current_dir().expect("cwd");
        let kernel = devo_core::tools::handlers::ensure_kernel(
            &None,
            &cwd,
            None,
            devo_protocol::CollaborationMode::Build,
        )
        .await
        .expect("kernel");
        let session = devo_protocol::SessionId::new();
        let registry = devo_core::tools::handlers::build_registry_from_plan(&Default::default());
        let runtime = Arc::new(ToolRuntime::new_with_context(
            Arc::new(registry),
            permission_checker(),
            devo_core::tools::ToolRuntimeContext {
                session_id: session,
                cwd,
                kernel: Some(Arc::clone(&kernel)),
                sandbox_profile: Some("off".into()),
                ..Default::default()
            },
        ));
        kernel
            .set_host_handler(Some(super::host_request_handler(
                &runtime,
                devo_core::FileSystemSkillCatalog::new(Default::default()),
            )))
            .await;
        kernel
            .set_idle_bash_completion_handler(Some(super::idle_host_request_handler(
                session.to_string(),
            )))
            .await;
        let result = tokio::time::timeout(std::time::Duration::from_secs(20), async {
            let first = kernel.execute("h = bash('cat', mode='interactive', timeout_ms=15000)\nawait h.ready()\nawait h.write('first\\n')\nprint(h.handle_id)").await?;
            anyhow::ensure!(first.status == "ok", "first: {first:?}");
            let second = kernel.execute("recovered = await bash.attach(h.handle_id)\nawait recovered.write('second\\n')\nawait recovered.close_stdin()\nresult = await recovered\nassert result.exit_code == 0\nassert 'first' in result.output and 'second' in result.output\nprint('INTERACTIVE_ROUND_TRIP')").await?;
            anyhow::ensure!(second.status == "ok", "second: {second:?}");
            Ok::<(), anyhow::Error>(())
        }).await;
        devo_core::tools::host_bash::cancel_session(session.as_str());
        let _ = kernel.shutdown().await;
        result.expect("round trip timeout").expect("round trip");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prompt_managed_consumption_validates_owner_and_terminal_state() {
        let session = devo_protocol::SessionId::new();
        let registry = devo_core::tools::handlers::build_registry_from_plan(&Default::default());
        let runtime = ToolRuntime::new_with_context(
            Arc::new(registry),
            permission_checker(),
            devo_core::tools::ToolRuntimeContext {
                session_id: session,
                cwd: std::env::current_dir().expect("cwd"),
                sandbox_profile: Some("off".into()),
                ..Default::default()
            },
        );
        let started = dispatch_host_request(
            &runtime,
            "start".into(),
            json!({"type":"bash.start", "command":"cat", "mode":"interactive", "timeout_ms":10000}),
        )
        .await;
        let id = started["result"]["handle_id"].as_str().expect("handle");
        let request = json!({"type":"bash.consumed", "params":{"handle_id":id,"managed":true}});
        assert_eq!(
            dispatch_host_request(&runtime, "busy".into(), request.clone()).await,
            json!({"status":"error","error":"bash is still running"})
        );
        let stranger =
            super::idle_host_request_handler(devo_protocol::SessionId::new().to_string());
        assert_eq!(
            stranger("other".into(), request.clone()).await["status"],
            "error"
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if runtime
                    .interact_host_bash("bash.poll", &json!({"handle_id":id}))
                    .await["result"]["ready"]
                    == true
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ready");
        runtime
            .interact_host_bash("bash.close_stdin", &json!({"handle_id":id}))
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if runtime
                    .interact_host_bash("bash.poll", &json!({"handle_id":id}))
                    .await["result"]["running"]
                    == false
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("exit");
        let expected = json!({"status":"ok","result":{"accepted":true,"disposition":"consumed"}});
        assert_eq!(
            dispatch_host_request(&runtime, "active".into(), request.clone()).await,
            expected
        );
        let idle = super::idle_host_request_handler(session.to_string());
        assert_eq!(idle("idle".into(), request).await, expected);
        runtime
            .interact_host_bash("bash.forget", &json!({"handle_id":id}))
            .await;
    }

    #[test]
    fn mixed_tool_content_preserves_text_and_metadata_for_python() {
        assert_eq!(
            content_as_json(devo_core::tools::ToolContent::Mixed {
                text: Some("page text".to_string()),
                json: Some(json!({ "title": "Docs", "mime": "text/html" })),
            }),
            json!({
                "content": "page text",
                "title": "Docs",
                "mime": "text/html"
            })
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prompt_kernel_detached_bash_completes_while_idle() {
        let cwd = std::env::current_dir().expect("cwd");
        let kernel = devo_core::tools::handlers::ensure_kernel(
            &None,
            &cwd,
            None,
            devo_protocol::CollaborationMode::Build,
        )
        .await
        .expect("kernel");
        let registry = devo_core::tools::handlers::build_registry_from_plan(&Default::default());
        let runtime = Arc::new(ToolRuntime::new_with_context(
            Arc::new(registry),
            permission_checker(),
            devo_core::tools::ToolRuntimeContext {
                session_id: "ses_cli_kernel_idle".into(),
                cwd,
                kernel: Some(Arc::clone(&kernel)),
                ..Default::default()
            },
        ));
        kernel
            .set_host_handler(Some(super::host_request_handler(
                &runtime,
                devo_core::FileSystemSkillCatalog::new(Default::default()),
            )))
            .await;
        let idle = super::idle_host_request_handler("ses_cli_kernel_idle".to_string());
        let completed = Arc::new(tokio::sync::Notify::new());
        let observed = Arc::clone(&completed);
        kernel
            .set_idle_bash_completion_handler(Some(Arc::new(move |id, data| {
                let idle = Arc::clone(&idle);
                let observed = Arc::clone(&observed);
                Box::pin(async move {
                    let (action, _) = devo_kernel::parse_host_request_data(&data);
                    let result = idle(id, data).await;
                    if action == "bash.completed" {
                        observed.notify_one();
                    }
                    result
                })
            })))
            .await;
        let start = kernel
            .execute("h = bash('sleep 0.2; printf detached-ok')")
            .await
            .expect("start cell");
        assert_eq!(start.status, "ok", "{start:?}");
        tokio::time::timeout(std::time::Duration::from_secs(10), completed.notified())
            .await
            .expect("idle completion");
        let cached = kernel
            .execute("import json; print(json.dumps([h.running, h.poll().exit_code, h.output()]))")
            .await
            .expect("cached cell");
        assert_eq!(cached.status, "ok", "{cached:?}");
        let value: serde_json::Value =
            serde_json::from_str(cached.stdout.trim()).expect("cached result");
        assert_eq!(value, json!([false, 0, "detached-ok"]));
        kernel.shutdown().await.expect("shutdown");
    }

    #[tokio::test]
    async fn idle_prompt_host_rejects_starts_but_routes_scoped_controls() {
        let handler = super::idle_host_request_handler("ses_cli_idle".to_string());
        assert_eq!(
            handler(
                "start".to_string(),
                json!({"type":"bash.start", "command":"echo forbidden"})
            )
            .await,
            json!({"status":"error", "error":"idle host request denied: bash.start"})
        );
        assert_eq!(
            handler(
                "poll".to_string(),
                json!({"type":"bash.poll", "params":{"handle_id":"missing"}})
            )
            .await,
            json!({"status":"error", "error":"unknown bash handle"})
        );
        assert_eq!(
            handler("notice".to_string(), json!({"type":"bash.completed"})).await,
            json!({"status":"ok", "result":{"accepted":true}})
        );
    }

    #[tokio::test]
    async fn headless_shell_also_provides_the_native_stdout_field() {
        let registry = devo_core::tools::handlers::build_registry_from_plan(&Default::default());
        let runtime = ToolRuntime::new_with_context(
            Arc::new(registry),
            permission_checker(),
            devo_core::tools::ToolRuntimeContext {
                cwd: std::env::current_dir().expect("cwd"),
                sandbox_profile: Some("off".into()),
                ..Default::default()
            },
        );
        let reply = dispatch_host_request(
            &runtime,
            "probe".into(),
            json!({"type": "bash", "command": "echo hello"}),
        )
        .await;
        let result = &reply["result"];
        assert_eq!(reply["status"], "ok", "{reply}");
        assert_eq!(result["stdout"], result["content"]);
        assert_eq!(result["stdout"].as_str().map(str::trim), Some("hello"));
    }

    #[tokio::test]
    async fn headless_plans_use_the_registered_plan_handler() {
        let registry = devo_core::tools::handlers::build_registry_from_plan(&Default::default());
        let runtime = ToolRuntime::new_without_permissions(Arc::new(registry));
        let plan = json!([{"step":"Check results","status":"in_progress"}]);
        let reply = dispatch_host_request(
            &runtime,
            "plan-1".into(),
            json!({"type":"plan.update", "plan":plan}),
        )
        .await;
        let content = serde_json::to_string_pretty(&plan).expect("formatted plan");
        assert_eq!(
            reply,
            json!({"status":"ok", "result":{"content":content,"plan":plan,"explanation":""}})
        );
        let invalid = dispatch_host_request(
            &runtime,
            "plan-2".into(),
            json!({"type":"plan.update", "params":{"plan":[plan[0],plan[0]]}}),
        )
        .await;
        assert_eq!(
            invalid,
            json!({"status":"error","error":"At most one step can be in_progress at a time."})
        );
    }

    #[tokio::test]
    async fn prompt_host_rejects_interactive_questions() {
        let runtime = ToolRuntime::new_without_permissions(Arc::new(ToolRegistry::new()));
        assert_eq!(
            dispatch_host_request(
                &runtime,
                "request-1".to_string(),
                json!({"type":"question"})
            )
            .await,
            json!({
                "status": "error",
                "error": "interactive user questions are unavailable in `devo prompt`"
            })
        );
    }
}
