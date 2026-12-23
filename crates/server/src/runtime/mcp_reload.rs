use std::path::Path;
use std::sync::Arc;

use devo_core::{AppConfigStore, McpConfig, McpManager};
use devo_mcp::manager::RmcpMcpManager;

use super::ServerRuntime;
use crate::bootstrap::{merge_tui_settings_mcp_servers, read_tui_mcp_servers};
use crate::session_context::SessionRuntimeContext;

impl ServerRuntime {
    /// Pick up saved settings at use boundaries. Preserve running clients for
    /// unchanged records and leave connection discovery to the caller.
    pub(crate) async fn live_mcp_manager(
        &self,
        context: &SessionRuntimeContext,
        cwd: Option<&Path>,
    ) -> Arc<dyn McpManager> {
        if !self.deps.reload_mcp_from_disk {
            return Arc::clone(&context.mcp_manager);
        }
        let _publication = self.mcp_publication_gate.lock().await;
        let process_context = &self.deps.process_context;
        let previous = context
            .live_workspace_mcp
            .lock()
            .expect("workspace MCP manager mutex")
            .clone()
            .unwrap_or_else(|| Arc::clone(&context.mcp_manager));
        let user_config = {
            let mut store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex");
            store.reload().map(|()| {
                let config = store.effective_config();
                let home = store.user_config_dir();
                (
                    home.to_path_buf(),
                    config.mcp_runtime.clone(),
                    config.mcp_oauth_credentials_store.unwrap_or_default(),
                )
            })
        };
        let Ok((home, user_mcp, user_oauth_mode)) = user_config else {
            tracing::warn!("could not reload MCP configuration; retaining live configuration");
            return previous;
        };

        let tui_mcp = {
            let mut snapshot = self
                .deps
                .tui_mcp_snapshot
                .lock()
                .expect("TUI MCP snapshot mutex");
            match read_tui_mcp_servers(&home, &snapshot) {
                Ok(records) => *snapshot = records,
                Err(error) => {
                    tracing::warn!(%error, "could not reload TUI MCP configuration; retaining live TUI entries");
                }
            }
            snapshot.clone()
        };
        let user_mcp = merge_tui_settings_mcp_servers(user_mcp, &tui_mcp);
        let process_manager = &process_context.mcp_manager;
        self.apply_live_mcp_configuration(process_manager, user_mcp.clone())
            .await;

        let Some(cwd) = cwd else {
            return Arc::clone(process_manager);
        };
        let workspace_config = AppConfigStore::load(home, Some(cwd)).and_then(|store| {
            let config = store.effective_config();
            Ok((
                merge_tui_settings_mcp_servers(config.mcp_runtime.clone(), &tui_mcp),
                config.mcp_oauth_credentials_store.unwrap_or_default(),
                !store.workspace_mcp_server_ids()?.is_empty(),
            ))
        });
        let Ok((workspace_mcp, workspace_oauth_mode, owns_servers)) = workspace_config else {
            tracing::warn!(
                "could not reload workspace MCP configuration; retaining live configuration"
            );
            return previous;
        };

        let inherits =
            !owns_servers && workspace_mcp == user_mcp && workspace_oauth_mode == user_oauth_mode;
        let manager: Arc<dyn McpManager> = if inherits {
            Arc::clone(process_manager)
        } else if !Arc::ptr_eq(&previous, process_manager) {
            Arc::clone(&previous)
        } else if Arc::ptr_eq(&context.mcp_manager, process_manager) {
            Arc::new(RmcpMcpManager::new(
                workspace_mcp.clone(),
                workspace_oauth_mode,
            ))
        } else {
            Arc::clone(&context.mcp_manager)
        };
        *context
            .live_workspace_mcp
            .lock()
            .expect("workspace MCP manager mutex") = Some(Arc::clone(&manager));
        if !inherits {
            self.apply_live_mcp_configuration(&manager, workspace_mcp)
                .await;
        } else if !Arc::ptr_eq(&previous, process_manager) {
            // Existing holders can still have this manager, so invalidate its
            // transports and discovery generations when leaving the workspace scope.
            self.apply_live_mcp_configuration(&previous, McpConfig::default())
                .await;
        }
        manager
    }

    async fn apply_live_mcp_configuration(&self, manager: &Arc<dyn McpManager>, config: McpConfig) {
        for id in manager.reconfigure(config).await {
            self.publish_mcp_server_tools(manager, &id, Vec::new(), &[])
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[tokio::test]
    async fn a_failed_reload_cannot_revive_a_retired_workspace_manager() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let workspace = tempfile::tempdir()?;
        let project_dir = workspace.path().join(".devo");
        std::fs::create_dir(&project_dir)?;
        let config_file = project_dir.join("config.toml");
        let runtime = crate::TestRuntime::noop()
            .with_mcp_file_reload()
            .runtime(home.path());
        let context = runtime.deps.context_for_workspace(workspace.path()).await?;
        std::fs::write(
            &config_file,
            "[mcp_servers.work]\nurl = \"http://127.0.0.1:1/mcp\"\n",
        )?;

        let scoped = runtime
            .live_mcp_manager(&context, Some(workspace.path()))
            .await;
        assert_eq!(
            scoped
                .statuses()
                .await?
                .into_iter()
                .map(|status| status.server_id.0)
                .collect::<Vec<_>>(),
            vec!["work"],
        );
        std::fs::remove_file(&config_file)?;
        let inherited = runtime
            .live_mcp_manager(&context, Some(workspace.path()))
            .await;
        assert!(Arc::ptr_eq(
            &inherited,
            &runtime.deps.process_context.mcp_manager
        ));
        assert_eq!(scoped.statuses().await?, Vec::new());

        std::fs::write(&config_file, "[mcp_servers.")?;
        let fallback = runtime
            .live_mcp_manager(&context, Some(workspace.path()))
            .await;
        assert!(Arc::ptr_eq(&inherited, &fallback));
        assert_eq!(fallback.statuses().await?, Vec::new());
        Ok(())
    }
}
