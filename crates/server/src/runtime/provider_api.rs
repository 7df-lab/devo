use anyhow::Context;
use devo_core::AUTH_CONFIG_FILE_NAME;
use devo_core::Model;
use devo_core::ModelCatalog;
use devo_core::PROVIDER_CONFIG_FILE_NAME;
use devo_core::PresetModelCatalog;
use devo_core::ProviderHttpConfig;
use devo_core::read_user_auth_config;
use devo_core::test_model_connection;
use devo_protocol::ModelProfileKey;
use devo_provider::ProviderHttpOptions;

use crate::ProtocolErrorCode;
use crate::SuccessResponse;

use super::ServerRuntime;
use super::credential_binding::{
    CredentialBinding, oauth_transport_defaults, prepare_provider_credential_binding,
};

fn mask_secret(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return String::from("****");
    }
    if trimmed.len() <= 4 {
        return "*".repeat(trimmed.len().max(4));
    }
    format!("****{}", &trimmed[trimmed.len().saturating_sub(4)..])
}

impl ServerRuntime {
    /// Reloads Connection routes on the process context and every distinct
    /// live session context after a provider connection mutation.
    ///
    /// Sessions capture their provider router at creation, so without this
    /// sweep a connection added or removed through `provider/upsert` only
    /// reaches sessions created afterwards — live turns keep failing with
    /// "provider route not configured" until a server restart. Contexts are
    /// shared per workspace (and with spawned subagents), so each distinct
    /// context reloads exactly once; rebuilds may refresh OAuth credentials.
    async fn reload_live_provider_routers(&self) {
        let mut reloaded: Vec<std::sync::Arc<crate::session_context::SessionRuntimeContext>> =
            Vec::new();
        let process_context = std::sync::Arc::clone(&self.deps.process_context);
        if let Err(error) = process_context.reload_provider_router().await {
            tracing::warn!(
                error = %error,
                "failed to reload provider routes on process context"
            );
        }
        reloaded.push(process_context);
        for handle in self.list_session_handles().await {
            let Some(session_context) = handle.runtime_context().await else {
                continue;
            };
            if reloaded
                .iter()
                .any(|reloaded| std::sync::Arc::ptr_eq(reloaded, &session_context))
            {
                continue;
            }
            if let Err(error) = session_context.reload_provider_router().await {
                tracing::warn!(
                    error = %error,
                    "failed to reload provider routes on session context"
                );
            }
            reloaded.push(session_context);
        }
    }

    /// Native `provider/list` (ratified #11), backed by the live models.dev
    /// directory plus the effective config store and projected into the
    /// canonical camelCase result.
    pub(super) async fn handle_native_provider_list(
        &self,
        request_id: serde_json::Value,
    ) -> serde_json::Value {
        let (config, home, connected_provider_ids, connection_models, configured_providers) = {
            let store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            let config = store.effective_config().clone();
            let home = store.user_config_dir().to_path_buf();
            let connected_provider_ids = match store.provider_connection_ids() {
                Ok(provider_ids) => provider_ids,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InternalError,
                        format!("failed to read provider connections: {error}"),
                    );
                }
            };
            let connection_models = match store.provider_connection_models() {
                Ok(models) => models,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InternalError,
                        format!("failed to read provider Connection models: {error}"),
                    );
                }
            };
            let configured_providers = match store.provider_connections() {
                Ok(providers) => providers,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InternalError,
                        format!("failed to read provider Connections: {error}"),
                    );
                }
            };
            (
                config,
                home,
                connected_provider_ids,
                connection_models,
                configured_providers,
            )
        };
        let live_catalog = PresetModelCatalog::load_from_provider_config_with_home(
            &config.provider_catalog,
            &config.provider.model_overrides,
            Some(home.as_path()),
        )
        .ok();
        let catalog: &dyn ModelCatalog = live_catalog
            .as_ref()
            .map(|catalog| catalog as &dyn ModelCatalog)
            .unwrap_or(self.deps.model_catalog.as_ref());
        let mut providers = catalog.list_providers();
        let template_provider_ids = catalog.list_template_provider_ids();
        for configured in configured_providers {
            // Effective metadata includes live models, while transport remains
            // pinned by user connection configuration.
            let effective = live_catalog
                .as_ref()
                .and_then(|live| {
                    live.list_providers()
                        .into_iter()
                        .find(|entry| entry.id == configured.id)
                })
                .unwrap_or(configured);
            if let Some(directory_entry) =
                providers.iter_mut().find(|entry| entry.id == effective.id)
            {
                *directory_entry = effective;
            } else {
                providers.push(effective);
            }
        }
        let providers = providers
            .into_iter()
            .map(|provider| {
                let mut info = canonical_provider_info(provider, catalog);
                if let Some(config) = config.provider_catalog.providers.get(&info.id) {
                    info.options = config.options.clone();
                    info.request = config.request.clone();
                    if let Some(headers) = &config.headers {
                        info.headers = headers.clone();
                    }
                }
                info
            })
            .collect();
        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: devo_protocol::native::rpc_admin::ProviderListResult {
                providers,
                template_provider_ids,
                connected_provider_ids,
                connection_models,
            },
        })
        .expect("serialize canonical provider/list response")
    }

    /// Native `credential/list` — ids and masks only (L2-DES-AUTH-001).
    pub(super) async fn handle_native_credential_list(
        &self,
        request_id: serde_json::Value,
    ) -> serde_json::Value {
        let auth_file = self
            .deps
            .config_store
            .lock()
            .expect("app config store mutex should not be poisoned")
            .user_config_dir()
            .join(AUTH_CONFIG_FILE_NAME);
        let auth = match read_user_auth_config(&auth_file) {
            Ok(auth) => auth,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    format!("failed to read auth.json: {error}"),
                );
            }
        };
        let credentials = auth
            .credentials
            .into_iter()
            .map(|(id, credential)| {
                let (kind, masked) = match credential.kind {
                    devo_core::AuthCredentialKind::ApiKey => {
                        ("api_key".to_string(), mask_secret(&credential.value))
                    }
                    devo_core::AuthCredentialKind::Oauth => (
                        "oauth".to_string(),
                        mask_secret(credential.access.as_deref().unwrap_or("")),
                    ),
                };
                let provider = devo_core::provider_id_from_credential_id(&id);
                devo_protocol::native::rpc_admin::CredentialInfo {
                    id,
                    provider,
                    masked,
                    kind: Some(kind),
                }
            })
            .collect();
        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: devo_protocol::native::rpc_admin::CredentialListResult { credentials },
        })
        .expect("serialize credential/list response")
    }

    /// Native `credential/set` — write-only secrets (L2-DES-AUTH-001).
    pub(super) async fn handle_native_credential_set(
        &self,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_admin::CredentialSetParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid credential/set params: {error}"),
                    );
                }
            };
        let provider = params.provider.trim();
        if provider.is_empty() {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                "credential/set provider must not be empty",
            );
        }
        let kind = params
            .kind
            .as_deref()
            .unwrap_or("api_key")
            .trim()
            .to_ascii_lowercase();
        let binding = if !params.configure_connection {
            CredentialBinding::Sync
        } else if kind == "oauth" {
            let Some(transport) = oauth_transport_defaults(provider) else {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InvalidParams,
                    format!("provider {provider} has no retained OAuth transport adapter"),
                );
            };
            CredentialBinding::OAuth(transport)
        } else {
            CredentialBinding::CatalogTemplate
        };
        // Use the same config home as the process store and session contexts.
        // This also keeps isolated runtimes from writing credentials to the
        // machine-wide user config directory.
        let user_dir = self
            .deps
            .config_store
            .lock()
            .expect("app config store mutex should not be poisoned")
            .user_config_dir()
            .to_path_buf();
        let (credential_id, masked, kind_label) = if kind == "oauth" {
            let access = match params
                .access
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                Some(access) => access,
                None => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        "oauth credential/set requires access",
                    );
                }
            };
            let credential_id = params
                .id
                .filter(|id| !id.trim().is_empty())
                .map(|id| devo_core::provider_id_from_credential_id(&id))
                .unwrap_or_else(|| provider.to_string());
            if let Err(error) = devo_core::upsert_user_auth_oauth(
                &user_dir,
                &credential_id,
                devo_core::UpsertOauthCredential {
                    access: access.to_string(),
                    refresh: params.refresh.clone(),
                    expires_at: params.expires_at,
                    account_id: params.account_id.clone(),
                    enterprise_url: params.enterprise_url.clone(),
                },
            ) {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    format!("failed to persist oauth credential: {error}"),
                );
            }
            if let Err(error) =
                prepare_provider_credential_binding(&user_dir, provider, &credential_id, binding)
                    .and_then(super::credential_binding::PreparedCredentialBinding::persist)
            {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    format!("failed to bind provider credential: {error}"),
                );
            }
            (credential_id, mask_secret(access), "oauth".to_string())
        } else {
            let secret = match params
                .secret
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                Some(secret) => secret,
                None => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        "api_key credential/set requires secret",
                    );
                }
            };
            let credential_id = params
                .id
                .filter(|id| !id.trim().is_empty())
                .map(|id| devo_core::provider_id_from_credential_id(&id))
                .unwrap_or_else(|| devo_core::default_provider_credential_id(provider));
            let binding = match prepare_provider_credential_binding(
                &user_dir,
                provider,
                &credential_id,
                binding,
            ) {
                Ok(binding) => binding,
                Err(error) => {
                    let code = if params.configure_connection {
                        ProtocolErrorCode::InvalidParams
                    } else {
                        ProtocolErrorCode::InternalError
                    };
                    return self.error_response(request_id, code, error);
                }
            };
            if let Err(error) =
                devo_core::upsert_user_auth_api_key(&user_dir, &credential_id, secret)
            {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    format!("failed to persist api key credential: {error}"),
                );
            }
            if let Err(error) = binding.persist() {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    format!("failed to bind provider credential: {error}"),
                );
            }
            (credential_id, mask_secret(secret), "api_key".to_string())
        };
        // Credential writes bypass AppConfigStore. Reloading the process and
        // existing session contexts re-reads the on-disk provider overlay and
        // auth.json before replacing their in-place routers.
        self.deps.invalidate_workspace_contexts();
        self.reload_live_provider_routers().await;
        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: devo_protocol::native::rpc_admin::CredentialSetResult {
                credential: devo_protocol::native::rpc_admin::CredentialInfo {
                    id: credential_id,
                    provider: provider.to_string(),
                    masked,
                    kind: Some(kind_label),
                },
            },
        })
        .expect("serialize credential/set response")
    }

    /// Native `credential/delete`.
    pub(super) async fn handle_native_credential_delete(
        &self,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_admin::CredentialDeleteParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid credential/delete params: {error}"),
                    );
                }
            };
        let user_dir = self
            .deps
            .config_store
            .lock()
            .expect("app config store mutex should not be poisoned")
            .user_config_dir()
            .to_path_buf();
        match devo_core::remove_user_auth_credential(&user_dir, &params.credential_id) {
            Ok(_) => {
                // Live routers may still hold the revoked credential.
                self.deps.invalidate_workspace_contexts();
                self.reload_live_provider_routers().await;
                serde_json::to_value(SuccessResponse {
                    id: request_id,
                    result: devo_protocol::native::rpc_admin::CredentialDeleteResult {},
                })
                .expect("serialize credential/delete response")
            }
            Err(error) => self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                format!("failed to delete credential: {error}"),
            ),
        }
    }

    /// Native `provider/upsert` (ratified #11).
    pub(super) async fn handle_native_provider_upsert(
        &self,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_admin::ProviderUpsertParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid canonical provider/upsert params: {error}"),
                    );
                }
            };
        let Some(_provider_id) = normalized_provider_id(&params.provider.id)
            .or_else(|| normalized_provider_id(&params.provider.name))
        else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                "provider name cannot be empty",
            );
        };
        let config_file = {
            let store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            store
                .user_config_dir()
                .join(PROVIDER_CONFIG_FILE_NAME)
                .display()
                .to_string()
        };
        if let Some(reason) = self
            .config_change_hook_block_reason("user_settings", Some(config_file))
            .await
        {
            return self.error_response(
                request_id,
                ProtocolErrorCode::PolicyDenied,
                format!("config change blocked by hook: {reason}"),
            );
        }

        let default_model = params.default_model.clone();
        let small_model = params.small_model.clone();
        let provider_id = params.provider.id.clone();
        let provider = {
            let mut store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            let existing = store.effective_config().provider_catalog_config();
            let mut provider = params.provider;
            let authored_overrides = &provider.model_overrides;
            provider.models.retain(|model_id, model| {
                model.origin != Some(devo_protocol::ProviderModelOrigin::Remote)
                    || authored_overrides.contains_key(model_id)
                    || params.default_model.as_deref().is_some_and(|selected| {
                        selected == model_id || selected == format!("{provider_id}/{model_id}")
                    })
                    || params.small_model.as_deref().is_some_and(|selected| {
                        selected == model_id || selected == format!("{provider_id}/{model_id}")
                    })
                    || existing
                        .providers
                        .get(&provider_id)
                        .is_some_and(|entry| entry.models.contains_key(model_id))
            });
            match store.upsert_provider_connection_with_baseline(
                provider,
                params.default_model,
                params.small_model,
                params.api_key,
                /*builtin_baseline*/ None,
            ) {
                Ok(provider) => provider,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InternalError,
                        error.to_string(),
                    );
                }
            }
        };
        self.deps.invalidate_workspace_contexts();
        self.reload_live_provider_routers().await;
        // Check the connection's chosen model (or its first stored model), not
        // every model the provider happens to make available in the catalog.
        let provider_prefix = format!("{}/", provider.id);
        let probe_model = default_model
            .as_deref()
            .and_then(|model| {
                model
                    .strip_prefix(&provider_prefix)
                    .or_else(|| provider.models.contains_key(model).then_some(model))
            })
            .or_else(|| provider.models.keys().next().map(String::as_str));
        if let Some(model) = probe_model {
            let context = &self.deps.process_context;
            let config =
                context.resolve_turn_config(Some(&format!("{provider_prefix}{model}")), None);
            if matches!(&config.provider_route, devo_provider::ProviderRoute::Connection { provider_id, .. } if provider_id == &provider.id)
            {
                self.check_hosted_web(context, &config);
            }
        }

        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: devo_protocol::native::rpc_admin::ProviderUpsertResult {
                provider,
                default_model,
                small_model,
            },
        })
        .expect("serialize canonical provider/upsert response")
    }

    /// Native provider/disconnect removes one user Connection while leaving
    /// the built-in provider directory untouched.
    pub(super) async fn handle_native_provider_disconnect(
        &self,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_admin::ProviderDisconnectParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid canonical provider/disconnect params: {error}"),
                    );
                }
            };
        let provider_id = params.provider_id.trim();
        if provider_id.is_empty() {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                "provider_id cannot be empty",
            );
        }
        let config_file = {
            let store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            store
                .user_config_dir()
                .join(PROVIDER_CONFIG_FILE_NAME)
                .display()
                .to_string()
        };
        if let Some(reason) = self
            .config_change_hook_block_reason("user_settings", Some(config_file))
            .await
        {
            return self.error_response(
                request_id,
                ProtocolErrorCode::PolicyDenied,
                format!("config change blocked by hook: {reason}"),
            );
        }

        {
            let mut store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            if let Err(error) = store.disconnect_provider(provider_id) {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    error.to_string(),
                );
            }
        }
        self.deps.invalidate_workspace_contexts();
        self.reload_live_provider_routers().await;

        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: devo_protocol::native::rpc_admin::ProviderDisconnectResult {
                provider_id: provider_id.to_string(),
            },
        })
        .expect("serialize canonical provider/disconnect response")
    }

    /// Native provider/model/remove removes one model from a user Connection
    /// while leaving the provider template and its built-in models untouched.
    pub(super) async fn handle_native_provider_model_remove(
        &self,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_admin::ProviderModelRemoveParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid canonical provider/model/remove params: {error}"),
                    );
                }
            };
        let provider_id = params.provider_id.trim();
        let model_id = params.model_id.trim();
        if provider_id.is_empty() || model_id.is_empty() {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                "provider_id and model_id cannot be empty",
            );
        }
        let config_file = {
            let store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            store
                .user_config_dir()
                .join(PROVIDER_CONFIG_FILE_NAME)
                .display()
                .to_string()
        };
        if let Some(reason) = self
            .config_change_hook_block_reason("user_settings", Some(config_file))
            .await
        {
            return self.error_response(
                request_id,
                ProtocolErrorCode::PolicyDenied,
                format!("config change blocked by hook: {reason}"),
            );
        }

        let mut store = self
            .deps
            .config_store
            .lock()
            .expect("app config store mutex should not be poisoned");
        let connected_provider_ids = match store.provider_connection_ids() {
            Ok(provider_ids) => provider_ids,
            Err(error) => {
                return self.error_response(
                    request_id,
                    ProtocolErrorCode::InternalError,
                    format!("failed to read provider connections: {error}"),
                );
            }
        };
        if !connected_provider_ids.iter().any(|id| id == provider_id) {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                format!("provider {provider_id} is not a user Connection"),
            );
        }
        // Check the directory independently of user overlays: a manually
        // saved override cannot make a bundled or remote model removable.
        let directory = PresetModelCatalog::load_from_provider_config_with_home(
            &Default::default(),
            &Default::default(),
            Some(store.user_config_dir()),
        );
        let unqualified_id = model_id
            .strip_prefix(&format!("{provider_id}/"))
            .unwrap_or(model_id);
        if directory.is_ok_and(|directory| {
            directory.list_providers().iter().any(|provider| {
                provider.id == provider_id && provider.models.contains_key(unqualified_id)
            })
        }) {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                format!("catalog model {provider_id}/{unqualified_id} is read-only"),
            );
        }
        if let Err(error) = store.remove_provider_model(provider_id, model_id) {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                error.to_string(),
            );
        }
        drop(store);
        self.deps.invalidate_workspace_contexts();

        serde_json::to_value(SuccessResponse {
            id: request_id,
            result: devo_protocol::native::rpc_admin::ProviderModelRemoveResult {
                provider_id: provider_id.to_string(),
                model_id: model_id.to_string(),
            },
        })
        .expect("serialize canonical provider/model/remove response")
    }

    /// Native `provider/validate` (ratified #11).
    pub(super) async fn handle_native_provider_validate(
        &self,
        request_id: serde_json::Value,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let params: devo_protocol::native::rpc_admin::ProviderValidateParams =
            match serde_json::from_value(params) {
                Ok(params) => params,
                Err(error) => {
                    return self.error_response(
                        request_id,
                        ProtocolErrorCode::InvalidParams,
                        format!("invalid canonical provider/validate params: {error}"),
                    );
                }
            };
        let Some(provider_id) = normalized_provider_id(&params.provider.id)
            .or_else(|| normalized_provider_id(&params.provider.name))
        else {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                "provider name cannot be empty",
            );
        };
        if params.model.trim().is_empty() {
            return self.error_response(
                request_id,
                ProtocolErrorCode::InvalidParams,
                "model cannot be empty",
            );
        }
        let _ = provider_id;
        let (provider_http, user_dir) = {
            let store = self
                .deps
                .config_store
                .lock()
                .expect("app config store mutex should not be poisoned");
            (
                store.effective_config().provider_http.clone(),
                store.user_config_dir().to_path_buf(),
            )
        };

        match validate_provider_candidate(
            params,
            self.deps.model_catalog.as_ref(),
            provider_http,
            &user_dir,
        )
        .await
        {
            Ok(reply_preview) => serde_json::to_value(SuccessResponse {
                id: request_id,
                result: devo_protocol::native::rpc_admin::ProviderValidateResult { reply_preview },
            })
            .expect("serialize canonical provider/validate response"),
            Err(error) => self.error_response(
                request_id,
                ProtocolErrorCode::InternalError,
                error.to_string(),
            ),
        }
    }
}

/// Completes a provider entry with the model metadata from the bundled
/// directory when the caller supplied only a connection and model id.
///
/// Connection overlays win on key conflicts. Disabled models remain present
/// so settings UIs can show them with `enabled=false`.
fn canonical_provider_info(
    mut provider: devo_protocol::ProviderInfo,
    catalog: &dyn ModelCatalog,
) -> devo_protocol::ProviderInfo {
    let catalog_models = catalog.list_provider_models(&provider.id);
    if provider.models.is_empty() {
        provider.models = catalog_models;
    } else if !catalog_models.is_empty() {
        let mut merged = catalog_models;
        for (model_id, model) in provider.models {
            merged.insert(model_id, model);
        }
        provider.models = merged;
    }
    provider
}
fn normalized_provider_id(name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

async fn validate_provider_candidate(
    params: devo_protocol::native::rpc_admin::ProviderValidateParams,
    catalog: &dyn ModelCatalog,
    provider_http: ProviderHttpConfig,
    user_config_dir: &std::path::Path,
) -> anyhow::Result<String> {
    let provider_id = normalized_provider_id(&params.provider.id)
        .or_else(|| normalized_provider_id(&params.provider.name))
        .context("provider name cannot be empty")?;
    if params.provider.wire_apis.is_empty() {
        anyhow::bail!("wire_apis must contain at least one wire API");
    }

    let requested_model_id = params
        .model
        .strip_prefix(&format!("{provider_id}/"))
        .unwrap_or(&params.model);
    let (model_id, model_info) = if let Some(model) = params.provider.models.get(requested_model_id)
    {
        (requested_model_id.to_string(), model)
    } else if let Some((base_model_id, variant_id)) = requested_model_id.rsplit_once('/') {
        let model = params
            .provider
            .models
            .get(base_model_id)
            .filter(|model| model.variants.contains_key(variant_id))
            .context("model variant is not present in provider directory")?;
        (base_model_id.to_string(), model)
    } else {
        anyhow::bail!(
            "model {} is not present in provider directory",
            params.model
        );
    };
    let wire_api = model_info
        .wire_api
        .or_else(|| params.provider.wire_apis.first().cloned())
        .context("provider has no usable wire API")?;
    if !params.provider.wire_apis.contains(&wire_api) {
        anyhow::bail!("model wire API must be supported by provider");
    }

    let base_url = model_info
        .base_url
        .clone()
        .or_else(|| params.provider.base_url.clone())
        .filter(|endpoint| !endpoint.trim().is_empty())
        .context("provider validation requires an explicit base URL")?;
    let variant = requested_model_id
        .strip_prefix(&format!("{model_id}/"))
        .and_then(|variant| model_info.variants.get(variant));
    let request_model = variant
        .and_then(|variant| variant.request_model.as_deref())
        .or(model_info.request_model.as_deref())
        .unwrap_or(&model_id);
    let model_ref = format!("{provider_id}/{model_id}");
    let (validation_model, model_profile) = resolve_validation_model(catalog, wire_api, &model_ref);
    let api_key = resolve_validation_api_key(&provider_id, &params, user_config_dir).await?;
    let headers = (!params.provider.headers.is_empty())
        .then(|| serde_json::to_string(&params.provider.headers))
        .transpose()?;
    let provider = crate::provider_config::build_provider_adapter(
        wire_api,
        Some(base_url),
        api_key,
        ProviderHttpOptions::from_raw_with_no_proxy(
            provider_http.proxy_url,
            provider_http.no_proxy,
            headers,
        )?,
        None,
    )?;

    // Provider validation is an admin connectivity probe with no owning
    // session, so its model call is outside the session-scoped UsageLedger.
    test_model_connection(
        provider.as_ref(),
        &validation_model,
        model_profile,
        request_model,
        "Reply with OK only.",
    )
    .await
    .map_err(Into::into)
}
fn resolve_validation_model(
    catalog: &dyn ModelCatalog,
    wire_api: devo_core::ProviderWireApi,
    model_slug: &str,
) -> (Model, ModelProfileKey) {
    if let Some(entry) = catalog.get(model_slug) {
        let mut model = entry.clone();
        model.provider = wire_api;
        return (model, ModelProfileKey::CatalogSlug(model_slug.to_string()));
    }
    (
        Model {
            slug: model_slug.to_string(),
            display_name: model_slug.to_string(),
            provider: wire_api,
            ..Model::default()
        },
        ModelProfileKey::Generic,
    )
}

async fn resolve_validation_api_key(
    provider_id: &str,
    params: &devo_protocol::native::rpc_admin::ProviderValidateParams,
    user_config_dir: &std::path::Path,
) -> anyhow::Result<Option<String>> {
    if let Some(api_key) = params.api_key.as_deref() {
        let trimmed = api_key.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
    }

    let Some(credential_id) = params.provider.credential.as_deref() else {
        return Ok(None);
    };
    let auth = read_user_auth_config(&user_config_dir.join(AUTH_CONFIG_FILE_NAME))?;
    let credential = auth.credentials.get(credential_id).with_context(|| {
        format!(
            "provider {provider_id} references missing credential {credential_id} in user auth.json"
        )
    })?;
    match credential.kind {
        devo_core::AuthCredentialKind::ApiKey => Ok(Some(credential.value.clone())),
        devo_core::AuthCredentialKind::Oauth => crate::oauth_refresh::resolve_oauth_access(
            provider_id,
            credential_id,
            credential,
            user_config_dir,
        )
        .await
        .map(Some),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use devo_core::PresetModelCatalog;
    use devo_core::ProviderWireApi;
    use devo_protocol::ProviderInfo;
    use devo_protocol::ProviderModelInfo;
    use devo_protocol::native::rpc_admin::ProviderValidateParams;
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn normalized_provider_id_trims_and_rejects_empty_names() {
        assert_eq!(
            normalized_provider_id(" openai "),
            Some("openai".to_string())
        );
        assert_eq!(normalized_provider_id("   "), None);
    }

    #[test]
    fn resolve_validation_model_preserves_runtime_catalog_profile() {
        let catalog = PresetModelCatalog::new(vec![Model {
            slug: "catalog-slug".to_string(),
            display_name: "Catalog Model".to_string(),
            context_window: 123_456,
            effective_context_window_percent: Some(70.0),
            max_tokens: Some(7_654),
            provider: ProviderWireApi::AnthropicMessages,
            ..Model::default()
        }]);

        let resolved = resolve_validation_model(
            &catalog,
            ProviderWireApi::OpenAIChatCompletions,
            "catalog-slug",
        );

        assert_eq!(
            resolved,
            (
                Model {
                    slug: "catalog-slug".to_string(),
                    display_name: "Catalog Model".to_string(),
                    context_window: 123_456,
                    effective_context_window_percent: Some(70.0),
                    max_tokens: Some(7_654),
                    provider: ProviderWireApi::OpenAIChatCompletions,
                    ..Model::default()
                },
                ModelProfileKey::CatalogSlug("catalog-slug".to_string()),
            )
        );
    }

    #[test]
    fn resolve_validation_model_uses_generic_profile_for_unknown_slug() {
        let resolved = resolve_validation_model(
            &PresetModelCatalog::default(),
            ProviderWireApi::OpenAIChatCompletions,
            "custom-catalog-slug",
        );

        assert_eq!(
            resolved,
            (
                Model {
                    slug: "custom-catalog-slug".to_string(),
                    display_name: "custom-catalog-slug".to_string(),
                    provider: ProviderWireApi::OpenAIChatCompletions,
                    ..Model::default()
                },
                ModelProfileKey::Generic,
            )
        );
    }

    /// Verifies: provider validation applies provider custom header parsing before sending a validation request.
    #[tokio::test]
    async fn validate_provider_candidate_rejects_invalid_custom_headers() {
        let params = ProviderValidateParams {
            provider: ProviderInfo {
                id: "openai".to_string(),
                name: "openai".to_string(),
                description: None,
                base_url: Some("http://provider.example/v1".to_string()),
                credential: None,
                headers: BTreeMap::from([("bad header".to_string(), "value".to_string())]),
                options: None,
                request: None,
                compat: None,
                wire_apis: vec![ProviderWireApi::OpenAIChatCompletions],
                model_overrides: BTreeMap::new(),
                models: BTreeMap::from([(
                    "test-model".to_string(),
                    ProviderModelInfo {
                        wire_api: Some(ProviderWireApi::OpenAIChatCompletions),
                        ..ProviderModelInfo::default()
                    },
                )]),
                enabled: true,
            },
            model: "test-model".to_string(),
            api_key: None,
        };
        let catalog = PresetModelCatalog::new(Vec::new());

        let dir = tempfile::tempdir().expect("tempdir");
        let error = validate_provider_candidate(
            params,
            &catalog,
            ProviderHttpConfig::default(),
            dir.path(),
        )
        .await
        .expect_err("invalid headers should reject validation");

        assert_eq!(
            error.to_string(),
            "invalid provider custom header name `bad header`"
        );
    }
    #[test]
    fn bind_patches_custom_provider_in_place_without_seeding_stub() {
        let dir = tempfile::tempdir().expect("tempdir");
        let full = devo_core::ProviderConfigEntry {
            name: Some("CC Proxy".to_string()),
            base_url: Some("https://example/api".to_string()),
            credential: None,
            wire_api: Some(ProviderWireApi::AnthropicMessages),
            enabled: Some(true),
            models: BTreeMap::from([(
                "glm-5.3".to_string(),
                devo_core::ProviderModelConfig::default(),
            )]),
            ..devo_core::ProviderConfigEntry::default()
        };
        devo_core::write_provider_catalog_config(
            &dir.path().join(devo_core::PROVIDER_CONFIG_FILE_NAME),
            &devo_core::ProviderConfigFile::default(),
        )
        .expect("write default provider catalog");
        devo_core::write_provider_catalog_config(
            &dir.path().join(devo_core::CUSTOM_PROVIDER_CONFIG_FILE_NAME),
            &devo_core::ProviderConfigFile {
                providers: BTreeMap::from([("ccproxy".to_string(), full.clone())]),
                ..devo_core::ProviderConfigFile::default()
            },
        )
        .expect("write custom provider catalog");

        prepare_provider_credential_binding(
            dir.path(),
            "ccproxy",
            "ccproxy",
            CredentialBinding::Sync,
        )
        .expect("prepare binding")
        .persist()
        .expect("bind");

        let connection = devo_core::read_provider_catalog_config(
            &dir.path().join(devo_core::PROVIDER_CONFIG_FILE_NAME),
        )
        .expect("read providers.json");
        let custom = devo_core::read_provider_catalog_config(
            &dir.path().join(devo_core::CUSTOM_PROVIDER_CONFIG_FILE_NAME),
        )
        .expect("read custom-providers.json");
        // No sparse stub may be seeded into providers.json: the next start's
        // migrate_custom_providers_file would split it over the full entry.
        assert!(
            connection.providers.is_empty(),
            "providers.json must stay clean: {connection:?}"
        );
        let expected = devo_core::ProviderConfigEntry {
            credential: Some("ccproxy".to_string()),
            ..full
        };
        assert_eq!(
            custom.providers.get("ccproxy"),
            Some(&expected),
            "the custom entry keeps its adapter fields and gains the credential"
        );
    }

    #[test]
    fn binding_credentials_requires_explicit_connection_transport() {
        let dir = tempfile::tempdir().expect("tempdir");
        prepare_provider_credential_binding(
            dir.path(),
            "anthropic",
            "anthropic",
            CredentialBinding::Sync,
        )
        .expect("prepare binding")
        .persist()
        .expect("bind credential");
        let user = devo_core::read_provider_catalog_config(
            &dir.path().join(devo_core::PROVIDER_CONFIG_FILE_NAME),
        )
        .expect("read providers.json");
        assert_eq!(
            user.providers.get("anthropic"),
            Some(&devo_core::ProviderConfigEntry {
                name: Some("anthropic".to_string()),
                credential: Some("anthropic".to_string()),
                enabled: Some(true),
                ..devo_core::ProviderConfigEntry::default()
            }),
        );
        let inherited = devo_core::effective_provider_catalog(&user).expect("merged builtin");
        let inherited = inherited
            .providers
            .get("anthropic")
            .expect("anthropic builtin");
        assert_eq!(
            (inherited.base_url.as_deref(), inherited.wire_api),
            (None, None),
        );

        let mut custom = user;
        custom.merge_overlay(devo_core::ProviderConfigFile {
            providers: BTreeMap::from([(
                "anthropic".to_string(),
                devo_core::ProviderConfigEntry {
                    base_url: Some("https://custom.example/messages".to_string()),
                    wire_api: Some(ProviderWireApi::OpenAIResponses),
                    ..devo_core::ProviderConfigEntry::default()
                },
            )]),
            ..devo_core::ProviderConfigFile::default()
        });
        let overridden = devo_core::effective_provider_catalog(&custom).expect("merged custom");
        let overridden = overridden
            .providers
            .get("anthropic")
            .expect("anthropic override");
        assert_eq!(
            (
                overridden.base_url.as_deref(),
                overridden.wire_api,
                overridden.credential.as_deref()
            ),
            (
                Some("https://custom.example/messages"),
                Some(ProviderWireApi::OpenAIResponses),
                Some("anthropic")
            ),
        );
    }

    #[test]
    fn bind_seeds_stub_for_unknown_provider_in_providers_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        devo_core::write_provider_catalog_config(
            &dir.path().join(devo_core::PROVIDER_CONFIG_FILE_NAME),
            &devo_core::ProviderConfigFile::default(),
        )
        .expect("write default provider catalog");
        devo_core::write_provider_catalog_config(
            &dir.path().join(devo_core::CUSTOM_PROVIDER_CONFIG_FILE_NAME),
            &devo_core::ProviderConfigFile::default(),
        )
        .expect("write custom provider catalog");

        prepare_provider_credential_binding(dir.path(), "fresh", "fresh", CredentialBinding::Sync)
            .expect("prepare binding")
            .persist()
            .expect("bind");

        let connection = devo_core::read_provider_catalog_config(
            &dir.path().join(devo_core::PROVIDER_CONFIG_FILE_NAME),
        )
        .expect("read providers.json");
        assert_eq!(
            connection.providers.get("fresh"),
            Some(&devo_core::ProviderConfigEntry {
                name: Some("fresh".to_string()),
                credential: Some("fresh".to_string()),
                enabled: Some(true),
                ..devo_core::ProviderConfigEntry::default()
            })
        );
    }
}
