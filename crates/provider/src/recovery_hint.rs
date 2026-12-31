//! User-facing recovery hints for provider failures.
//!
//! Keeps actionable next-step copy in one place so query turn failures and
//! onboarding validation can show the same guidance.

use crate::error::ProviderError;

/// Network / proxy / timeout guidance.
pub const NETWORK_PROXY_HINT: &str = "Check network connectivity and proxy settings ([provider_http].proxy_url or HTTPS_PROXY/HTTP_PROXY).";

/// API key / credential guidance.
pub const AUTH_HINT: &str = "Verify the API key or credential in auth.json / provider config.";

/// Model name / access guidance.
pub const MODEL_NOT_FOUND_HINT: &str =
    "Confirm the model name and that your provider account can access it.";

impl ProviderError {
    /// Optional user-facing next step for recovering from this error.
    pub fn recovery_hint(&self) -> Option<&'static str> {
        match self {
            Self::AuthenticationError { .. } => Some(AUTH_HINT),
            Self::ProviderTimeoutError { .. } | Self::StreamError { .. } => {
                Some(NETWORK_PROXY_HINT)
            }
            Self::ProviderServerError {
                status_code: Some(408),
                ..
            }
            | Self::UnknownError {
                status_code: Some(408),
                ..
            } => Some(NETWORK_PROXY_HINT),
            Self::ModelNotFoundError { .. } => Some(MODEL_NOT_FOUND_HINT),
            Self::RateLimitError { .. }
            | Self::ProviderServerError { .. }
            | Self::ContextLimitError { .. }
            | Self::QuotaExceededError { .. }
            | Self::ContentFilteredError { .. }
            | Self::InvalidRequestError { .. }
            | Self::UnknownError { .. } => None,
        }
    }
}

/// Derives a recovery hint from a structured or stringly-typed provider failure.
pub fn recovery_hint_for_anyhow(error: &anyhow::Error) -> Option<String> {
    for cause in error.chain() {
        if let Some(provider_error) = cause.downcast_ref::<ProviderError>() {
            return provider_error.recovery_hint().map(str::to_string);
        }
        if let Some(reqwest_error) = cause.downcast_ref::<reqwest::Error>() {
            if reqwest_error.status() == Some(reqwest::StatusCode::UNAUTHORIZED)
                || reqwest_error.status() == Some(reqwest::StatusCode::FORBIDDEN)
            {
                return Some(AUTH_HINT.to_string());
            }
            if reqwest_error.is_timeout()
                || reqwest_error.is_connect()
                || reqwest_error.status() == Some(reqwest::StatusCode::REQUEST_TIMEOUT)
            {
                return Some(NETWORK_PROXY_HINT.to_string());
            }
        }
    }

    recovery_hint_for_message(&error.to_string())
}

/// Derives a recovery hint from a flattened failure message.
///
/// Used when only a string is available (for example worker-side validation
/// timeouts or RPC error text).
pub fn recovery_hint_for_message(message: &str) -> Option<String> {
    let msg = message.to_lowercase();
    if msg.contains("authentication failed")
        || msg.contains("unauthorized")
        || msg.contains("api key")
        || msg.contains("credential")
        || msg.contains("invalid api key")
        || msg.contains("missing credential")
        || msg.contains("run /login")
        || msg.contains("re-authenticate")
        || msg.contains("oauth refresh failed")
        || msg.contains("oauth credential")
        || has_status_code(&msg, "401")
        || has_status_code(&msg, "403")
    {
        return Some(AUTH_HINT.to_string());
    }
    if msg.contains("model not found")
        || (has_status_code(&msg, "404")
            && (msg.contains("does not exist")
                || msg.contains("not found")
                || msg.contains("model")))
    {
        return Some(MODEL_NOT_FOUND_HINT.to_string());
    }
    if msg.contains("stream idle timeout")
        || msg.contains("provider timeout")
        || msg.contains("request timeout")
        || msg.contains("request timed out")
        || msg.contains("operation timed out")
        || msg.contains("timed out")
        || msg.contains("deadline has elapsed")
        || msg.contains("deadline exceeded")
        || msg.contains("connection refused")
        || msg.contains("connection reset")
        || msg.contains("connection closed")
        || msg.contains("connection aborted")
        || msg.contains("connection timed out")
        || msg.contains("connection failure")
        || msg.contains("connection failed")
        || msg.contains("failed to connect")
        || msg.contains("connect error")
        || msg.contains("error trying to connect")
        || msg.contains("error sending request")
        || msg.contains("dns error")
        || msg.contains("failed to lookup address information")
        || msg.contains("temporary failure in name resolution")
        || msg.contains("name or service not known")
        || msg.contains("nodename nor servname")
        || msg.contains("could not resolve host")
        || msg.contains("network is unreachable")
        || msg.contains("network unreachable")
        || msg.contains("host unreachable")
        || msg.contains("proxy")
        || has_status_code(&msg, "408")
    {
        return Some(NETWORK_PROXY_HINT.to_string());
    }
    None
}

// Bare digits inside ports, model names, timings and request IDs are not HTTP
// statuses. Structured errors above take precedence; flattened errors need a
// status marker (or a leading/raw status code) before numeric classification.
fn has_status_code(message: &str, code: &str) -> bool {
    let mut previous = "";
    for (index, token) in message.split_whitespace().enumerate() {
        let token = token.trim_matches(['(', ')', '[', ']', ':', ',', ';']);
        if token == code
            && (index == 0
                || matches!(
                    previous,
                    "http" | "http/1.0" | "http/1.1" | "http/2" | "status" | "status_code" | "code"
                ))
        {
            return true;
        }
        previous = token;
    }
    false
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn structured_hints_take_precedence_over_conflicting_wrapper_text() {
        use ProviderError::*;
        let provider_name = Some("openai".to_owned());
        let timeout = ProviderTimeoutError {
            message: "idle".into(),
            provider_name: provider_name.clone(),
        };
        let auth = AuthenticationError {
            message: "bad key".into(),
            provider_name,
            status_code: Some(401),
        };
        let missing = ModelNotFoundError {
            message: "missing".into(),
            model_name: Some("gpt-test".into()),
        };
        let limited = RateLimitError {
            message: "slow down".into(),
            retry_after_seconds: Some(30),
            provider_name: None,
        };
        for (error, hint, context) in [
            (timeout, Some(NETWORK_PROXY_HINT), "HTTP 401"),
            (auth, Some(AUTH_HINT), "request timed out"),
            (missing, Some(MODEL_NOT_FOUND_HINT), "HTTP 403"),
            (limited, None, "HTTP 401"),
        ] {
            assert_eq!(error.recovery_hint(), hint);
            let wrapped = anyhow::Error::new(error).context(context);
            assert_eq!(recovery_hint_for_anyhow(&wrapped).as_deref(), hint);
        }
    }

    #[test]
    fn message_heuristics_cover_validation_timeout() {
        assert_eq!(
            recovery_hint_for_message("provider connection timed out").as_deref(),
            Some(NETWORK_PROXY_HINT)
        );
        assert_eq!(
            recovery_hint_for_message("anthropic provider requires an API key").as_deref(),
            Some(AUTH_HINT)
        );
        assert_eq!(
            recovery_hint_for_message("model not found: gpt-missing").as_deref(),
            Some(MODEL_NOT_FOUND_HINT)
        );
        assert_eq!(
            recovery_hint_for_message(
                "oauth credential `anthropic_oauth` for provider `anthropic` is expired; run /login to re-authenticate"
            )
            .as_deref(),
            Some(AUTH_HINT)
        );
        assert_eq!(recovery_hint_for_message("quota exceeded"), None);
    }
    #[test]
    fn numeric_substrings_do_not_override_network_errors() {
        for message in [
            "connection refused at http://127.0.0.1:4030/v1",
            "connection refused at http://127.0.0.1:401/v1",
            "request timed out after 401 ms",
            "connection reset (request id 403)",
            "connection failed for model local-4040",
        ] {
            assert_eq!(
                recovery_hint_for_message(message).as_deref(),
                Some(NETWORK_PROXY_HINT),
                "{message}"
            );
        }
        for message in [
            "model local-4040 unavailable",
            "request id 408",
            "request id abc403def",
        ] {
            assert_eq!(recovery_hint_for_message(message), None, "{message}");
        }
    }

    #[test]
    fn flattened_status_codes_keep_recovery_hints() {
        for message in [
            "HTTP 401",
            "HTTP/1.1 403",
            "status: 403",
            "status code: 401",
            "status_code: 403",
            "403",
            "401 (request id 1401)",
        ] {
            assert_eq!(
                recovery_hint_for_message(message).as_deref(),
                Some(AUTH_HINT),
                "{message}"
            );
        }
        assert_eq!(
            recovery_hint_for_message("HTTP 404: model unavailable").as_deref(),
            Some(MODEL_NOT_FOUND_HINT)
        );
        assert_eq!(
            recovery_hint_for_message("HTTP 408").as_deref(),
            Some(NETWORK_PROXY_HINT)
        );
        assert_eq!(
            recovery_hint_for_anyhow(&anyhow::anyhow!(
                "connection refused at http://127.0.0.1:4030/v1"
            ))
            .as_deref(),
            Some(NETWORK_PROXY_HINT)
        );
    }
}
