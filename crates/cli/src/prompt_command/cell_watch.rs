use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use devo_core::PythonSkill;
use devo_core::tools::{
    PythonCellWatch, PythonCellWatchAction, PythonCellWatchDecision, PythonCellWatchInput,
};
use devo_kernel::{
    CellWaitOutcome, HostRequestHandler, InFlightCell, KernelSession, WorkspaceAccess,
};
use devo_protocol::CollaborationMode;

/// A one-shot prompt cannot receive a later background completion.
pub(super) struct InterruptOverdueCell {
    skills: Vec<PythonSkill>,
    handlers: OnceLock<(HostRequestHandler, HostRequestHandler)>,
    replacement: Mutex<Option<Arc<KernelSession>>>,
}

impl InterruptOverdueCell {
    pub(super) fn new(skills: Vec<PythonSkill>) -> Self {
        Self {
            skills,
            handlers: OnceLock::new(),
            replacement: Mutex::new(None),
        }
    }

    pub(super) fn bind_handlers(&self, host: HostRequestHandler, idle: HostRequestHandler) {
        self.handlers.get_or_init(|| (host, idle));
    }
}

#[async_trait::async_trait]
impl PythonCellWatch for InterruptOverdueCell {
    async fn decide(&self, _: PythonCellWatchInput) -> PythonCellWatchDecision {
        PythonCellWatchDecision {
            action: PythonCellWatchAction::Cancel,
            rationale: Some("The foreground Python cell exceeded its time limit.".into()),
        }
    }

    fn replacement_kernel(&self) -> Option<Arc<KernelSession>> {
        self.replacement
            .lock()
            .expect("prompt kernel mutex")
            .clone()
    }

    async fn after_interrupt(&self, kernel: &KernelSession, cell: &InFlightCell) -> Option<String> {
        if matches!(
            cell.wait_for(Duration::from_secs(3)).await,
            Ok(CellWaitOutcome::Done(_))
        ) {
            return None;
        }

        // A native call can ignore the cooperative interrupt indefinitely.
        // Never release its execute gate or run two REPLs against this workspace.
        kernel.set_host_handler(None).await;
        kernel.set_idle_bash_completion_handler(None).await;
        if !kernel.terminate().await {
            return Some("Python did not confirm exit. No replacement was started. Stop using Python and report the incomplete work.".into());
        }
        let Some((host, idle)) = self.handlers.get() else {
            return Some(
                "Python stopped. Host callbacks are unavailable. No replacement was started."
                    .into(),
            );
        };
        let mode = match kernel.workspace_access() {
            WorkspaceAccess::ReadOnly => CollaborationMode::Plan,
            WorkspaceAccess::ReadWrite => CollaborationMode::Build,
        };
        let startup = devo_core::tools::handlers::ensure_kernel_with_skills(
            &None,
            kernel.workspace_root(),
            /*session_dir*/ None,
            mode,
            &self.skills,
        );
        let fresh = match tokio::time::timeout(Duration::from_secs(30), startup).await {
            Ok(Ok((fresh, _, _))) => fresh,
            Ok(Err(error)) => {
                return Some(format!(
                    "Python stopped and restart failed. No code was replayed. {error}"
                ));
            }
            Err(_) => {
                return Some("Python stopped and restart timed out. No code was replayed.".into());
            }
        };
        fresh.set_host_handler(Some(Arc::clone(host))).await;
        fresh
            .set_idle_bash_completion_handler(Some(Arc::clone(idle)))
            .await;
        *self.replacement.lock().expect("prompt kernel mutex") = Some(fresh);
        Some("Python did not respond to the interrupt. A fresh kernel was started. Variables and handles were lost. Files and external effects can persist. No code was replayed. Inspect current state before continuing.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use devo_core::tools::{
        ToolCall, ToolContent, ToolPlanConfig, ToolRuntime, ToolRuntimeContext, handlers,
    };
    use pretty_assertions::assert_eq;
    use serde_json::json;

    #[tokio::test]
    async fn headless_cell_recovery_keeps_cooperative_state_and_replaces_stuck_python_once() {
        let workspace = tempfile::tempdir().expect("workspace");
        let (kernel, _, _) = handlers::ensure_kernel_with_skills(
            &None,
            workspace.path(),
            /*session_dir*/ None,
            CollaborationMode::Build,
            &[],
        )
        .await
        .expect("start Python");
        let watch = Arc::new(InterruptOverdueCell::new(vec![]));
        let host: HostRequestHandler =
            Arc::new(|_, _| Box::pin(async { json!({"status":"ok", "result":{"bound":true}}) }));
        watch.bind_handlers(host.clone(), devo_kernel::deny_host_handler());
        kernel.set_host_handler(Some(host)).await;
        let registry = handlers::build_registry_from_plan(&ToolPlanConfig {
            execution_surface: devo_kernel::ExecutionSurface::Rlm,
            ..Default::default()
        });
        let runtime = ToolRuntime::new_with_context(
            Arc::new(registry),
            crate::prompt_host::permission_checker(),
            ToolRuntimeContext {
                kernel: Some(kernel.clone()),
                python_cell_first_wait_ms: Some(500),
                python_cell_watch: Some(watch.clone()),
                cwd: workspace.path().to_path_buf(),
                ..Default::default()
            },
        );
        let call = |id: &str, code: &str| ToolCall {
            name: "ipython".into(),
            id: id.into(),
            input: json!({"code": code}),
        };
        let cooperative = runtime
            .execute_batch(&[call(
                "cooperative",
                "import asyncio\nkeep_me = 42\nawait asyncio.sleep(30)",
            )])
            .await;
        assert!(cooperative[0].is_error);
        assert!(watch.replacement_kernel().is_none());
        let stuck = tokio::time::timeout(
            Duration::from_secs(15),
            runtime.execute_batch(&[call(
                "stuck",
                r#"import time
assert keep_me == 42
with open('writes.txt', 'a') as f:
    f.write('one')
try:
    time.sleep(30)
except BaseException:
    time.sleep(30)"#,
            )]),
        )
        .await
        .expect("an ignored interrupt must not block the next call");
        let ToolContent::Json(report) = &stuck[0].content else {
            panic!("expected cancellation result: {stuck:?}");
        };
        assert!(stuck[0].is_error);
        assert!(
            report["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("A fresh kernel was started")
        );
        assert!(kernel.lifetime_token().is_cancelled());
        let active = runtime.context().active_kernel().expect("live replacement");
        assert!(!Arc::ptr_eq(&active, &kernel));
        let followup = tokio::time::timeout(
            Duration::from_secs(5),
            runtime.execute_batch(&[call(
                "next",
                r#"from rlm import host_request
assert 'keep_me' not in globals()
assert (await host_request("test.bound"))["bound"]
print('ready')"#,
            )]),
        )
        .await
        .expect("follow-up must not queue behind the interrupted cell");
        active.shutdown().await.expect("close replacement");
        assert!(!followup[0].is_error, "{followup:?}");
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("writes.txt")).unwrap(),
            "one"
        );
    }
}
