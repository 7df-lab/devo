use std::path::Path;

use devo_core::AppConfig;
use devo_core::ProviderConfigEntry;
use devo_core::ProviderModelConfig;
use devo_core::ResolvedWebFetchConfig;
use devo_core::ResolvedWebSearchConfig;
use devo_core::ToolExecutionSurface;
use devo_core::TurnConfig;
use devo_core::WebSearchMode;
use devo_protocol::ProviderWireApi;
use devo_provider::ProviderRoute;

/// Keep prompt guidance and the Python host on the same selected web routes.
pub(super) fn configure(
    turn: &mut TurnConfig,
    app: &AppConfig,
    provider: Option<&ProviderConfigEntry>,
    model: Option<&ProviderModelConfig>,
    home_dir: Option<&Path>,
) {
    let wire = match &turn.provider_route {
        ProviderRoute::Connection { wire_api, .. } => *wire_api,
        ProviderRoute::Default => turn.model.provider,
    };
    let hosted = matches!(
        wire,
        ProviderWireApi::AnthropicMessages | ProviderWireApi::OpenAIResponses
    );
    let local = app.tools.execution_surface == ToolExecutionSurface::Rlm;
    let provider_search = provider.and_then(|entry| entry.web_search.as_ref());
    let model_search = model.and_then(|entry| entry.web_search.as_ref());
    let search = model_search
        .or(provider_search)
        .unwrap_or(&app.tools.web_search);
    let auth = home_dir
        .filter(|_| local && search.mode == WebSearchMode::Local)
        .map(|home| devo_core::read_user_auth_config(&home.join(devo_core::AUTH_CONFIG_FILE_NAME)))
        .transpose();
    let resolved = auth.and_then(|auth| {
        devo_core::resolve_web_search_config(
            &app.tools.web_search,
            provider_search,
            model_search,
            &auth.unwrap_or_default(),
        )
    });
    turn.web_search = match resolved {
        Ok(ResolvedWebSearchConfig::Provider) if hosted => ResolvedWebSearchConfig::Provider,
        Ok(route @ ResolvedWebSearchConfig::Local(_)) if local => route,
        Ok(_) => ResolvedWebSearchConfig::Disabled,
        Err(error) => {
            tracing::warn!(%error, "prompt web search is unavailable");
            ResolvedWebSearchConfig::Disabled
        }
    };
    // The one-shot host has no MCP session. Never substitute a local fetch.
    turn.web_fetch = match devo_core::resolve_web_fetch_config(
        &app.tools.web_fetch,
        provider.and_then(|entry| entry.web_fetch.as_ref()),
        model.and_then(|entry| entry.web_fetch.as_ref()),
    ) {
        ResolvedWebFetchConfig::Provider if hosted => ResolvedWebFetchConfig::Provider,
        ResolvedWebFetchConfig::Local if local => ResolvedWebFetchConfig::Local,
        _ => ResolvedWebFetchConfig::Disabled,
    };
}
