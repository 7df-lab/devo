//! Provider fields that require rebuilding the live HTTP adapter.

use super::{ProviderConfigEntry, ProviderConfigFile};

/// Returns whether two provider catalogs require a new provider router.
///
/// Model metadata, default selections, and request/options overlays are
/// resolved per turn and therefore do not require rebuilding the HTTP
/// adapters. Only fields used to construct adapters or their route table are
/// compared here.
pub fn provider_runtime_config_changed(
    current: &ProviderConfigFile,
    inherited: &ProviderConfigFile,
) -> bool {
    if current.providers.len() != inherited.providers.len() {
        return true;
    }

    current.providers.iter().any(|(provider_id, provider)| {
        inherited
            .providers
            .get(provider_id)
            .is_none_or(|inherited_provider| {
                provider_runtime_fields_changed(provider, inherited_provider)
            })
    })
}

fn provider_runtime_fields_changed(
    current: &ProviderConfigEntry,
    inherited: &ProviderConfigEntry,
) -> bool {
    current.base_url != inherited.base_url
        || current.credential != inherited.credential
        || current.headers != inherited.headers
        || current.wire_api != inherited.wire_api
        || current.enabled != inherited.enabled
        || model_routes(current) != model_routes(inherited)
}

fn model_routes(provider: &ProviderConfigEntry) -> Vec<(&str, Option<&str>, Option<&str>)> {
    provider
        .models
        .iter()
        .map(|(id, model)| {
            (
                id.as_str(),
                model.base_url.as_deref(),
                model.wire_api.map(|api| api.as_str()),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use serde_json::{Value, json};

    use super::provider_runtime_config_changed;
    use crate::ProviderConfigFile;

    fn catalog(provider: Value) -> ProviderConfigFile {
        serde_json::from_value(json!({
            "model": "custom/model",
            "provider": {"custom": provider}
        }))
        .expect("catalog")
    }

    #[test]
    fn per_turn_overlays_and_default_selection_keep_the_live_router() {
        let base = catalog(json!({"models": {"model": {}}}));
        let mut overlay = catalog(json!({
            "options": {"stream": true},
            "request": {"temperature": 0.2},
            "models": {"model": {
                "name": "Old display name", "context_window": 32000,
                "request": {"max_tokens": 64}
            }}
        }));
        overlay.model = Some("custom/other-model".into());
        assert!(!provider_runtime_config_changed(&base, &overlay));
        assert!(!provider_runtime_config_changed(&overlay, &base));
    }

    #[test]
    fn connection_changes_invalidate_the_router_in_both_directions() {
        let base = catalog(json!({}));
        for value in [
            json!({"base_url": "https://example.com"}),
            json!({"credential": "custom_api_key"}),
            json!({"headers": {"X-Route": "a"}}),
            json!({"enabled": false}),
            json!({"wire_api": "anthropic_messages"}),
        ] {
            let changed = catalog(value.clone());
            assert!(provider_runtime_config_changed(&base, &changed), "{value}");
            assert!(provider_runtime_config_changed(&changed, &base), "{value}");
        }
    }

    #[test]
    fn route_identity_and_model_transport_invalidate_even_at_constant_size() {
        let base = catalog(json!({"models": {"model": {}}}));
        let mut renamed = base.clone();
        let provider = renamed.providers.remove("custom").unwrap();
        renamed.providers.insert("other".into(), provider);

        for changed in [
            renamed,
            ProviderConfigFile::default(),
            catalog(json!({})),
            catalog(json!({"models": {"replacement": {}}})),
            catalog(json!({"models": {"model": {"base_url": "https://model.example/v1"}}})),
            catalog(json!({"models": {"model": {"wire_api": "openai_responses"}}})),
        ] {
            assert_eq!(
                (
                    provider_runtime_config_changed(&base, &changed),
                    provider_runtime_config_changed(&changed, &base)
                ),
                (true, true),
                "{changed:?}"
            );
        }
    }
}
