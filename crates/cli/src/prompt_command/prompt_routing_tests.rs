use std::collections::BTreeMap;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::Mutex;

use async_trait::async_trait;
use futures::Stream;
use futures::stream;
use pretty_assertions::assert_eq;

use super::RoutedPromptProvider;
use super::prompt_turn_config;
use devo_core::AppConfig;
use devo_core::Model;
use devo_core::PresetModelCatalog;
use devo_core::ProviderConfigEntry;
use devo_core::ProviderConfigFile;
use devo_core::ProviderModelConfig;
use devo_core::ProviderModelVariantConfig;
use devo_core::ResolvedWebFetchConfig;
use devo_core::ResolvedWebSearchConfig;
use devo_protocol::ModelRequest;
use devo_protocol::ModelResponse;
use devo_protocol::ProviderWireApi;
use devo_protocol::ResponseContent;
use devo_protocol::ResponseMetadata;
use devo_protocol::StopReason;
use devo_protocol::StreamEvent;
use devo_protocol::Usage;
use devo_provider::ModelProviderSDK;
use devo_provider::ProviderRoute;
use devo_provider::ProviderRouter;
use devo_provider::error::ProviderError;

fn model_request(model: &str) -> ModelRequest {
    ModelRequest {
        model_slug: devo_protocol::ModelProfileKey::Generic,
        model: model.to_string(),
        system: None,
        messages: Vec::new(),
        max_tokens: 1,
        tools: None,
        hosted_tools: Vec::new(),
        sampling: Default::default(),
        request_thinking: None,
        reasoning_effort: None,
        extra_body: None,
    }
}

#[derive(Default)]
struct CapturingRouter {
    calls: Mutex<Vec<(ProviderRoute, String)>>,
}

impl CapturingRouter {
    fn calls(&self) -> Vec<(ProviderRoute, String)> {
        self.calls
            .lock()
            .expect("capturing router calls mutex should not be poisoned")
            .clone()
    }
}

#[async_trait]
impl ProviderRouter for CapturingRouter {
    async fn stream(
        &self,
        route: ProviderRoute,
        request: ModelRequest,
    ) -> Result<Pin<Box<dyn Stream<Item = anyhow::Result<StreamEvent>> + Send>>, ProviderError>
    {
        self.calls
            .lock()
            .expect("capturing router calls mutex should not be poisoned")
            .push((route, request.model));
        Ok(Box::pin(stream::empty()))
    }

    async fn complete(
        &self,
        route: ProviderRoute,
        request: ModelRequest,
    ) -> Result<ModelResponse, ProviderError> {
        self.calls
            .lock()
            .expect("capturing router calls mutex should not be poisoned")
            .push((route, request.model));
        Ok(ModelResponse {
            id: "response".to_string(),
            content: vec![ResponseContent::Text("ok".to_string())],
            stop_reason: Some(StopReason::EndTurn),
            usage: Usage::default(),
            metadata: ResponseMetadata::default(),
        })
    }

    fn name(&self) -> &str {
        "capturing-router"
    }
}

#[test]
fn prompt_turn_config_routes_requested_connection_model_to_provider_route() {
    let app_config = AppConfig {
        provider_catalog: ProviderConfigFile {
            providers: BTreeMap::from([
                (
                    "default-provider".to_string(),
                    ProviderConfigEntry {
                        wire_api: Some(ProviderWireApi::OpenAIChatCompletions),
                        models: BTreeMap::from([(
                            "main".to_string(),
                            ProviderModelConfig::default(),
                        )]),
                        ..ProviderConfigEntry::default()
                    },
                ),
                (
                    "anthropic-provider".to_string(),
                    ProviderConfigEntry {
                        wire_api: Some(ProviderWireApi::AnthropicMessages),
                        models: BTreeMap::from([(
                            "alt".to_string(),
                            ProviderModelConfig {
                                variants: BTreeMap::from([(
                                    "fast".to_string(),
                                    ProviderModelVariantConfig::default(),
                                )]),
                                ..ProviderModelConfig::default()
                            },
                        )]),
                        ..ProviderConfigEntry::default()
                    },
                ),
            ]),
            ..ProviderConfigFile::default()
        },
        ..AppConfig::default()
    };
    let model_catalog = PresetModelCatalog::new(vec![Model {
        slug: "anthropic-provider/alt".to_string(),
        provider: ProviderWireApi::AnthropicMessages,
        ..Model::default()
    }]);

    let turn_config = prompt_turn_config(
        &app_config,
        &model_catalog,
        Some("anthropic-provider/alt/fast"),
        "default-provider/main",
        None,
    )
    .expect("configured model route");

    assert_eq!(turn_config.model.slug, "anthropic-provider/alt");
    assert_eq!(turn_config.request_model, "alt");
    assert_eq!(
        turn_config.model_binding_id,
        Some("anthropic-provider/alt".to_string())
    );
    assert_eq!(
        turn_config.provider_route,
        ProviderRoute::connection("anthropic-provider", ProviderWireApi::AnthropicMessages)
    );
    assert_eq!(turn_config.variant, Some("fast".to_string()));
}

#[tokio::test]
async fn routed_prompt_provider_forwards_configured_route() {
    let route = ProviderRoute::connection("anthropic-provider", ProviderWireApi::AnthropicMessages);
    let router = Arc::new(CapturingRouter::default());
    let provider = RoutedPromptProvider::new(router.clone(), route.clone());

    provider
        .completion(model_request("vendor/alt"))
        .await
        .expect("complete request");

    assert_eq!(router.calls(), vec![(route, "vendor/alt".to_string())]);
}

#[test]
fn prompt_routes_catalog_aliases_to_their_configured_wire_models() {
    let provider_catalog: ProviderConfigFile = serde_json::from_value(serde_json::json!({
        "provider": {"custom": {
            "wire_api": "openai_chat_completions",
            "models": {
                "main": {"request_model": "vendor/main"},
                "second": {"request_model": "vendor/other"},
                "plain": {}
            }
        }}
    }))
    .unwrap();
    let catalog = PresetModelCatalog::load_from_provider_config(&provider_catalog).unwrap();
    let app_config = AppConfig {
        provider_catalog,
        ..AppConfig::default()
    };
    let turn = prompt_turn_config(
        &app_config,
        &catalog,
        Some("custom/main"),
        "custom/plain",
        /*home_dir*/ None,
    )
    .unwrap();
    assert_eq!(
        (
            turn.model.slug.as_str(),
            turn.request_model.as_str(),
            turn.provider_request_model("custom/main"),
            turn.provider_request_model("custom/second"),
            turn.provider_request_model("custom/plain"),
        ),
        (
            "custom/main",
            "vendor/main",
            "vendor/main".to_string(),
            "vendor/other".to_string(),
            "plain".to_string(),
        )
    );
}

#[test]
fn prompt_resolves_web_tools_per_model_without_substituting_other_routes() {
    let provider_catalog: ProviderConfigFile = serde_json::from_value(serde_json::json!({
        "provider": {
            "messages": {
                "wire_api": "anthropic_messages",
                "web_search": {"mode":"provider"},
                "web_fetch": {"mode":"provider"},
                "models": {
                    "hosted": {},
                    "fetch": {"web_search":{"mode":"disabled"}},
                    "offline": {"web_search":{"mode":"disabled"},"web_fetch":{"mode":"disabled"}},
                    "mcp": {"web_fetch":{"mode":"mcp","mcp_provider":"tavily"}}
                }
            },
            "chat": {
                "wire_api":"openai_chat_completions",
                "models": {"inherited": {}, "unsupported": {"web_fetch":{"mode":"provider"}}}
            }
        }
    }))
    .unwrap();
    let catalog = PresetModelCatalog::load_from_provider_config(&provider_catalog).unwrap();
    let app = AppConfig {
        provider_catalog,
        ..AppConfig::default()
    };
    let routes = |model| {
        let turn = prompt_turn_config(
            &app,
            &catalog,
            Some(model),
            "messages/hosted",
            /*home_dir*/ None,
        )
        .expect("resolve prompt web routes");
        (turn.web_search, turn.web_fetch)
    };
    use ResolvedWebFetchConfig as Fetch;
    use ResolvedWebSearchConfig as Search;
    assert_eq!(
        routes("messages/hosted"),
        (Search::Provider, Fetch::Provider)
    );
    assert_eq!(
        routes("messages/fetch"),
        (Search::Disabled, Fetch::Provider)
    );
    assert_eq!(
        routes("messages/offline"),
        (Search::Disabled, Fetch::Disabled)
    );
    assert_eq!(routes("messages/mcp"), (Search::Provider, Fetch::Disabled));
    assert_eq!(routes("chat/inherited"), (Search::Disabled, Fetch::Local));
    assert_eq!(
        routes("chat/unsupported"),
        (Search::Disabled, Fetch::Disabled)
    );
}

#[test]
fn prompt_global_web_config_applies_without_a_catalog_selection() {
    let mut app = AppConfig::default();
    app.tools.web_search.mode = devo_core::WebSearchMode::Disabled;
    app.tools.web_fetch.mode = devo_core::WebFetchMode::Disabled;
    let turn = prompt_turn_config(
        &app,
        &PresetModelCatalog::new(Vec::new()),
        /*requested_model*/ None,
        "fallback",
        /*home_dir*/ None,
    )
    .unwrap();
    assert_eq!(
        (turn.web_search, turn.web_fetch),
        (
            ResolvedWebSearchConfig::Disabled,
            ResolvedWebFetchConfig::Disabled
        )
    );
}

#[test]
fn prompt_local_search_needs_the_selected_profile_and_a_kernel() {
    let home = tempfile::tempdir().unwrap();
    let catalog = PresetModelCatalog::new(Vec::new());
    let mut app = AppConfig::default();
    app.tools.web_search = serde_json::from_value(serde_json::json!({
        "mode":"local",
        "local_provider":"reference",
        "local_providers":{"reference":{"kind":"exa","credential":"reference"}}
    }))
    .unwrap();
    let resolve = |app: &AppConfig| {
        let turn = prompt_turn_config(
            app,
            &catalog,
            /*requested_model*/ None,
            "fallback",
            Some(home.path()),
        )
        .unwrap();
        (turn.web_search, turn.web_fetch)
    };
    assert_eq!(
        resolve(&app),
        (
            ResolvedWebSearchConfig::Disabled,
            ResolvedWebFetchConfig::Local
        )
    );
    devo_core::upsert_user_auth_api_key(home.path(), "reference", "fixture-value").unwrap();
    assert_eq!(
        resolve(&app),
        (
            ResolvedWebSearchConfig::Local(devo_core::ResolvedLocalWebSearchConfig {
                provider_id: "reference".to_string(),
                kind: devo_core::LocalWebSearchProviderKind::Exa,
                api_key: "fixture-value".to_string(),
                base_url: None,
                max_results: None,
            }),
            ResolvedWebFetchConfig::Local,
        )
    );
    app.tools.execution_surface = devo_core::ToolExecutionSurface::Discrete;
    assert_eq!(
        resolve(&app),
        (
            ResolvedWebSearchConfig::Disabled,
            ResolvedWebFetchConfig::Disabled
        )
    );
}

#[test]
fn invalid_explicit_prompt_model_does_not_fall_back_to_another_model() {
    let app_config = AppConfig::default();
    let catalog = PresetModelCatalog::new(Vec::new());
    for requested in ["gpt-5.6-luna", "missing-provider/missing-model"] {
        let error = prompt_turn_config(
            &app_config,
            &catalog,
            Some(requested),
            "openai/gpt-5.5",
            None,
        )
        .expect_err("invalid explicit selection must fail");
        assert!(
            error
                .to_string()
                .starts_with(&format!("cannot select requested model `{requested}`:")),
            "{error}"
        );
    }
}
