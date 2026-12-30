mod child_models;

use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;

use anyhow::Context;
use devo_core::AUTH_CONFIG_FILE_NAME;
use devo_core::AgentsMdConfig;
use devo_core::AppConfig;
use devo_core::AppConfigStore;
use devo_core::AuthCredentialKind;
use devo_core::FileSystemSkillCatalog;
use devo_core::McpManager;
use devo_core::Model;
use devo_core::ModelCatalog;
use devo_core::PresetModelCatalog;
use devo_core::ProviderConfigFile;
use devo_core::ProviderHttpConfig;
use devo_core::ProviderRequestModelMap;
use devo_core::ResolvedSkill;
use devo_core::ResolvedWebFetchConfig;
use devo_core::ResolvedWebSearchConfig;
use devo_core::SessionConfig;
use devo_core::SessionState;
use devo_core::SkillCatalog;
use devo_core::SkillError;
use devo_core::SkillSelector;
use devo_core::TurnConfig;
use devo_core::WebFetchConfig;
use devo_core::WebSearchConfig;
use devo_core::default_base_instructions;
use devo_core::normalize_native_path;
use devo_core::provider_request_config;
use devo_core::provider_runtime_config_changed;
use devo_core::read_user_auth_config;
use devo_core::resolve_web_fetch_config;
use devo_core::resolve_web_search_config;
use devo_core::tools::ToolPlanConfig;
use devo_core::tools::ToolRegistry;
use devo_core::tools::handlers;
use devo_mcp::manager::RmcpMcpManager;
use devo_protocol::ModelRequest;
use devo_protocol::ModelResponse;
use devo_protocol::SkillDependencies as ProtocolSkillDependencies;
use devo_protocol::SkillInterface as ProtocolSkillInterface;
use devo_protocol::SkillScope as ProtocolSkillScope;
use devo_protocol::SkillToolDependency as ProtocolSkillToolDependency;
use devo_protocol::StreamEvent;
use devo_protocol::native::ids::SessionId;
use devo_provider::ModelProviderSDK;
use devo_provider::MultiProviderRouter;
use devo_provider::ProviderRoute;
use devo_provider::ProviderRouter;
use devo_provider::UsageObserver;
use futures::Stream;
use sha2::{Digest, Sha256};

use crate::SkillRecord;
use crate::load_server_provider;
use devo_protocol::native::item::UserInput;

pub(crate) struct SessionRuntimeContext {
    provider: Arc<dyn ModelProviderSDK>,
    /// Live provider router. Wrapped so provider connection changes (provider
    /// upsert/disconnect, OAuth login) can swap the Arc for the next turn the
    /// same way `registry` does for tools: sessions capture the router at
    /// creation, and without the slot a connection added after session start
    /// would route through the boot-time table forever.
    pub(crate) provider_router: Arc<StdMutex<Arc<dyn ProviderRouter>>>,
    child_route_inputs: StdMutex<child_models::ChildRouteInputs>,
    /// Live tool registry. Wrapped so MCP enable/disable can swap the Arc for
    /// the next turn without rebuilding the whole process context graph.
    pub(crate) registry: Arc<StdMutex<Arc<ToolRegistry>>>,
    pub(crate) mcp_manager: Arc<dyn McpManager>,
    pub(crate) live_workspace_mcp: StdMutex<Option<Arc<dyn McpManager>>>,
    pub(crate) default_model: String,
    pub(crate) model_catalog: Arc<dyn ModelCatalog>,
    pub(crate) skill_catalog: Arc<StdMutex<Box<dyn SkillCatalog + Send>>>,
    pub(crate) agents_md: AgentsMdConfig,
    pub(crate) config_store: Arc<std::sync::Mutex<AppConfigStore>>,
    /// Provider settings used to build this context's live adapters.
    ///
    /// `config_store` is shared and is intentionally mutable for settings
    /// writes, so runtime reuse must compare against this immutable snapshot
    /// instead of reading the current store through the inherited context.
    pub(crate) provider_catalog_snapshot: ProviderConfigFile,
    pub(crate) provider_http_snapshot: ProviderHttpConfig,
}

struct RoutedModelProvider {
    router: Arc<dyn ProviderRouter>,
    route: ProviderRoute,
    provider_name: String,
}

impl RoutedModelProvider {
    fn new(router: Arc<dyn ProviderRouter>, route: ProviderRoute, provider_name: String) -> Self {
        Self {
            router,
            route,
            provider_name,
        }
    }
}

#[async_trait::async_trait]
impl ModelProviderSDK for RoutedModelProvider {
    async fn completion(&self, request: ModelRequest) -> anyhow::Result<ModelResponse> {
        self.router
            .complete(self.route.clone(), request)
            .await
            .map_err(anyhow::Error::new)
    }

    async fn completion_with_usage_observer(
        &self,
        request: ModelRequest,
        usage_observer: UsageObserver,
    ) -> anyhow::Result<ModelResponse> {
        self.router
            .complete_with_usage_observer(self.route.clone(), request, usage_observer)
            .await
            .map_err(anyhow::Error::new)
    }

    async fn completion_stream(
        &self,
        request: ModelRequest,
    ) -> anyhow::Result<Pin<Box<dyn Stream<Item = anyhow::Result<StreamEvent>> + Send>>> {
        self.router
            .stream(self.route.clone(), request)
            .await
            .map_err(anyhow::Error::new)
    }

    fn name(&self) -> &str {
        &self.provider_name
    }
}

impl SessionRuntimeContext {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn from_parts(
        provider: Arc<dyn ModelProviderSDK>,
        provider_router: Arc<dyn ProviderRouter>,
        registry: Arc<ToolRegistry>,
        mcp_manager: Arc<dyn McpManager>,
        default_model: String,
        model_catalog: Arc<dyn ModelCatalog>,
        skill_catalog: Arc<StdMutex<Box<dyn SkillCatalog + Send>>>,
        agents_md: AgentsMdConfig,
        config_store: Arc<std::sync::Mutex<AppConfigStore>>,
    ) -> Self {
        let (provider_catalog_snapshot, provider_http_snapshot, child_route_inputs) = {
            let config_store = config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            let config = config_store.effective_config();
            (
                config.provider_catalog_config(),
                config.provider_http.clone(),
                child_models::ChildRouteInputs::capture(config, config_store.user_config_dir()),
            )
        };
        Self {
            provider,
            provider_router: Arc::new(StdMutex::new(provider_router)),
            child_route_inputs: StdMutex::new(child_route_inputs),
            registry: Arc::new(StdMutex::new(registry)),
            mcp_manager,
            live_workspace_mcp: StdMutex::new(None),
            default_model,
            model_catalog,
            skill_catalog,
            agents_md,
            config_store,
            provider_catalog_snapshot,
            provider_http_snapshot,
        }
    }

    pub(crate) fn tool_registry(&self) -> Arc<ToolRegistry> {
        Arc::clone(
            &self
                .registry
                .lock()
                .expect("tool registry mutex should not be poisoned"),
        )
    }

    pub(crate) fn replace_tool_registry(&self, registry: Arc<ToolRegistry>) {
        *self
            .registry
            .lock()
            .expect("tool registry mutex should not be poisoned") = registry;
    }

    /// Exposes the process router for provider-level operations such as hosted
    /// web capability probes, which do not belong to a specific session.
    pub(crate) fn provider_router(&self) -> Arc<dyn ProviderRouter> {
        Arc::clone(
            &self
                .provider_router
                .lock()
                .expect("provider router mutex should not be poisoned"),
        )
    }

    /// Snapshot the installed router and its credential/config inputs together.
    /// Hash the captured binding, not current files that a reload may not yet use.
    pub(crate) fn hosted_web_probe_snapshot(
        &self,
        route: &ProviderRoute,
    ) -> (Arc<dyn ProviderRouter>, Option<String>) {
        let router = self.provider_router.lock().expect("provider router mutex");
        let identity = self
            .child_route_inputs
            .lock()
            .ok()
            .and_then(|inputs| Self::hosted_web_probe_identity(route, &inputs));
        (Arc::clone(&router), identity)
    }

    fn hosted_web_probe_identity(
        route: &ProviderRoute,
        inputs: &child_models::ChildRouteInputs,
    ) -> Option<String> {
        let ProviderRoute::Connection {
            provider_id,
            wire_api,
            model_id,
        } = route
        else {
            return None;
        };
        // The provider catalog only supplies metadata; configured routes must
        // declare their own endpoint. Without a captured binding, don't persist.
        let provider = inputs.providers.providers.get(provider_id)?;
        let configured_endpoint = model_id
            .as_ref()
            .and_then(|model_id| provider.models.get(model_id))
            .and_then(|model| model.base_url.as_ref())
            .or(provider.base_url.as_ref())?;
        if configured_endpoint.trim().is_empty() {
            return None;
        }
        let base_url = match wire_api {
            devo_protocol::ProviderWireApi::AnthropicMessages => configured_endpoint
                .trim_end_matches('/')
                .strip_suffix("/v1")
                .unwrap_or(configured_endpoint.trim_end_matches('/'))
                .to_string(),
            devo_protocol::ProviderWireApi::OpenAIChatCompletions
            | devo_protocol::ProviderWireApi::OpenAIResponses => {
                crate::provider_config::normalize_openai_base_url(configured_endpoint)
            }
            devo_protocol::ProviderWireApi::GoogleGenerativeAi => configured_endpoint.clone(),
        };
        let auth = inputs.auth.as_ref()?;
        let credential_id =
            crate::provider_config::resolve_provider_credential_id(provider_id, provider, auth)?;
        let credential = auth.credentials.get(&credential_id)?;
        let credential_identity = match credential.kind {
            AuthCredentialKind::ApiKey if !credential.value.is_empty() => {
                let value_hash = Sha256::digest(credential.value.as_bytes());
                format!(
                    "api-key:{}",
                    value_hash
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()
                )
            }
            AuthCredentialKind::Oauth => {
                let account_id = credential.account_id.as_deref()?.trim();
                if account_id.is_empty() {
                    return None;
                }
                format!("oauth:{credential_id}:{account_id}")
            }
            AuthCredentialKind::ApiKey => return None,
        };
        let headers = serde_json::to_vec(&provider.headers.as_ref()).ok()?;
        let transport = serde_json::to_vec(&inputs.http).ok()?;
        let mut identity = Vec::new();
        for part in [
            provider_id.as_bytes(),
            wire_api.as_str().as_bytes(),
            base_url.as_bytes(),
            model_id.as_deref().unwrap_or_default().as_bytes(),
            credential_identity.as_bytes(),
            &headers,
            &transport,
        ] {
            identity.extend_from_slice(&(part.len() as u64).to_be_bytes());
            identity.extend_from_slice(part);
        }
        Some(
            Sha256::digest(identity)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
        )
    }

    /// Rebuilds this context's Connection routes from its current on-disk
    /// provider config and installs them in place.
    ///
    /// Provider connections can change at any time (`provider/upsert`, OAuth
    /// login writing `auth.json`) while sessions capture their router at
    /// creation; without this refresh a connection added after the session
    /// started fails every turn with "provider route not configured". The
    /// default provider is kept so sessions on the Default route keep their
    /// model selection.
    pub(crate) async fn reload_provider_router(&self) -> anyhow::Result<Arc<MultiProviderRouter>> {
        let (provider_config, provider_http, user_config_dir, route_config) = {
            let mut config_store = self
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            // Connection mutations land through other store instances (the
            // process store in provider/upsert) and only touch the files, so
            // re-read from disk instead of trusting this instance's snapshot.
            config_store
                .reload()
                .map_err(|error| anyhow::anyhow!(error))
                .context("failed to reload app config for provider router refresh")?;
            let config = config_store.effective_config().clone();
            (
                config.provider_catalog_config(),
                config.provider_http.clone(),
                config_store.user_config_dir().to_path_buf(),
                config,
            )
        };
        let effective = devo_core::effective_provider_catalog_with_home(
            &provider_config,
            Some(user_config_dir.as_path()),
        )
        .context("failed to merge live provider catalog with user configuration")?;
        let mut auth = read_user_auth_config(&user_config_dir.join(AUTH_CONFIG_FILE_NAME))?;
        let mut stable_routes = None;
        // OAuth refresh may update auth during adapter creation. Rebuild from
        // that result, rather than claiming an adapter used a later credential.
        // Continual external edits fail closed instead of publishing stale routes.
        for _ in 0..3 {
            let routes = crate::provider_config::build_connection_route_table(
                &provider_config,
                &effective,
                &provider_http,
                &auth,
                &user_config_dir,
            )
            .await?;
            let latest_auth = read_user_auth_config(&user_config_dir.join(AUTH_CONFIG_FILE_NAME))?;
            if latest_auth == auth {
                stable_routes = Some(routes);
                break;
            }
            auth = latest_auth;
        }
        let routes = stable_routes
            .context("provider authentication changed during reload; retry reconnecting")?;
        let mut router = MultiProviderRouter::new(Arc::clone(&self.provider));
        for (route, provider) in routes {
            router.insert_route(route, provider);
        }
        let router = Arc::new(router);
        let mut inputs = child_models::ChildRouteInputs::capture(&route_config, &user_config_dir);
        inputs.auth = Some(auth);
        let mut installed = self.provider_router.lock().expect("provider router mutex");
        *self
            .child_route_inputs
            .lock()
            .expect("child route inputs mutex") = inputs;
        *installed = Arc::clone(&router) as Arc<dyn ProviderRouter>;
        Ok(router)
    }

    pub(crate) async fn load_for_workspace(
        user_config_dir: PathBuf,
        workspace_root: Option<&Path>,
        inherited_context: &SessionRuntimeContext,
    ) -> anyhow::Result<Arc<Self>> {
        let config_store = Arc::new(std::sync::Mutex::new(AppConfigStore::load(
            user_config_dir.clone(),
            workspace_root,
        )?));
        let config = config_store
            .lock()
            .expect("app config store mutex should not be poisoned")
            .effective_config()
            .clone();
        let inherited_config = inherited_context
            .config_store
            .lock()
            .expect("inherited app config store mutex should not be poisoned")
            .effective_config()
            .clone();
        let provider_catalog = config.provider_catalog_config();
        let provider_runtime_config_changed = provider_runtime_config_changed(
            &provider_catalog,
            &inherited_context.provider_catalog_snapshot,
        ) || config.provider_http
            != inherited_context.provider_http_snapshot;
        let workspace_owns_mcp_servers = !config_store
            .lock()
            .expect("app config store mutex should not be poisoned")
            .workspace_mcp_server_ids()?
            .is_empty();
        let mcp_runtime_equivalent =
            !workspace_owns_mcp_servers && config.mcp_runtime == inherited_config.mcp_runtime;
        let oauth_credentials_equivalent = config.mcp_oauth_credentials_store.unwrap_or_default()
            == inherited_config
                .mcp_oauth_credentials_store
                .unwrap_or_default();
        let tool_plan = ToolPlanConfig::from_app_config(&config);
        let inherited_tool_plan = ToolPlanConfig::from_app_config(&inherited_config);
        // Reuse inherited MCP manager when config matches so we do not re-run
        // discover_tools() (which starts lazy servers such as docker-backed MCP).
        // Share the registry too when the tool plan is unchanged; otherwise rebuild
        // the registry on top of the shared manager.
        let (registry, mcp_manager) = if mcp_runtime_equivalent && oauth_credentials_equivalent {
            if tool_plan == inherited_tool_plan {
                (
                    Arc::clone(&inherited_context.registry),
                    Arc::clone(&inherited_context.mcp_manager),
                )
            } else {
                let mcp_manager = Arc::clone(&inherited_context.mcp_manager);
                let registry = Arc::new(StdMutex::new(Arc::new(
                    handlers::build_registry_from_plan_with_mcp(
                        &tool_plan,
                        Arc::clone(&mcp_manager),
                    )
                    .await,
                )));
                (registry, mcp_manager)
            }
        } else {
            let mcp_manager: Arc<dyn McpManager> = Arc::new(RmcpMcpManager::new(
                config.mcp_runtime.clone(),
                config.mcp_oauth_credentials_store.unwrap_or_default(),
            ));
            let registry = Arc::new(StdMutex::new(Arc::new(
                handlers::build_registry_from_plan_with_mcp(&tool_plan, Arc::clone(&mcp_manager))
                    .await,
            )));
            (registry, mcp_manager)
        };
        let model_catalog: Arc<dyn ModelCatalog> =
            Arc::new(PresetModelCatalog::load_from_provider_config_with_home(
                &provider_catalog,
                &config.provider.model_overrides,
                Some(user_config_dir.as_path()),
            )?);
        let default_model = model_catalog
            .resolve_for_turn(None)
            .ok()
            .map(|model| model.slug.clone());
        let (provider, provider_router, provider_default_model, child_route_inputs) =
            if provider_runtime_config_changed {
                let provider =
                    load_server_provider(&config, default_model.as_deref(), &user_config_dir)
                        .await
                        .context("load server provider for session workspace")?;
                (
                    provider.provider,
                    provider.provider_router,
                    provider.default_model,
                    child_models::ChildRouteInputs::capture(&config, &user_config_dir),
                )
            } else {
                let router = inherited_context
                    .provider_router
                    .lock()
                    .expect("provider router mutex");
                let inputs = inherited_context
                    .child_route_inputs
                    .lock()
                    .expect("child route inputs mutex")
                    .clone();
                (
                    Arc::clone(&inherited_context.provider),
                    Arc::clone(&router),
                    // An empty discovery catalog must not erase the model of the
                    // provider we are retaining (including injected providers).
                    default_model.unwrap_or_else(|| inherited_context.default_model.clone()),
                    inputs,
                )
            };
        let skill_workspace_root = workspace_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
        let skill_catalog = Arc::new(StdMutex::new(
            Box::new(FileSystemSkillCatalog::with_devo_home(
                config.skills.clone(),
                user_config_dir,
                skill_workspace_root,
                config.project_root_markers.clone(),
            )) as Box<dyn SkillCatalog + Send>,
        ));

        Ok(Arc::new(Self {
            provider,
            provider_router: Arc::new(StdMutex::new(provider_router)),
            child_route_inputs: StdMutex::new(child_route_inputs),
            registry,
            mcp_manager,
            live_workspace_mcp: StdMutex::new(None),
            default_model: provider_default_model,
            model_catalog,
            skill_catalog,
            agents_md: AgentsMdConfig {
                project_root_markers: config.project_root_markers.clone(),
                ..AgentsMdConfig::default()
            },
            config_store,
            provider_catalog_snapshot: provider_catalog,
            provider_http_snapshot: config.provider_http.clone(),
        }))
    }

    #[cfg(test)]
    pub(crate) fn default_provider_for_tests(&self) -> &Arc<dyn ModelProviderSDK> {
        &self.provider
    }

    /// Review and cell watch use the original default adapter, including when
    /// a workspace has installed a custom router for turn requests.
    pub(crate) fn metered_default_provider(
        &self,
        ledger: &crate::usage_ledger::UsageLedger,
        call: crate::usage_ledger::MeteredCall,
    ) -> Arc<crate::usage_ledger::MeteredProvider> {
        ledger.metered_provider(Arc::clone(&self.provider), call)
    }

    /// Resolves an underlying provider for a route. Session-bound model calls
    /// must pass this provider through `UsageLedger::metered_provider` before
    /// invoking it.
    pub(crate) fn raw_provider_for_route(&self, route: ProviderRoute) -> Arc<dyn ModelProviderSDK> {
        let provider_name = match &route {
            ProviderRoute::Default => self.provider.name().to_owned(),
            ProviderRoute::Connection { provider_id, .. } => provider_id.clone(),
        };
        Arc::new(RoutedModelProvider::new(
            self.provider_router(),
            route,
            provider_name,
        ))
    }

    pub(crate) fn hook_runner(&self) -> Option<devo_core::HookRunner> {
        let hooks = {
            let config_store = self
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            config_store.effective_config().hooks.clone()
        };
        (!hooks.is_empty()).then(|| devo_core::HookRunner::new(hooks))
    }

    pub(crate) fn new_session_state(
        &self,
        session_id: SessionId,
        cwd: PathBuf,
        additional_directories: Vec<PathBuf>,
    ) -> SessionState {
        let mut session_config = {
            let config_store = self
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            SessionConfig::for_new_session(
                config_store.effective_config(),
                &cwd,
                &additional_directories,
            )
        };
        let available_skills = {
            let mut skill_catalog = self
                .skill_catalog
                .lock()
                .expect("skill catalog mutex should not be poisoned");
            match skill_catalog.available_skills(Some(&cwd), None) {
                Ok(available) => available,
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        cwd = %cwd.display(),
                        "failed to render available skills instructions"
                    );
                    None
                }
            }
        };
        session_config.agents_md = self.agents_md.clone();
        session_config.set_available_skills(available_skills);
        let mut state = SessionState::new(session_config, cwd);
        state.id = session_id.to_string();
        state
    }

    pub(crate) fn live_model_catalog(&self) -> Option<PresetModelCatalog> {
        let store = self.config_store.lock().expect("config store mutex");
        let config = store.effective_config();
        PresetModelCatalog::load_from_provider_config_with_home(
            &config.provider_catalog_config(),
            &config.provider.model_overrides,
            Some(store.user_config_dir()),
        )
        .ok()
    }

    fn catalog_model_or_fallback(&self, model_slug: &str) -> Model {
        self.live_model_catalog()
            .as_ref()
            .and_then(|catalog| catalog.get(model_slug).cloned())
            .or_else(|| self.model_catalog.get(model_slug).cloned())
            .unwrap_or_else(|| Model {
                slug: model_slug.to_string(),
                base_instructions: default_base_instructions().to_string(),
                ..Model::default()
            })
    }

    pub(crate) fn resolve_turn_model(&self, requested_model: Option<&str>) -> Model {
        let live = self.live_model_catalog();
        let catalog: &dyn ModelCatalog = live
            .as_ref()
            .filter(|catalog| !catalog.list_visible().is_empty())
            .map(|catalog| catalog as &dyn ModelCatalog)
            .unwrap_or(self.model_catalog.as_ref());
        if let Some(model) = requested_model.and_then(|requested| {
            catalog.get(requested).or_else(|| {
                requested
                    .rsplit_once('/')
                    .and_then(|(base, _)| catalog.get(base))
            })
        }) {
            return model.clone();
        }
        catalog
            .resolve_for_turn(Some(&self.default_model))
            .or_else(|_| catalog.resolve_for_turn(None))
            .cloned()
            .unwrap_or_else(|_| Model {
                slug: self.default_model.clone(),
                base_instructions: default_base_instructions().to_string(),
                ..Model::default()
            })
    }

    pub(crate) fn resolve_turn_config(
        &self,
        requested_model: Option<&str>,
        reasoning_effort_selection: Option<String>,
    ) -> TurnConfig {
        let (config, user_config_dir) = {
            let config_store = self
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            (
                config_store.effective_config().clone(),
                config_store.user_config_dir().to_path_buf(),
            )
        };
        let provider_config = config.provider_catalog_config();
        // Resolve live metadata over pinned user connection routes.
        let mut effective = devo_core::effective_provider_catalog_with_home(
            &provider_config,
            Some(user_config_dir.as_path()),
        )
        .unwrap_or_else(|_| provider_config.clone());
        // A process started before the first discovery has no default yet.
        // Keep implicit resolution consistent with workspace startup, where
        // browse-only templates cannot become the selected connection.
        if requested_model.is_none() && !provider_config.providers.is_empty() {
            effective
                .providers
                .retain(|id, _| provider_config.providers.contains_key(id));
        }
        let selected_model = requested_model
            .or(effective.model.as_deref())
            .or(Some(self.default_model.as_str()));
        let selection = selected_model
            .and_then(|model| effective.resolve_model(Some(model)).ok())
            .or_else(|| effective.resolve_model(None).ok());

        if let Some(selection) = selection {
            let provider = effective.providers.get(&selection.provider_id);
            let model_config =
                provider.and_then(|provider| provider.models.get(&selection.model_id));
            let web_search = self.resolve_turn_web_search(
                &config,
                &user_config_dir,
                provider.and_then(|provider| provider.web_search.as_ref()),
                model_config
                    .as_ref()
                    .and_then(|model| model.web_search.as_ref()),
            );
            let web_fetch = self.resolve_turn_web_fetch(
                &config,
                provider.and_then(|provider| provider.web_fetch.as_ref()),
                model_config
                    .as_ref()
                    .and_then(|model| model.web_fetch.as_ref()),
            );
            let mut model_config = model_config.cloned();
            if let Some(model) = model_config.as_mut() {
                model.migrate_reasoning_implementation_into_variants();
            }
            let model_reference = format!("{}/{}", selection.provider_id, selection.model_id);
            let model = self.catalog_model_or_fallback(&model_reference);
            let requested_effort = reasoning_effort_selection
                .as_deref()
                .or(config.provider.model_reasoning_effort_selection.as_deref())
                .or(effective.reasoning_effort.as_deref());
            let reasoning_effort_selection =
                model.normalize_reasoning_effort_selection(requested_effort);
            let effort_for_variant = reasoning_effort_selection.clone().or_else(|| {
                model_config
                    .as_ref()
                    .and_then(|model| model.default_reasoning_selection.clone())
            });
            let variant_id = model_config.as_ref().and_then(|model| {
                model.resolve_turn_variant_id(
                    selection.variant_id.as_deref(),
                    effort_for_variant.as_deref(),
                )
            });
            let (request_defaults, request_headers) = provider_request_config(
                &effective,
                &selection.provider_id,
                &selection.model_id,
                variant_id.as_deref(),
            );
            let provider_request_models = effective
                .providers
                .get(&selection.provider_id)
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
            let provider_request_models = ProviderRequestModelMap::new(provider_request_models)
                .with_request_config(request_defaults, request_headers);
            let mut turn_config = TurnConfig::with_provider_route_and_web_tools(
                model,
                model_config
                    .as_ref()
                    .and_then(|model| model.request_model.clone())
                    .unwrap_or_else(|| selection.model_id.clone()),
                provider_request_models,
                if model_config
                    .as_ref()
                    .is_some_and(|model| model.base_url.is_some())
                {
                    ProviderRoute::connection_model(
                        selection.provider_id.clone(),
                        selection.wire_api,
                        selection.model_id,
                    )
                } else {
                    ProviderRoute::connection(selection.provider_id.clone(), selection.wire_api)
                },
                web_search,
                web_fetch,
                reasoning_effort_selection,
            );
            turn_config.model_binding_id = Some(model_reference);
            turn_config.variant = variant_id;
            return turn_config;
        }

        let model = self.resolve_turn_model(requested_model);
        let web_search = self.resolve_turn_web_search(&config, &user_config_dir, None, None);
        let web_fetch = self.resolve_turn_web_fetch(&config, None, None);
        let reasoning_effort_selection =
            model.normalize_reasoning_effort_selection(reasoning_effort_selection.as_deref());
        let mut turn_config = TurnConfig::new(model, reasoning_effort_selection);
        turn_config.web_search = web_search;
        turn_config.web_fetch = web_fetch;
        turn_config
    }

    fn resolve_turn_web_search(
        &self,
        config: &AppConfig,
        user_config_dir: &Path,
        provider_override: Option<&WebSearchConfig>,
        model_override: Option<&WebSearchConfig>,
    ) -> ResolvedWebSearchConfig {
        let auth = match read_user_auth_config(&user_config_dir.join(AUTH_CONFIG_FILE_NAME)) {
            Ok(auth) => auth,
            Err(error) => {
                tracing::warn!(%error, "failed to load web_search credentials");
                return ResolvedWebSearchConfig::Disabled;
            }
        };
        match resolve_web_search_config(
            &config.tools.web_search,
            provider_override,
            model_override,
            &auth,
        ) {
            Ok(web_search) => web_search,
            Err(error) => {
                tracing::warn!(%error, "failed to resolve web_search config");
                ResolvedWebSearchConfig::Disabled
            }
        }
    }

    fn resolve_turn_web_fetch(
        &self,
        config: &AppConfig,
        provider_override: Option<&WebFetchConfig>,
        model_override: Option<&WebFetchConfig>,
    ) -> ResolvedWebFetchConfig {
        resolve_web_fetch_config(&config.tools.web_fetch, provider_override, model_override)
    }

    pub(crate) fn discover_skills(
        &self,
        workspace_root: Option<&Path>,
        force_reload: bool,
    ) -> Result<Vec<SkillRecord>, SkillError> {
        let watch_for_changes = self
            .config_store
            .lock()
            .expect("app config store mutex")
            .effective_config()
            .skills
            .watch_for_changes;
        let mut skill_catalog = self
            .skill_catalog
            .lock()
            .expect("skill catalog mutex should not be poisoned");
        skill_catalog
            .discover(workspace_root, force_reload || watch_for_changes)
            .map(|skills| {
                skills
                    .into_iter()
                    .map(core_skill_record_to_protocol)
                    .collect()
            })
    }

    /// Refresh discovery and prompt inputs together at the next turn boundary.
    /// This does not mutate the actor from a host callback or rewrite history.
    pub(crate) fn refresh_skill_context(
        &self,
        state: &mut SessionState,
    ) -> Result<Vec<devo_core::PythonSkill>, SkillError> {
        let mut catalog = self
            .skill_catalog
            .lock()
            .expect("skill catalog mutex should not be poisoned");
        catalog.discover(Some(&state.cwd), true)?;
        let skills = catalog.python_skills(Some(&state.cwd))?;
        state
            .config
            .set_available_skills(catalog.available_skills(Some(&state.cwd), None)?);
        state.config.selected_python_skills.clone_from(&skills);
        Ok(skills)
    }

    pub(crate) fn set_skill_enabled(
        &self,
        path: PathBuf,
        enabled: bool,
        workspace_root: Option<&Path>,
    ) -> anyhow::Result<Vec<SkillRecord>> {
        let (skills_config, project_root_markers) = {
            let mut config_store = self
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            config_store.set_skill_enabled(path, enabled)?;
            let effective = config_store.effective_config();
            (
                effective.skills.clone(),
                effective.project_root_markers.clone(),
            )
        };

        {
            let mut skill_catalog = self
                .skill_catalog
                .lock()
                .expect("skill catalog mutex should not be poisoned");
            skill_catalog.set_config(skills_config, project_root_markers);
        }

        self.discover_skills(workspace_root, true)
            .map_err(|error| anyhow::anyhow!(error))
    }

    pub(crate) fn resolve_input_items(
        &self,
        input: &[UserInput],
        workspace_root: Option<&Path>,
    ) -> Result<Option<ResolvedInput>, SkillError> {
        let mut skill_catalog = self
            .skill_catalog
            .lock()
            .expect("skill catalog mutex should not be poisoned");
        let discovered_skills =
            skill_catalog.discover(workspace_root, /*force_reload*/ true)?;

        let mut parts = Vec::new();
        let mut images = Vec::new();
        let mut image_paths = Vec::new();
        let structured_skill_names = input
            .iter()
            .filter_map(|item| match item {
                UserInput::Skill { name } => Some(name.clone()),
                UserInput::Text { .. }
                | UserInput::LocalImage { .. }
                | UserInput::Mention { .. }
                | UserInput::Image { .. }
                | UserInput::Audio { .. } => None,
            })
            .collect::<HashSet<_>>();
        let mut injected_plain_skill_paths = HashSet::new();
        for text in input.iter().filter_map(|item| match item {
            UserInput::Text { text } => Some(text),
            UserInput::Skill { .. }
            | UserInput::LocalImage { .. }
            | UserInput::Mention { .. }
            | UserInput::Image { .. }
            | UserInput::Audio { .. } => None,
        }) {
            for name in plain_skill_mentions(text) {
                if structured_skill_names.contains(&name) {
                    continue;
                }
                let matches = discovered_skills
                    .iter()
                    .filter(|skill| skill.name == name)
                    .collect::<Vec<_>>();
                match matches.as_slice() {
                    [skill] if skill.enabled => {
                        if injected_plain_skill_paths.insert(skill.path.clone()) {
                            let rendered = skill_catalog
                                .load(
                                    &SkillSelector {
                                        name: skill.name.clone(),
                                        path: Some(skill.path.clone()),
                                    },
                                    workspace_root,
                                )
                                .map(|skill| render_resolved_skill(&skill))?;
                            parts.push(rendered);
                        }
                    }
                    [skill] => {
                        return Err(SkillError::SkillDisabled {
                            name: skill.name.clone(),
                            path: skill.path.clone(),
                        });
                    }
                    [] => {}
                    _ => {
                        return Err(SkillError::AmbiguousSkillName {
                            name,
                            paths: matches.iter().map(|skill| skill.path.clone()).collect(),
                        });
                    }
                }
            }
        }

        let item_parts = input
            .iter()
            .map(|item| match item {
                UserInput::Text { text } => Ok(text.trim().to_string()),
                UserInput::Skill { name } => skill_catalog
                    .load(
                        &SkillSelector {
                            name: name.clone(),
                            path: None,
                        },
                        workspace_root,
                    )
                    .map(|skill| render_resolved_skill(&skill)),
                UserInput::LocalImage { path, .. } => {
                    let label = path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("image");
                    match read_local_image_part(path) {
                        Ok(part) => {
                            images.push(part);
                            image_paths.push(path.clone());
                            Ok(format!("[image:{label}]"))
                        }
                        Err(error) => Ok(format!("[image:{label} (unreadable: {error})]")),
                    }
                }
                UserInput::Mention { uri } => Ok(format!("[mention:{uri}]")),
                UserInput::Image { uri, .. } => Ok(format!("[image:{uri}]")),
                UserInput::Audio { uri, .. } => Ok(format!("[audio:{uri}]")),
            })
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>();
        parts.extend(item_parts);
        Ok(
            (!parts.is_empty() || !images.is_empty()).then(|| ResolvedInput {
                prompt_text: parts.join("\n"),
                prompt_messages: parts,
                images,
                image_paths,
            }),
        )
    }
}

const MAX_LOCAL_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// Reads a local image file into a prompt image part (10MB cap).
pub(crate) fn read_local_image_part(path: &Path) -> Result<devo_protocol::PromptImagePart, String> {
    use base64::Engine;

    let metadata = std::fs::metadata(path).map_err(|error| error.to_string())?;
    if metadata.len() > MAX_LOCAL_IMAGE_BYTES {
        return Err(format!(
            "image exceeds max size ({MAX_LOCAL_IMAGE_BYTES} bytes)"
        ));
    }
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    Ok(devo_protocol::PromptImagePart {
        mime_type: mime_type_from_path(path).to_string(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

pub(crate) fn mime_type_from_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("png") | None => "image/png",
        _ => "image/png",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedInput {
    pub(crate) prompt_text: String,
    pub(crate) prompt_messages: Vec<String>,
    pub(crate) images: Vec<devo_protocol::PromptImagePart>,
    /// Paths for LocalImage inputs that resolved successfully (same order as
    /// [`Self::images`]).
    pub(crate) image_paths: Vec<std::path::PathBuf>,
}

pub(crate) fn core_skill_record_to_protocol(record: devo_core::CoreSkillRecord) -> SkillRecord {
    SkillRecord {
        id: record.id.0.to_string(),
        name: record.name,
        description: record.description,
        short_description: record.short_description,
        interface: record.interface.map(|interface| ProtocolSkillInterface {
            display_name: interface.display_name,
            short_description: interface.short_description,
            icon_small: interface.icon_small,
            icon_large: interface.icon_large,
            brand_color: interface.brand_color,
            default_prompt: interface.default_prompt,
        }),
        dependencies: record
            .dependencies
            .map(|dependencies| ProtocolSkillDependencies {
                tools: dependencies
                    .tools
                    .into_iter()
                    .map(|tool| ProtocolSkillToolDependency {
                        r#type: tool.r#type,
                        value: tool.value,
                        description: tool.description,
                        transport: tool.transport,
                        command: tool.command,
                        url: tool.url,
                    })
                    .collect(),
            }),
        path: normalize_native_path(record.path),
        enabled: record.enabled,
        source: core_skill_source_to_protocol(record.source),
        scope: core_skill_scope_to_protocol(record.scope),
        plugin_id: record.plugin_id,
    }
}

fn core_skill_source_to_protocol(source: devo_core::CoreSkillSource) -> crate::SkillSource {
    match source {
        devo_core::CoreSkillSource::User => crate::SkillSource::User,
        devo_core::CoreSkillSource::Workspace { cwd } => crate::SkillSource::Workspace { cwd },
        devo_core::CoreSkillSource::Plugin { plugin_id } => {
            crate::SkillSource::Plugin { plugin_id }
        }
        devo_core::CoreSkillSource::System => crate::SkillSource::System,
        devo_core::CoreSkillSource::Admin => crate::SkillSource::Admin,
    }
}

fn core_skill_scope_to_protocol(scope: devo_core::CoreSkillScope) -> ProtocolSkillScope {
    match scope {
        devo_core::CoreSkillScope::Repo => ProtocolSkillScope::Repo,
        devo_core::CoreSkillScope::User => ProtocolSkillScope::User,
        devo_core::CoreSkillScope::System => ProtocolSkillScope::System,
        devo_core::CoreSkillScope::Admin => ProtocolSkillScope::Admin,
        devo_core::CoreSkillScope::Plugin => ProtocolSkillScope::Plugin,
    }
}

fn render_resolved_skill(skill: &ResolvedSkill) -> String {
    let base_dir = normalize_native_path(
        skill
            .record
            .path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .to_path_buf(),
    );
    format!(
        "<skill id=\"{}\" name=\"{}\">\n{}\n\nBase directory: {}\n</skill>",
        skill.record.id.0,
        skill.record.name,
        skill.content.trim_end(),
        base_dir.display()
    )
}

fn plain_skill_mentions(text: &str) -> HashSet<String> {
    let bytes = text.as_bytes();
    let mut mentions = HashSet::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b'$' {
            index += 1;
            continue;
        }
        let start = index + 1;
        let Some(first) = bytes.get(start) else {
            index += 1;
            continue;
        };
        if !is_skill_mention_name_byte(*first) {
            index += 1;
            continue;
        }
        let mut end = start + 1;
        while let Some(next) = bytes.get(end)
            && is_skill_mention_name_byte(*next)
        {
            end += 1;
        }
        let name = &text[start..end];
        if !is_common_env_var(name) {
            mentions.insert(name.to_string());
        }
        index = end;
    }
    mentions
}

fn is_skill_mention_name_byte(byte: u8) -> bool {
    matches!(byte, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'-' | b':')
}

fn is_common_env_var(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    matches!(upper.as_str(), "PATH" | "HOME" | "USER" | "SHELL" | "PWD")
}
