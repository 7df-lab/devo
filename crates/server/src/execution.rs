use std::collections::HashMap;
use std::collections::HashSet;
use std::collections::VecDeque;
use std::num::NonZeroUsize;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;

use devo_core::AppConfigStore;
use devo_core::normalize_native_path;
use lru::LruCache;
use tokio::sync::Mutex;
use tokio::sync::oneshot;

use devo_core::McpManager;
use devo_core::ModelCatalog;
use devo_core::SessionConfig;
use devo_core::SessionState;
use devo_core::SkillError;
#[cfg(test)]
use devo_core::TurnConfig;
use devo_core::tools::ToolRegistry;
use devo_protocol::ApprovalDecisionValue;
use devo_protocol::PendingInputItem;
use devo_protocol::RequestUserInputResponse;
use devo_protocol::native::ids::{SessionId, TurnId};
use devo_provider::ProviderRouter;

use crate::SkillRecord;
use crate::db::Database;
use crate::session::SessionHistoryEntry;
#[cfg(test)]
use crate::session_context::ResolvedInput;
use crate::session_context::SessionRuntimeContext;
#[cfg(test)]
use devo_protocol::native::item::UserInput;

/// Mirrors parent-session LRU capacity so workspace contexts stay bounded.
const WORKSPACE_CONTEXT_CACHE_CAPACITY: usize = 16;

fn workspace_context_cache(capacity: usize) -> LruCache<PathBuf, Arc<SessionRuntimeContext>> {
    LruCache::new(NonZeroUsize::new(capacity.max(1)).expect("workspace context cache capacity"))
}

/// Cache key for workspace contexts: canonicalize so `cwd` and `cwd/.` share one entry.
fn canonicalize_workspace_root(path: &Path) -> PathBuf {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    normalize_native_path(canonical)
}

pub(crate) use crate::persisted_native_item::PersistedTurnItem;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct SandboxBypassKey {
    pub(crate) command: String,
    pub(crate) cwd: PathBuf,
    pub(crate) sandbox_permissions: String,
}

pub(crate) fn sandbox_bypass_key_from_pending(
    pending: &PendingApproval,
) -> Option<SandboxBypassKey> {
    let command = pending.command.clone()?;
    Some(SandboxBypassKey {
        command,
        cwd: pending.cwd.clone(),
        sandbox_permissions: pending.sandbox_permissions.clone(),
    })
}

pub(crate) struct PendingApproval {
    pub(crate) owner_session_id: SessionId,
    pub(crate) turn_id: TurnId,
    pub(crate) tool_name: String,
    pub(crate) resource: Option<devo_safety::ResourceKind>,
    pub(crate) path: Option<PathBuf>,
    pub(crate) host: Option<String>,
    pub(crate) command_prefix: Option<Vec<String>>,
    pub(crate) command_pattern: Option<Vec<String>>,
    pub(crate) requests_escalation: bool,
    pub(crate) command: Option<String>,
    pub(crate) cwd: PathBuf,
    pub(crate) sandbox_permissions: String,
    pub(crate) persisted: Option<PersistedLivingItem>,
    pub(crate) tx: oneshot::Sender<ApprovalDecisionValue>,
    /// Durable resume snapshot when the turn blocks on approval.
    pub(crate) checkpoint: Option<devo_core::TurnApprovalCheckpointRecordedRecord>,
}

pub(crate) struct PendingUserInput {
    pub(crate) owner_session_id: SessionId,
    pub(crate) turn_id: TurnId,
    /// The questions the tool asked; kept so subscription snapshots can
    /// rebuild the waiting `UserInputRequest` item (08 §4).
    pub(crate) questions: Vec<devo_protocol::RequestUserInputQuestion>,
    pub(crate) persisted: Option<PersistedLivingItem>,
    pub(crate) tx: oneshot::Sender<RequestUserInputResponse>,
}

#[derive(Clone)]
pub(crate) struct PersistedLivingItem {
    pub(crate) item_id: devo_protocol::native::ids::ItemId,
    pub(crate) seq: u64,
    pub(crate) created_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ApprovalGrantCache {
    pub(crate) tools: HashSet<String>,
    pub(crate) hosts: HashSet<String>,
    pub(crate) read_path_prefixes: HashSet<PathBuf>,
    pub(crate) write_path_prefixes: HashSet<PathBuf>,
    /// Exact file-path grants (session-scoped; separate from folder prefixes).
    pub(crate) read_exact_paths: HashSet<PathBuf>,
    pub(crate) write_exact_paths: HashSet<PathBuf>,
    pub(crate) command_prefixes: HashSet<Vec<String>>,
    pub(crate) command_patterns: HashSet<Vec<String>>,
    /// Exact shell command + cwd grants (session-scoped; no wildcards).
    pub(crate) exact_commands: HashSet<(String, PathBuf)>,
    pub(crate) sandbox_bypass_commands: HashSet<SandboxBypassKey>,
}

/// Shared server-owned runtime dependencies used by live turn execution.
pub struct ServerRuntimeDependencies {
    /// TODO: the router method is, take the binding of model and provider, then decide which ModelProviderSdk to call. so, let's move this functionality to ModelProviderSdkRegistry, as a method.
    /// Provider router facade for model invocation dispatch.
    #[allow(dead_code)]
    pub(crate) provider_router: Arc<dyn ProviderRouter>,
    /// Model catalog used to resolve builtin prompt metadata.
    pub(crate) model_catalog: Arc<dyn ModelCatalog>,
    /// SQLite database for session metadata, token stats, and pending queues.
    pub(crate) db: Arc<Database>,
    /// Shared app config loaded from user and optional workspace config files.
    pub(crate) config_store: Arc<std::sync::Mutex<AppConfigStore>>,
    /// User-level process context used before a concrete session exists.
    pub(crate) process_context: Arc<SessionRuntimeContext>,
    /// Set when the process owns the disk-backed MCP configuration.
    pub(crate) reload_mcp_from_disk: bool,
    pub(crate) tui_mcp_snapshot: StdMutex<Vec<devo_core::McpServerRecord>>,
    /// LRU of workspace-scoped contexts (canonical cwd → context).
    ///
    /// Avoids rebuilding MCP/tool registry/skill catalog on every
    /// `skill/list`, session cwd switch, or other `context_for_workspace` call.
    /// Invalidate via [`Self::invalidate_workspace_contexts`] when user MCP,
    /// skills, provider, or model config mutates.
    workspace_contexts: StdMutex<LruCache<PathBuf, Arc<SessionRuntimeContext>>>,
    // Read and increment only while holding workspace_contexts, so invalidation
    // and asynchronous load publication have one ordering point.
    workspace_context_generation: std::sync::atomic::AtomicU64,
    #[cfg(test)]
    workspace_load_pause: StdMutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
}

/// Builds an empty MCP manager for tests and bootstrap paths without servers.
pub fn empty_mcp_manager() -> Arc<dyn McpManager> {
    Arc::new(devo_mcp::manager::RmcpMcpManager::new(
        devo_core::McpConfig::default(),
        Default::default(),
    ))
}

impl ServerRuntimeDependencies {
    /// Creates a new bundle of runtime dependencies for the transport server.
    pub(crate) fn new(process_context: Arc<SessionRuntimeContext>, db: Arc<Database>) -> Self {
        Self {
            provider_router: process_context.provider_router(),
            model_catalog: Arc::clone(&process_context.model_catalog),
            db,
            config_store: Arc::clone(&process_context.config_store),
            process_context,
            reload_mcp_from_disk: false,
            tui_mcp_snapshot: StdMutex::new(Vec::new()),
            workspace_contexts: StdMutex::new(workspace_context_cache(
                WORKSPACE_CONTEXT_CACHE_CAPACITY,
            )),
            workspace_context_generation: std::sync::atomic::AtomicU64::new(0),
            #[cfg(test)]
            workspace_load_pause: StdMutex::new(None),
        }
    }

    pub(crate) async fn context_for_workspace(
        &self,
        workspace_root: &Path,
    ) -> anyhow::Result<Arc<SessionRuntimeContext>> {
        let cache_key = canonicalize_workspace_root(workspace_root);
        // Repeated config writes must not keep a caller retrying indefinitely.
        for _ in 0..3 {
            let generation = {
                let mut cache = self
                    .workspace_contexts
                    .lock()
                    .expect("workspace context cache mutex should not be poisoned");
                if let Some(cached) = cache.get(&cache_key) {
                    return Ok(Arc::clone(cached));
                }
                self.workspace_context_generation
                    .load(std::sync::atomic::Ordering::Relaxed)
            };

            let user_config_dir = self
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned")
                .user_config_dir()
                .to_path_buf();
            // Loading can discover MCP tools. Do not hold the cache lock across I/O.
            // Keep the large discovery future off the session/RPC call stack.
            let loaded = Box::pin(SessionRuntimeContext::load_for_workspace(
                user_config_dir,
                Some(workspace_root),
                &self.process_context,
            ))
            .await;

            #[cfg(test)]
            {
                let pause = self
                    .workspace_load_pause
                    .lock()
                    .expect("workspace load pause")
                    .take();
                if let Some((entered, release)) = pause {
                    entered.notify_one();
                    release.notified().await;
                }
            }

            let mut cache = self
                .workspace_contexts
                .lock()
                .expect("workspace context cache mutex should not be poisoned");
            if self
                .workspace_context_generation
                .load(std::sync::atomic::Ordering::Relaxed)
                != generation
            {
                // Discard both stale successes and stale configuration errors.
                continue;
            }
            // Another task may have filled the same key while we loaded.
            if let Some(cached) = cache.get(&cache_key) {
                return Ok(Arc::clone(cached));
            }
            let loaded = loaded?;
            cache.put(cache_key.clone(), Arc::clone(&loaded));
            return Ok(loaded);
        }
        anyhow::bail!("Workspace configuration changed repeatedly while loading; retry the request")
    }

    /// Atomically retire cached contexts and invalidate in-flight loads, while
    /// retaining the published contexts for a targeted runtime update.
    pub(crate) fn take_workspace_contexts(&self) -> Vec<Arc<SessionRuntimeContext>> {
        let mut cache = self
            .workspace_contexts
            .lock()
            .expect("workspace context cache mutex");
        let contexts = cache
            .iter()
            .map(|(_, context)| Arc::clone(context))
            .collect();
        self.workspace_context_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        cache.clear();
        contexts
    }

    /// Clears the workspace context LRU so the next lookup reloads from disk.
    ///
    /// Call after user-global config mutations (MCP enable, skills enable,
    /// provider upsert, model/preferences/write). Already-running sessions keep their
    /// own `Arc<SessionRuntimeContext>`; only subsequent lookups are affected.
    pub(crate) fn invalidate_workspace_contexts(&self) {
        let mut cache = self
            .workspace_contexts
            .lock()
            .expect("workspace context cache mutex should not be poisoned");
        self.workspace_context_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        cache.clear();
    }

    /// Resolves the full turn configuration used by the core query loop.
    #[cfg(test)]
    pub(crate) fn resolve_turn_config(
        &self,
        requested_model: Option<&str>,
        reasoning_effort_selection: Option<String>,
    ) -> TurnConfig {
        self.process_context
            .resolve_turn_config(requested_model, reasoning_effort_selection)
    }

    /// Should move the discover skill main logic to skills crate, and server just keep a simple wrapper.
    /// Returns the current skill catalog snapshot for one optional workspace root.
    pub(crate) fn discover_skills(
        &self,
        workspace_root: Option<&Path>,
        force_reload: bool,
    ) -> Result<Vec<SkillRecord>, SkillError> {
        self.process_context
            .discover_skills(workspace_root, force_reload)
    }

    pub(crate) fn set_skill_enabled(
        &self,
        path: PathBuf,
        enabled: bool,
        workspace_root: Option<&Path>,
    ) -> anyhow::Result<Vec<SkillRecord>> {
        let skills = self
            .process_context
            .set_skill_enabled(path, enabled, workspace_root)?;
        self.invalidate_workspace_contexts();
        Ok(skills)
    }

    /// Renders turn input items and resolves any referenced skills into prompt-visible messages.
    #[cfg(test)]
    pub(crate) fn resolve_input_items(
        &self,
        input: &[UserInput],
        workspace_root: Option<&Path>,
    ) -> Result<Option<ResolvedInput>, SkillError> {
        self.process_context
            .resolve_input_items(input, workspace_root)
    }
}

/// Mutable per-session runtime state owned by the server.
pub(crate) struct RuntimeSession {
    /// Durable leaf folded at restore. New seeds can still read their fork tip.
    pub(crate) deferred_history: bool,
    pub(crate) restored_leaf: Option<(Option<devo_protocol::native::ids::ItemId>, u64)>,
    /// Workspace-scoped runtime dependencies resolved when this session was created.
    pub(crate) runtime_context: Arc<SessionRuntimeContext>,
    /// Absolute rollout JSONL path for durable sessions (`None` when ephemeral).
    ///
    /// This is the actor/runtime source of truth for persistence location.
    /// Legacy [`SessionRecord`] is no longer owned here — build it only at
    /// fork/test/fixture boundaries that still speak packed-record APIs.
    pub(crate) rollout_path: Option<PathBuf>,
    /// Legacy/ACP compatibility metadata plus runtime accounting not yet
    /// represented by Native `Session`.
    ///
    /// First-party reads and fan-out must ask the session actor for its
    /// canonical Native snapshot instead of exposing this bag directly.
    pub(crate) summary: crate::runtime_session_summary::RuntimeSessionSummary,
    /// Lock-free snapshot of the session configuration for server coordination paths.
    pub(crate) config: SessionConfig,
    /// Canonical core session state used by the query loop.
    pub(crate) core_session: Arc<Mutex<SessionState>>,
    /// Currently active turn, if any.
    pub(crate) active_turn: Option<crate::turn::RuntimeTurn>,
    /// Latest terminal turn metadata for the session.
    pub(crate) latest_turn: Option<crate::turn::RuntimeTurn>,
    /// Number of items loaded or appended for the session.
    pub(crate) loaded_item_count: u64,
    /// Replay-friendly ordered history used by interactive clients during session resume.
    pub(crate) history_items: Vec<SessionHistoryEntry>,
    /// Canonical persisted turn items in prompt order for replay/compaction bookkeeping.
    pub(crate) persisted_turn_items: Vec<PersistedTurnItem>,
    /// Latest compaction snapshot used to rebuild the model-facing prompt view.
    pub(crate) latest_compaction_snapshot: Option<devo_core::CompactionSnapshotLine>,
    /// Completed Native turns keyed by turn id (plus persistence extras).
    ///
    /// Used by fork/rollback cuts and fork history copy (`append_turn_at`).
    /// Live status still prefers [`Self::active_turn`] / [`Self::latest_turn`].
    pub(crate) turns_by_id: HashMap<TurnId, crate::replay_hydrate::ReplayedTurn>,
    /// Shared handle to the pending-turn queue owned by `core_session`.
    pub(crate) pending_turn_queue: Arc<StdMutex<VecDeque<PendingInputItem>>>,
    /// Shared handle to the active-turn steer queue owned by `core_session`.
    pub(crate) steer_input_queue: Arc<StdMutex<VecDeque<PendingInputItem>>>,
    /// Tool exposure policy for turns run in this session.
    pub(crate) agent_tool_policy: devo_protocol::AgentToolPolicy,
    /// Optional maximum number of turns allowed in this session.
    pub(crate) max_turns: Option<u32>,
    /// Deferred completion info for in-progress assistant text item.
    /// Cleared when the item is completed; used for crash/interrupt recovery.
    pub(crate) deferred_assistant: Option<(devo_protocol::native::ids::ItemId, u64, String)>,
    /// Deferred completion info for in-progress reasoning text item.
    pub(crate) deferred_reasoning: Option<(devo_protocol::native::ids::ItemId, u64, String)>,
    /// Monotonic session-scoped item sequence counter.
    pub(crate) next_item_seq: u64,
    /// First user input captured from the session's first turn, used for title generation.
    pub(crate) first_user_input: Option<String>,
    /// Session-specific tool registry, used when the session was created with
    /// request-scoped tool sources such as ACP MCP servers.
    pub(crate) tool_registry: Option<Arc<ToolRegistry>>,
    /// Session-scoped ledger of files read/written by tools (used by `edit`).
    pub(crate) file_read_ledger: Arc<devo_core::tools::FileReadLedger>,
    /// Session-scoped approvals granted through ACP permission responses.
    pub(crate) session_approval_cache: ApprovalGrantCache,
    /// Turn-scoped approvals granted through ACP permission responses.
    pub(crate) turn_approval_cache: ApprovalGrantCache,
    /// Whether the locked session context has been written to rollout storage.
    pub(crate) session_context_recorded: bool,
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;

    use devo_core::Model;
    use devo_core::PresetModelCatalog;
    use devo_protocol::ProviderInfo;
    use devo_protocol::ProviderWireApi;
    use devo_provider::ProviderRoute;
    use pretty_assertions::assert_eq;

    use super::*;

    fn unique_temp_dir(name: &str) -> PathBuf {
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("devo-{name}-{nanos}-{id}"))
    }

    fn test_deps(config: &str) -> ServerRuntimeDependencies {
        let root = unique_temp_dir("turn-config-model-name");
        std::fs::create_dir_all(&root).expect("create root");
        std::fs::write(root.join("config.toml"), config).expect("write config");
        crate::test_support::TestRuntime::noop()
            .default_model("catalog-slug")
            .catalog(Arc::new(PresetModelCatalog::new(vec![
                Model {
                    slug: "catalog-slug".to_string(),
                    display_name: "Catalog Model".to_string(),
                    ..Model::default()
                },
                Model {
                    slug: "catalog-slug-thinking".to_string(),
                    display_name: "Catalog Thinking Model".to_string(),
                    ..Model::default()
                },
            ])))
            .deps(&root)
    }

    #[test]
    fn resolve_input_items_preserves_prompt_message_boundaries() {
        let deps = test_deps("");
        let resolved = deps
            .resolve_input_items(
                &[
                    UserInput::Text {
                        text: "first question".to_string(),
                    },
                    UserInput::Text {
                        text: "second context".to_string(),
                    },
                ],
                None,
            )
            .expect("resolve input")
            .expect("resolved input");

        assert_eq!(
            resolved,
            ResolvedInput {
                prompt_text: "first question\nsecond context".to_string(),
                prompt_messages: vec!["first question".to_string(), "second context".to_string()],
                images: Vec::new(),
                image_paths: Vec::new(),
            }
        );
    }

    #[test]
    fn resolve_input_items_reads_local_image_into_resolved_images() {
        use base64::Engine;

        let deps = test_deps("");
        let root = unique_temp_dir("session-context-local-image");
        let image_path = root.join("photo.png");
        std::fs::create_dir_all(&root).expect("create temp dir");
        let image_bytes = b"\x89PNG\r\n\x1a\n";
        std::fs::write(&image_path, image_bytes).expect("write png stub");

        let resolved = deps
            .resolve_input_items(
                &[UserInput::LocalImage {
                    path: image_path.clone(),
                    detail: None,
                }],
                None,
            )
            .expect("resolve input")
            .expect("resolved input");

        assert_eq!(resolved.prompt_text, "[image:photo.png]");
        assert_eq!(resolved.images.len(), 1);
        assert_eq!(resolved.image_paths, vec![image_path]);
        assert_eq!(resolved.images[0].mime_type, "image/png");
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&resolved.images[0].data_base64)
                .expect("decode image"),
            image_bytes
        );
    }

    #[tokio::test]
    async fn context_for_workspace_loads_distinct_project_provider_catalogs() {
        let deps = test_deps("");
        let root = unique_temp_dir("session-context-project-models");
        let workspace_a = root.join("workspace-a");
        let workspace_b = root.join("workspace-b");
        std::fs::create_dir_all(workspace_a.join(".devo")).expect("create workspace a config dir");
        std::fs::create_dir_all(workspace_b.join(".devo")).expect("create workspace b config dir");
        std::fs::write(
            workspace_a.join(".devo").join("providers.json"),
            r#"
{
  "provider": {
    "workspace-a": {
      "name": "Workspace A",
      "models": {
        "workspace-a-model": { "name": "Workspace A" }
      }
    }
  }
}
"#,
        )
        .expect("write workspace a provider catalog");
        std::fs::write(
            workspace_b.join(".devo").join("providers.json"),
            r#"
{
  "provider": {
    "workspace-b": {
      "name": "Workspace B",
      "models": {
        "workspace-b-model": { "name": "Workspace B" }
      }
    }
  }
}
"#,
        )
        .expect("write workspace b provider catalog");

        let context_a = deps
            .context_for_workspace(&workspace_a)
            .await
            .expect("load workspace a context");
        let context_b = deps
            .context_for_workspace(&workspace_b)
            .await
            .expect("load workspace b context");

        assert_eq!(
            context_a
                .model_catalog
                .get("workspace-a/workspace-a-model")
                .expect("workspace a model")
                .display_name,
            "Workspace A"
        );
        assert_eq!(
            context_b
                .model_catalog
                .get("workspace-b/workspace-b-model")
                .expect("workspace b model")
                .display_name,
            "Workspace B"
        );
        assert!(
            context_a
                .model_catalog
                .get("workspace-b/workspace-b-model")
                .is_none()
        );
        assert!(
            context_b
                .model_catalog
                .get("workspace-a/workspace-a-model")
                .is_none()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn context_for_workspace_reuses_provider_runtime_for_model_metadata_overrides() {
        let deps = test_deps(
            r#"
[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
wire_apis = ["openai_chat_completions"]

[model_bindings.main]
enabled = true
model_slug = "catalog-slug"
provider = "openrouter"
request_model = "catalog-slug"
invocation_method = "openai_chat_completions"
"#,
        );
        let workspace = unique_temp_dir("session-context-model-metadata");
        std::fs::create_dir_all(workspace.join(".devo")).expect("create workspace config dir");
        std::fs::write(
            workspace.join(".devo").join("providers.json"),
            r#"
{
  "provider": {
    "openrouter": {
      "models": {
        "catalog-slug": { "name": "Workspace Catalog Model" }
      }
    }
  }
}
"#,
        )
        .expect("write workspace provider catalog");

        let context = deps
            .context_for_workspace(&workspace)
            .await
            .expect("load workspace context");

        assert!(Arc::ptr_eq(
            &context.provider,
            &deps.process_context.provider
        ));
        assert!(Arc::ptr_eq(
            &context.provider_router(),
            &deps.process_context.provider_router()
        ));
        assert_eq!(
            context
                .model_catalog
                .get("openrouter/catalog-slug")
                .expect("workspace catalog model")
                .display_name,
            "Workspace Catalog Model"
        );

        let _ = std::fs::remove_dir_all(workspace);
    }

    #[tokio::test]
    async fn context_for_workspace_rebuilds_provider_when_provider_http_changes() {
        let deps = test_deps(
            r#"
[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
base_url = "https://openrouter.ai/api/v1"
wire_apis = ["openai_chat_completions"]

[model_bindings.main]
enabled = true
model_slug = "catalog-slug"
provider = "openrouter"
request_model = "vendor/model-name"
invocation_method = "openai_chat_completions"
"#,
        );
        let workspace = unique_temp_dir("session-context-provider-http");
        std::fs::create_dir_all(workspace.join(".devo")).expect("create workspace config dir");
        std::fs::write(
            workspace.join(".devo").join("config.toml"),
            r#"
[provider_http]
proxy_url = "http://workspace-proxy.example:8080"
"#,
        )
        .expect("write workspace config");

        let context = deps
            .context_for_workspace(&workspace)
            .await
            .expect("load workspace context");

        assert_eq!(context.provider.name(), "openai");

        let _ = std::fs::remove_dir_all(workspace);
    }

    #[tokio::test]
    async fn context_for_workspace_rebuilds_after_shared_provider_store_mutation() {
        let deps = test_deps(
            r#"
[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
wire_apis = ["openai_chat_completions"]

[model_bindings.main]
enabled = true
model_slug = "catalog-slug"
provider = "openrouter"
request_model = "vendor/model-name"
invocation_method = "openai_chat_completions"
"#,
        );
        let workspace = unique_temp_dir("session-context-provider-store-mutation");
        std::fs::create_dir_all(&workspace).expect("create workspace");

        let initial = deps
            .context_for_workspace(&workspace)
            .await
            .expect("load initial workspace context");

        let mut provider = deps
            .config_store
            .lock()
            .expect("config store")
            .provider_connections()
            .expect("read provider Connection")
            .into_iter()
            .next()
            .expect("migrated provider Connection");
        provider.base_url = Some("https://updated.example/v1".to_string());
        deps.config_store
            .lock()
            .expect("config store")
            .upsert_provider_connection(ProviderInfo { ..provider }, None, None, None)
            .expect("persist provider Connection update");
        deps.invalidate_workspace_contexts();

        let updated = deps
            .context_for_workspace(&workspace)
            .await
            .expect("load updated workspace context");
        assert!(!Arc::ptr_eq(
            &initial.provider_router(),
            &updated.provider_router()
        ));

        let _ = std::fs::remove_dir_all(workspace);
    }

    #[tokio::test]
    async fn reload_provider_router_picks_up_new_connection_without_restart() {
        let deps = test_deps("");
        let workspace = unique_temp_dir("provider-router-reload");
        std::fs::create_dir_all(&workspace).expect("create workspace");

        let context = deps
            .context_for_workspace(&workspace)
            .await
            .expect("load workspace context");
        let codex_route =
            ProviderRoute::connection("openai-codex", ProviderWireApi::OpenAIResponses);

        let before = context
            .reload_provider_router()
            .await
            .expect("reload router before connect");
        assert!(
            !before.has_route(&codex_route),
            "precondition: codex route absent before the connection exists"
        );

        deps.config_store
            .lock()
            .expect("config store")
            .upsert_provider_connection_with_baseline(
                ProviderInfo {
                    id: "openai-codex".to_string(),
                    name: "Codex".to_string(),
                    base_url: Some("https://chatgpt.com/backend-api/codex".to_string()),
                    wire_apis: vec![ProviderWireApi::OpenAIResponses],
                    enabled: true,
                    ..ProviderInfo::default()
                },
                None,
                None,
                None,
                /*builtin_baseline*/ None,
            )
            .expect("persist codex connection");

        let after = context
            .reload_provider_router()
            .await
            .expect("reload router after connect");
        assert!(
            after.has_route(&codex_route),
            "codex route must appear after connect without a restart"
        );

        let _ = std::fs::remove_dir_all(workspace);
    }

    #[tokio::test]
    async fn context_for_workspace_caches_same_canonical_cwd() {
        let deps = test_deps("");
        let workspace = unique_temp_dir("session-context-cache");
        std::fs::create_dir_all(&workspace).expect("create workspace");

        let first = deps
            .context_for_workspace(&workspace)
            .await
            .expect("load workspace context");
        let via_dot = workspace.join(".");
        let second = deps
            .context_for_workspace(&via_dot)
            .await
            .expect("load cached workspace context");

        assert!(Arc::ptr_eq(&first, &second));

        deps.invalidate_workspace_contexts();
        let third = deps
            .context_for_workspace(&workspace)
            .await
            .expect("reload workspace context");
        assert!(!Arc::ptr_eq(&first, &third));

        let _ = std::fs::remove_dir_all(workspace);
    }

    #[tokio::test]
    async fn context_for_workspace_reuses_mcp_manager_when_provider_configured() {
        let deps = test_deps(
            r#"
[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
wire_apis = ["openai_chat_completions"]

[model_bindings.main]
enabled = true
model_slug = "catalog-slug"
provider = "openrouter"
request_model = "vendor/model-name"
invocation_method = "openai_chat_completions"
"#,
        );
        let workspace = unique_temp_dir("session-context-mcp-reuse");
        std::fs::create_dir_all(&workspace).expect("create workspace");

        let context = deps
            .context_for_workspace(&workspace)
            .await
            .expect("load workspace context");

        assert!(Arc::ptr_eq(
            &context.mcp_manager,
            &deps.process_context.mcp_manager
        ));
        assert!(Arc::ptr_eq(
            &context.tool_registry(),
            &deps.process_context.tool_registry()
        ));

        let _ = std::fs::remove_dir_all(workspace);
    }

    #[tokio::test]
    async fn context_for_workspace_retries_load_invalidated_by_mcp_disable() {
        let deps = Arc::new(test_deps(
            "[mcp_servers.target]\ncommand = \"__missing_workspace_generation_test__\"\nenabled = true\n",
        ));
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join(".devo")).unwrap();
        // A workspace-owned sibling forces an independent manager for the inherited target.
        std::fs::write(
            workspace.path().join(".devo/config.toml"),
            "[mcp_servers.sibling]\ncommand = \"__unused__\"\nenabled = false\n",
        )
        .unwrap();
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *deps.workspace_load_pause.lock().unwrap() =
            Some((Arc::clone(&entered), Arc::clone(&release)));
        let pending = {
            let deps = Arc::clone(&deps);
            let path = workspace.path().to_path_buf();
            tokio::spawn(async move { deps.context_for_workspace(&path).await })
        };
        tokio::time::timeout(std::time::Duration::from_secs(10), entered.notified())
            .await
            .expect("workspace load reached publication boundary");
        deps.config_store
            .lock()
            .unwrap()
            .set_mcp_server_enabled("target", /*enabled*/ false)
            .unwrap();
        deps.invalidate_workspace_contexts();
        release.notify_one();
        let context = tokio::time::timeout(std::time::Duration::from_secs(10), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let mut states = context
            .mcp_manager
            .statuses()
            .await
            .unwrap()
            .into_iter()
            .map(|status| (status.server_id.0, status.startup_state))
            .collect::<Vec<_>>();
        states.sort_by(|left, right| left.0.cmp(&right.0));
        assert_eq!(
            states,
            vec![
                ("sibling".to_string(), devo_core::McpStartupState::Disabled),
                ("target".to_string(), devo_core::McpStartupState::Disabled),
            ]
        );
        let cached = deps.context_for_workspace(workspace.path()).await.unwrap();
        assert!(Arc::ptr_eq(&context, &cached));
    }

    #[tokio::test]
    async fn context_for_workspace_evicts_oldest_when_over_capacity() {
        let deps = test_deps("");
        {
            let mut cache = deps
                .workspace_contexts
                .lock()
                .expect("workspace context cache mutex should not be poisoned");
            *cache = workspace_context_cache(2);
        }

        let root = unique_temp_dir("session-context-lru");
        let workspace_a = root.join("a");
        let workspace_b = root.join("b");
        let workspace_c = root.join("c");
        for workspace in [&workspace_a, &workspace_b, &workspace_c] {
            std::fs::create_dir_all(workspace).expect("create workspace");
        }

        let context_a = deps
            .context_for_workspace(&workspace_a)
            .await
            .expect("load a");
        let _context_b = deps
            .context_for_workspace(&workspace_b)
            .await
            .expect("load b");
        let _context_c = deps
            .context_for_workspace(&workspace_c)
            .await
            .expect("load c");

        let reloaded_a = deps
            .context_for_workspace(&workspace_a)
            .await
            .expect("reload a");
        assert!(!Arc::ptr_eq(&context_a, &reloaded_a));
        assert_eq!(
            deps.workspace_contexts
                .lock()
                .expect("workspace context cache mutex should not be poisoned")
                .len(),
            2
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn resolve_turn_config_uses_canonical_model_reference_and_request_model() {
        let deps = test_deps(
            r#"
[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
wire_apis = ["openai_chat_completions"]

[providers.other]
enabled = true
name = "Other"
wire_apis = ["openai_chat_completions"]

[model_bindings.main]
enabled = true
model_slug = "catalog-slug"
provider = "openrouter"
request_model = "vendor/model-name"
invocation_method = "openai_chat_completions"
"#,
        );

        let loaded = deps
            .config_store
            .lock()
            .expect("config store")
            .effective_config()
            .provider
            .providers
            .get("openrouter")
            .and_then(|provider| provider.web_search.as_ref())
            .cloned();
        eprintln!("loaded provider web_search: {loaded:?}");

        let turn_config = deps.resolve_turn_config(
            Some("vendor/model-name"),
            /*reasoning_effort_selection*/ None,
        );

        assert_eq!(turn_config.model.slug, "openrouter/vendor/model-name");
        assert_eq!(turn_config.request_model, "vendor/model-name");
        assert_eq!(
            turn_config.provider_route,
            ProviderRoute::connection("openrouter", ProviderWireApi::OpenAIChatCompletions)
        );
    }

    #[test]
    fn resolve_turn_config_maps_canonical_variant_ref_to_binding_request_model() {
        let deps = test_deps(
            r#"
[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
wire_apis = ["openai_chat_completions"]

[model_bindings.main]
enabled = true
model_slug = "openrouter/vendor/model-name"
provider = "openrouter"
request_model = "vendor/model-name"
invocation_method = "openai_chat_completions"

[model_bindings.thinking]
enabled = true
model_slug = "openrouter/vendor/model-name-thinking"
provider = "openrouter"
request_model = "vendor/model-name-thinking"
invocation_method = "openai_chat_completions"

[model_bindings.other-thinking]
enabled = true
model_slug = "other/other-provider/model-name-thinking"
provider = "other"
request_model = "other-provider/model-name-thinking"
invocation_method = "openai_chat_completions"
"#,
        );

        let turn_config = deps.resolve_turn_config(Some("openrouter/vendor/model-name"), None);

        assert_eq!(
            turn_config.provider_request_model("openrouter/vendor/model-name-thinking"),
            "vendor/model-name-thinking"
        );
        assert_eq!(
            turn_config.provider_route,
            ProviderRoute::connection("openrouter", ProviderWireApi::OpenAIChatCompletions)
        );
    }

    #[test]
    fn resolve_turn_config_applies_web_search_provider_override() {
        let deps = test_deps(
            r#"
[tools.web_search]
mode = "disabled"

[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
wire_apis = ["openai_chat_completions"]

[providers.openrouter.web_search]
mode = "provider"

[model_bindings.main]
enabled = true
model_slug = "catalog-slug"
provider = "openrouter"
request_model = "vendor/model-name"
invocation_method = "openai_chat_completions"
"#,
        );

        let turn_config = deps.resolve_turn_config(
            Some("vendor/model-name"),
            /*reasoning_effort_selection*/ None,
        );

        assert_eq!(
            turn_config.web_search,
            devo_core::ResolvedWebSearchConfig::Provider
        );
    }

    #[test]
    fn resolve_turn_config_applies_web_search_binding_override() {
        let deps = test_deps(
            r#"
[tools.web_search]
mode = "disabled"

[defaults]
model_binding = "main"

[providers.openrouter]
enabled = true
name = "OpenRouter"
wire_apis = ["openai_chat_completions"]

[providers.openrouter.web_search]
mode = "provider"

[model_bindings.main]
enabled = true
model_slug = "catalog-slug"
provider = "openrouter"
request_model = "vendor/model-name"
invocation_method = "openai_chat_completions"

[model_bindings.main.web_search]
mode = "disabled"
"#,
        );

        let turn_config = deps.resolve_turn_config(
            Some("vendor/model-name"),
            /*reasoning_effort_selection*/ None,
        );

        assert_eq!(
            turn_config.web_search,
            devo_core::ResolvedWebSearchConfig::Disabled
        );
    }
}
