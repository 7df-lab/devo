//! Transient account directories are separate from public provider templates.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use devo_config::{
    AUTH_CONFIG_FILE_NAME, AuthCredentialKind, ProviderConfigEntry, ProviderConfigFile,
    ProviderModelConfig, read_user_auth_config, resolve_provider_credential_id,
};
use devo_protocol::{ProviderModelInfo, ProviderModelOrigin, ReasoningCapability};
use sha2::{Digest, Sha256};

const CODEX: &str = "openai-codex";
type Models = BTreeMap<String, ProviderModelInfo>;

/// Identifies the signed-in connection without retaining the access token.
#[derive(PartialEq, Eq)]
pub struct CodexCatalogScope {
    home: PathBuf,
    endpoint: String,
    credential: String,
    identity: [u8; 32],
}

struct Snapshot {
    scope: CodexCatalogScope,
    fetched: Instant,
    models: Arc<Models>,
}

static ACCOUNTS: LazyLock<Mutex<BTreeMap<PathBuf, Snapshot>>> = LazyLock::new(Mutex::default);

impl CodexCatalogScope {
    /// Resolve the same OAuth binding that the connection uses for requests.
    pub fn resolve(home: &Path, provider: &ProviderConfigEntry) -> Option<Self> {
        let endpoint = provider.base_url.as_deref()?.trim().trim_end_matches('/');
        if endpoint.is_empty() || provider.enabled == Some(false) {
            return None;
        }
        let auth = read_user_auth_config(&home.join(AUTH_CONFIG_FILE_NAME)).ok()?;
        let credential = resolve_provider_credential_id(CODEX, provider, &auth)?;
        let entry = auth.credentials.get(&credential)?;
        if entry.kind != AuthCredentialKind::Oauth {
            return None;
        }
        // Token rotation for the same account should not discard its last good
        // directory. Without an account ID, bind strictly to this login.
        let account = entry.account_id.as_deref().filter(|id| !id.is_empty());
        let key = account
            .or(entry.access.as_deref())
            .filter(|s| !s.is_empty())?;
        Some(Self {
            home: home.to_path_buf(),
            endpoint: endpoint.to_owned(),
            credential,
            identity: Sha256::digest(key.as_bytes()).into(),
        })
    }

    /// Read a previously validated directory only for this exact connection.
    pub fn models(&self, max_age: Duration) -> Option<Arc<Models>> {
        let snapshots = ACCOUNTS.lock().expect("account directory mutex");
        let snapshot = snapshots.get(&self.home)?;
        (&snapshot.scope == self && snapshot.fetched.elapsed() < max_age)
            .then(|| Arc::clone(&snapshot.models))
    }

    /// Replace a whole directory. Never cache a transport or change a default.
    pub fn publish(self, models: Models) {
        ACCOUNTS.lock().expect("account directory mutex").insert(
            self.home.clone(),
            Snapshot {
                scope: self,
                fetched: Instant::now(),
                models: Arc::new(models),
            },
        );
    }
}

pub(super) fn apply_codex_models(
    home: &Path,
    configured: &ProviderConfigFile,
    effective: &mut ProviderConfigFile,
) {
    let Some(connection) = configured.providers.get(CODEX) else {
        return;
    };
    if !ACCOUNTS
        .lock()
        .expect("account directory mutex")
        .contains_key(home)
    {
        return;
    }
    let Some(models) =
        CodexCatalogScope::resolve(home, connection).and_then(|scope| scope.models(Duration::MAX))
    else {
        return;
    };
    let Some(provider) = effective.providers.get_mut(CODEX) else {
        return;
    };
    // Older clients persisted whole remote lists. Keep the files intact but
    // retire obsolete directory entries. Explicit routes and overrides survive.
    provider.models.retain(|id, model| {
        models.contains_key(id)
            || model.origin != Some(ProviderModelOrigin::Remote)
            || model.request_model.is_some()
            || model.base_url.is_some()
            || connection.model_overrides.contains_key(id)
    });
    for (id, info) in models.iter() {
        // Only capability and display fields may come from account discovery.
        // Public API limits, URL overrides and headers have no authority here.
        let mut model = ProviderModelConfig {
            name: info.name.clone(),
            origin: Some(ProviderModelOrigin::Remote),
            context_window: info.context_window,
            effective_context_window_percent: info.effective_context_window_percent,
            max_tokens: info.max_tokens,
            reasoning_capability: info.reasoning_capability.clone(),
            default_reasoning_effort: info.default_reasoning_effort,
            input_modalities: info.input_modalities.clone(),
            enabled: info.enabled,
            ..Default::default()
        };
        if let Some(saved) = connection.models.get(id) {
            if saved.origin == Some(ProviderModelOrigin::Remote) {
                model.base_url = saved.base_url.clone();
                model.wire_api = saved.wire_api;
                model.request_model = saved.request_model.clone();
                if saved.enabled == Some(false) {
                    model.enabled = Some(false);
                }
            } else {
                model.origin = saved.origin;
                model.apply_overlay(saved.clone());
                // Older clients saved account levels as user rows. A direct
                // selection cannot use an effort the account no longer offers.
                // Keep authored aliases, opt-outs and narrower supported sets.
                if saved.request_model.as_ref() == Some(id)
                    && saved.thinking_level_map.is_none()
                    && saved.variants.is_empty()
                    && let (
                        Some(ReasoningCapability::Levels(previous)),
                        Some(ReasoningCapability::Levels(current)),
                    ) = (&saved.reasoning_capability, &info.reasoning_capability)
                    && previous.iter().any(|level| !current.contains(level))
                {
                    model.reasoning_capability = info.reasoning_capability.clone();
                    model.default_reasoning_effort = info.default_reasoning_effort;
                }
            }
        }
        if let Some(settings) = connection.model_overrides.get(id) {
            model.apply_overlay(settings.clone());
        }
        if info.enabled == Some(false) {
            model.enabled = Some(false);
        }
        provider.models.insert(id.clone(), model);
    }
}
