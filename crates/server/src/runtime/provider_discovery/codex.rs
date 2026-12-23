//! Signed-in Codex models are account-specific and absent from models.dev.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use anyhow::Context;
use devo_core::{CodexCatalogScope, ProviderConfigEntry};
use devo_protocol::native::rpc_catalog::{CatalogRefreshPolicy, CatalogRefreshStatus};
use devo_protocol::{ProviderInfo, ProviderModelInfo};

use super::ServerRuntime;

pub(super) const PICKER_TTL: Duration = Duration::from_secs(60);
static REFRESH_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) struct Directory {
    pub(super) models: BTreeMap<String, ProviderModelInfo>,
    pub(super) status: CatalogRefreshStatus,
}

impl ServerRuntime {
    pub(in crate::runtime) async fn refresh_codex_catalog(
        &self,
        policy: CatalogRefreshPolicy,
    ) -> anyhow::Result<Option<CatalogRefreshStatus>> {
        let (home, mut provider) = {
            let store = self.deps.config_store.lock().expect("config store mutex");
            let config = store.effective_config();
            if config.catalog.offline
                || config
                    .provider_catalog
                    .providers
                    .get("openai-codex")
                    .is_none_or(|entry| entry.enabled == Some(false))
            {
                return Ok(None);
            }
            // Only a user Connection can determine the credential destination.
            // Never send OAuth headers to an endpoint supplied by a public feed.
            let Some(provider) = store
                .provider_connections()?
                .into_iter()
                .find(|entry| entry.id == "openai-codex" && entry.enabled)
            else {
                return Ok(None);
            };
            (store.user_config_dir().to_path_buf(), provider)
        };
        let max_age = match policy {
            CatalogRefreshPolicy::IfStale => PICKER_TTL,
            CatalogRefreshPolicy::Force => Duration::ZERO,
        };
        let directory = fetch(&mut provider, &home, max_age).await?;
        Ok(directory.map(|directory| directory.status))
    }
}

pub(super) async fn fetch(
    provider: &mut ProviderInfo,
    home: &Path,
    max_age: Duration,
) -> anyhow::Result<Option<Directory>> {
    let binding = ProviderConfigEntry {
        base_url: provider.base_url.clone(),
        credential: provider.credential.clone(),
        enabled: Some(provider.enabled),
        ..Default::default()
    };
    let _guard = REFRESH_GATE.lock().await;
    let Some(scope) = CodexCatalogScope::resolve(home, &binding) else {
        return Ok(None);
    };
    if let Some(models) = scope.models(max_age) {
        return Ok(Some(Directory {
            models: (*models).clone(),
            status: CatalogRefreshStatus::Cached,
        }));
    }
    let token = super::provider_api_key(provider, home)
        .await?
        .context("Codex sign-in required")?;
    let models = super::fetch_discovered_models(provider, Some(&token)).await?;
    anyhow::ensure!(
        !models.is_empty(),
        "Codex returned an empty model directory"
    );
    anyhow::ensure!(
        CodexCatalogScope::resolve(home, &binding).as_ref() == Some(&scope),
        "Codex sign-in changed during discovery"
    );
    scope.publish(models.clone());
    Ok(Some(Directory {
        models,
        status: CatalogRefreshStatus::Updated,
    }))
}
