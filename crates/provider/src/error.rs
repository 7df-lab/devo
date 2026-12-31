//! Structured provider error classification.
//!
//! Implements L3-BEH-PROVIDER-001 §B6. Classifies provider failures into
//! recoverable and non-recoverable categories with retry hints.

use std::error::Error as StdError;

use serde::{Deserialize, Serialize};

/// Structured error from a model provider invocation.
#[derive(Debug, Clone, thiserror::Error, Serialize, Deserialize)]
#[serde(tag = "error_kind", rename_all = "snake_case")]
pub enum ProviderError {
    #[error("authentication failed: {message}")]
    AuthenticationError {
        message: String,
        provider_name: Option<String>,
        status_code: Option<u16>,
    },

    #[error("rate limited: {message}")]
    RateLimitError {
        message: String,
        retry_after_seconds: Option<u64>,
        provider_name: Option<String>,
    },

    #[error("provider server error ({status_code:?}): {message}")]
    ProviderServerError {
        message: String,
        status_code: Option<u16>,
        provider_name: Option<String>,
    },

    #[error("provider timeout: {message}")]
    ProviderTimeoutError {
        message: String,
        provider_name: Option<String>,
    },

    #[error("context limit exceeded: {message}")]
    ContextLimitError {
        message: String,
        current_tokens: Option<u64>,
        limit: Option<u64>,
    },

    #[error("model not found: {model_name:?} — {message}")]
    ModelNotFoundError {
        message: String,
        model_name: Option<String>,
    },

    #[error("quota exceeded: {message}")]
    QuotaExceededError {
        message: String,
        provider_name: Option<String>,
    },

    #[error("content filtered: {message}")]
    ContentFilteredError {
        message: String,
        finish_reason: Option<String>,
    },

    #[error("invalid request: {message}")]
    InvalidRequestError {
        message: String,
        details: Option<String>,
    },

    #[error("stream error: {message}")]
    StreamError {
        message: String,
        bytes_received: Option<u64>,
    },

    #[error("unknown provider error: {message}")]
    UnknownError {
        message: String,
        status_code: Option<u16>,
    },
}

pub(crate) fn stream_error(message: impl Into<String>) -> ProviderError {
    ProviderError::StreamError {
        message: message.into(),
        bytes_received: None,
    }
}

pub(crate) fn format_eventsource_error(error: &reqwest_eventsource::Error) -> String {
    let mut message = format!("{error}; debug={error:?}");
    let mut source = error.source();
    while let Some(error) = source {
        message.push_str("; source=");
        message.push_str(&error.to_string());
        source = error.source();
    }
    message
}

impl ProviderError {
    /// Whether retrying the request may succeed.
    pub fn is_recoverable(&self) -> bool {
        matches!(
            self,
            Self::RateLimitError { .. }
                | Self::ProviderServerError { .. }
                | Self::ProviderTimeoutError { .. }
                | Self::StreamError { .. }
        )
    }

    /// Whether this is a transient error that should be retried with backoff.
    pub fn is_transient(&self) -> bool {
        matches!(
            self,
            Self::RateLimitError { .. }
                | Self::ProviderTimeoutError { .. }
                | Self::ProviderServerError {
                    status_code: Some(429),
                    ..
                }
                | Self::ProviderServerError {
                    status_code: Some(502),
                    ..
                }
                | Self::ProviderServerError {
                    status_code: Some(503),
                    ..
                }
                | Self::ProviderServerError {
                    status_code: Some(504),
                    ..
                }
        )
    }

    /// Suggested retry delay in seconds from the provider.
    pub fn retry_after_seconds(&self) -> Option<u64> {
        match self {
            Self::RateLimitError {
                retry_after_seconds,
                ..
            } => *retry_after_seconds,
            _ => None,
        }
    }

    /// Whether the error should be surfaced to the user.
    pub fn is_user_facing(&self) -> bool {
        !matches!(self, Self::StreamError { .. })
    }

    /// Machine-readable error code.
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::AuthenticationError { .. } => "AUTHENTICATION_ERROR",
            Self::RateLimitError { .. } => "RATE_LIMIT_ERROR",
            Self::ProviderServerError { .. } => "PROVIDER_SERVER_ERROR",
            Self::ProviderTimeoutError { .. } => "PROVIDER_TIMEOUT_ERROR",
            Self::ContextLimitError { .. } => "CONTEXT_LIMIT_ERROR",
            Self::ModelNotFoundError { .. } => "MODEL_NOT_FOUND_ERROR",
            Self::QuotaExceededError { .. } => "QUOTA_EXCEEDED_ERROR",
            Self::ContentFilteredError { .. } => "CONTENT_FILTERED_ERROR",
            Self::InvalidRequestError { .. } => "INVALID_REQUEST_ERROR",
            Self::StreamError { .. } => "STREAM_ERROR",
            Self::UnknownError { .. } => "UNKNOWN_ERROR",
        }
    }
}

/// Recognize context overflow reported as generic validation errors by compatible servers.
pub fn is_context_limit_message(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    [
        "maximum context length",
        "context_length_exceeded",
        "context_too_long",
        "context limit exceeded",
        "prompt is too long",
        "prompt too long",
        "input is too long",
    ]
    .iter()
    .any(|marker| message.contains(marker))
        || (message.contains("context window")
            && (message.contains("exceeded") || message.contains("too long")))
}

pub(crate) fn context_limit_error(
    message: String,
    error_kind: Option<&str>,
    error_code: Option<&str>,
) -> Option<ProviderError> {
    let message_matches = is_context_limit_message(&message);
    let metadata_matches = [error_kind, error_code]
        .into_iter()
        .flatten()
        .map(str::to_ascii_lowercase)
        .any(|value| {
            value.contains("context_length_exceeded") || value.contains("context_too_long")
        });

    (message_matches || metadata_matches).then_some(ProviderError::ContextLimitError {
        message,
        current_tokens: None,
        limit: None,
    })
}

// ── Tests ───────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn rate_limit_keeps_retry_metadata_across_the_wire() {
        let err = ProviderError::RateLimitError {
            message: "slow down".into(),
            retry_after_seconds: Some(30),
            provider_name: Some("anthropic".into()),
        };
        let wire = serde_json::json!({
            "error_kind":"rate_limit_error", "message":"slow down",
            "retry_after_seconds":30, "provider_name":"anthropic"
        });
        assert_eq!(serde_json::to_value(&err).unwrap(), wire);
        let restored: ProviderError = serde_json::from_value(wire).unwrap();
        for error in [err, restored] {
            assert_eq!(error.error_code(), "RATE_LIMIT_ERROR");
            assert!(error.is_recoverable());
            assert!(error.is_transient());
            assert_eq!(error.retry_after_seconds(), Some(30));
        }
    }

    #[test]
    fn auth_error_is_not_recoverable() {
        let err = ProviderError::AuthenticationError {
            message: "bad api key".into(),
            provider_name: Some("openai".into()),
            status_code: Some(401),
        };
        assert!(!err.is_recoverable());
        assert!(!err.is_transient());
        assert_eq!(err.error_code(), "AUTHENTICATION_ERROR");
    }

    #[test]
    fn automatic_server_retry_is_limited_to_selected_status_codes() {
        for status in 400..=599 {
            let error = ProviderError::ProviderServerError {
                message: "service unavailable".into(),
                status_code: Some(status),
                provider_name: None,
            };
            assert!(error.is_recoverable());
            assert_eq!(
                error.is_transient(),
                [429, 502, 503, 504].contains(&status),
                "{status}"
            );
            assert_eq!(error.retry_after_seconds(), None);
        }
    }

    #[test]
    fn context_limit_is_user_facing() {
        let err = ProviderError::ContextLimitError {
            message: "too many tokens".into(),
            current_tokens: Some(250000),
            limit: Some(200000),
        };
        assert!(err.is_user_facing());
        assert!(!err.is_recoverable());
    }

    #[test]
    fn stream_error_is_not_user_facing() {
        let err = ProviderError::StreamError {
            message: "connection reset".into(),
            bytes_received: Some(1024),
        };
        assert!(!err.is_user_facing());
        assert!(err.is_recoverable());
    }

    #[test]
    fn error_codes_match_their_stable_wire_tags_even_without_metadata() {
        for tag in [
            "authentication_error",
            "rate_limit_error",
            "provider_server_error",
            "provider_timeout_error",
            "context_limit_error",
            "model_not_found_error",
            "quota_exceeded_error",
            "content_filtered_error",
            "invalid_request_error",
            "stream_error",
            "unknown_error",
        ] {
            let error: ProviderError =
                serde_json::from_value(serde_json::json!({"error_kind": tag, "message": ""}))
                    .unwrap();
            assert_eq!(error.error_code(), tag.to_ascii_uppercase());
            assert_eq!(serde_json::to_value(error).unwrap()["error_kind"], tag);
        }
    }
}
