//! Runtime-neutral tool invocation and output values.
//!
//! This module deliberately stops at the protocol boundary: handlers can return
//! canonical model-facing content plus optional display-only text, while runtime
//! policy such as permissions, cancellation, and progress reporting lives in the
//! contracts module.

use std::fmt::Write as _;
use std::path::PathBuf;

use devo_protocol::SessionId;
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ToolName(pub SmolStr);

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ToolCallId(pub String);

#[derive(Debug, Clone)]
pub struct ToolInvocation {
    pub call_id: ToolCallId,
    pub tool_name: ToolName,
    pub session_id: SessionId,
    pub cwd: PathBuf,
    pub input: serde_json::Value,
}

pub trait ToolOutput: Send {
    fn to_content(self: Box<Self>) -> ToolContent;
    fn is_error(&self) -> bool;
    /// Optional text tailored for local display surfaces.
    ///
    /// This is intentionally separate from `ToolContent`: the canonical content
    /// is sent through protocol/replay paths, while display content may omit
    /// wrappers or metadata that would be noisy in the UI.
    fn display_content(&self) -> Option<&str> {
        None
    }
}

/// Canonical content returned by a tool invocation.
///
/// Callers may persist or forward this value, so display-only shortening should
/// use `ToolOutput::display_content` instead of changing these variants.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(PartialEq))]
pub enum ToolContent {
    Text(String),
    Json(serde_json::Value),
    Mixed {
        text: Option<String>,
        json: Option<serde_json::Value>,
    },
}

impl ToolContent {
    pub fn text_part(&self) -> Option<&str> {
        match self {
            ToolContent::Text(text) => Some(text),
            ToolContent::Json(_) => None,
            ToolContent::Mixed { text, .. } => text.as_deref(),
        }
    }

    /// Model-facing serialization for tools whose `text` is the stream and whose
    /// `json` is non-model metadata (e.g. shell exit/cwd). Prefer
    /// [`Self::into_string`] when JSON carries model-visible payload (images,
    /// search hits, etc.).
    pub fn text_for_model(self) -> String {
        match self {
            ToolContent::Text(text) => text,
            ToolContent::Json(json) => json.to_string(),
            ToolContent::Mixed { text, json } => match text {
                Some(text) => text,
                None => json.map(|value| value.to_string()).unwrap_or_default(),
            },
        }
    }

    /// Byte length of [`Self::text_for_model`] without consuming `self`.
    pub fn text_for_model_byte_len(&self) -> usize {
        match self {
            ToolContent::Text(text) => text.len(),
            ToolContent::Json(json) => json.to_string().len(),
            ToolContent::Mixed { text, json } => match text {
                Some(text) => text.len(),
                None => json.as_ref().map_or(0, |value| value.to_string().len()),
            },
        }
    }

    /// Byte length of [`Self::into_string`] without consuming `self`.
    pub fn into_string_byte_len(&self) -> usize {
        match self {
            ToolContent::Text(text) => text.len(),
            ToolContent::Json(json) => json.to_string().len(),
            ToolContent::Mixed { text, json } => {
                let text_len = text.as_ref().map_or(0, String::len);
                let json_len = json.as_ref().map_or(0, |value| value.to_string().len());
                let separator = usize::from(text.is_some() && json.is_some());
                text_len + separator + json_len
            }
        }
    }

    pub fn into_string(self) -> String {
        match self {
            ToolContent::Text(t) => t,
            ToolContent::Json(v) => v.to_string(),
            ToolContent::Mixed { text, json } => match (text, json) {
                (Some(text), Some(json)) => {
                    let mut output = String::with_capacity(text.len() + 1);
                    output.push_str(&text);
                    output.push('\n');
                    let _ = write!(output, "{json}");
                    output
                }
                (Some(text), None) => text,
                (None, Some(json)) => json.to_string(),
                (None, None) => String::new(),
            },
        }
    }
}

pub struct FunctionToolOutput {
    pub content: ToolContent,
    pub is_error: bool,
    /// Optional UI-facing rendering of `content`.
    ///
    /// Some tools deliberately store both forms: one for the model/protocol and
    /// one for compact human display. Keep them distinct even when they contain
    /// similar text.
    pub display_content: Option<String>,
}

impl FunctionToolOutput {
    pub fn success(content: impl Into<String>) -> Self {
        FunctionToolOutput {
            content: ToolContent::Text(content.into()),
            is_error: false,
            display_content: None,
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        FunctionToolOutput {
            content: ToolContent::Text(message.into()),
            is_error: true,
            display_content: None,
        }
    }

    pub fn success_with_metadata(content: impl Into<String>, metadata: serde_json::Value) -> Self {
        FunctionToolOutput {
            content: ToolContent::Mixed {
                text: Some(content.into()),
                json: Some(metadata),
            },
            is_error: false,
            display_content: None,
        }
    }

    /// Failed counterpart of [`Self::success_with_metadata`]: the run's
    /// structured metadata (exit code, duration, …) stays model-visible even
    /// when the command failed, so the model can reason about how long a
    /// failing or hung command actually ran. `is_error` is set.
    pub fn error_with_metadata(message: impl Into<String>, metadata: serde_json::Value) -> Self {
        FunctionToolOutput {
            content: ToolContent::Mixed {
                text: Some(message.into()),
                json: Some(metadata),
            },
            is_error: true,
            display_content: None,
        }
    }

    pub fn with_display_content(mut self, display_content: impl Into<String>) -> Self {
        self.display_content = Some(display_content.into());
        self
    }
}

impl ToolOutput for FunctionToolOutput {
    fn to_content(self: Box<Self>) -> ToolContent {
        self.content
    }

    fn is_error(&self) -> bool {
        self.is_error
    }

    fn display_content(&self) -> Option<&str> {
        self.display_content.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn invocation_identifiers_are_transparent_json_strings() {
        for (name, id) in [("bash", "call-1"), ("exec_command", "id-42")] {
            let identifiers = (ToolName(name.into()), ToolCallId(id.into()));
            let wire = serde_json::json!([name, id]);
            assert_eq!(serde_json::to_value(&identifiers).unwrap(), wire);
            assert_eq!(
                serde_json::from_value::<(ToolName, ToolCallId)>(wire).unwrap(),
                identifiers
            );
        }
    }

    #[test]
    fn text_and_json_standalone_content_reaches_both_views() {
        for (content, text, expected) in [
            (ToolContent::Text("hello".into()), Some("hello"), "hello"),
            (
                ToolContent::Json(serde_json::json!({"key":"val"})),
                None,
                r#"{"key":"val"}"#,
            ),
        ] {
            assert_eq!(content.text_part(), text);
            assert_eq!(content.into_string_byte_len(), expected.len());
            assert_eq!(content.text_for_model_byte_len(), expected.len());
            assert_eq!(content.clone().into_string(), expected);
            assert_eq!(content.text_for_model(), expected);
        }
    }

    #[test]
    fn mixed_content_preserves_payload_order_and_model_visibility() {
        use serde_json::json;

        // Empty text is still a stream, so metadata stays out of the model view.
        for (text, json, full, model) in [
            (None, None, "", ""),
            (Some("just text"), None, "just text", "just text"),
            (None, Some(json!(42)), "42", "42"),
            (
                Some("text"),
                Some(json!({"key":1})),
                "text\n{\"key\":1}",
                "text",
            ),
            (Some(""), Some(json!(42)), "\n42", ""),
            (Some("😀"), Some(json!("界")), "😀\n\"界\"", "😀"),
        ] {
            let content = ToolContent::Mixed {
                text: text.map(str::to_owned),
                json,
            };
            assert_eq!(content.text_part(), text);
            assert_eq!(content.into_string_byte_len(), full.len(), "{content:?}");
            assert_eq!(
                content.text_for_model_byte_len(),
                model.len(),
                "{content:?}"
            );
            assert_eq!(content.clone().into_string(), full);
            assert_eq!(content.text_for_model(), model);
        }
    }

    #[test]
    fn tool_content_mixed_text_for_model_omits_json() {
        let output = "hello\nworld".to_string();
        let content = ToolContent::Mixed {
            text: Some(output.clone()),
            json: Some(serde_json::json!({
                "command": "echo hello",
                "exit": 0,
                "cwd": "/tmp",
            })),
        };
        let model = content.text_for_model();
        assert_eq!(model, output);
        assert_eq!(model.matches("hello").count(), 1);
        assert!(!model.contains("\"exit\""));
        assert!(!model.contains("\"command\""));
    }

    #[test]
    fn plain_output_preserves_text_and_error_status() {
        for (out, text, is_error) in [
            (FunctionToolOutput::success("done"), "done", false),
            (FunctionToolOutput::error("failed"), "failed", true),
        ] {
            assert_eq!((out.is_error, out.display_content()), (is_error, None));
            assert_eq!(out.content, ToolContent::Text(text.into()));
        }
    }

    #[test]
    fn structured_metadata_survives_success_and_failure() {
        let metadata = serde_json::json!({"key": "val"});
        let success = FunctionToolOutput::success_with_metadata("result", metadata.clone());
        let failure = FunctionToolOutput::error_with_metadata("failed", metadata.clone());
        for (out, text, is_error) in [(success, "result", false), (failure, "failed", true)] {
            assert_eq!((out.is_error, out.display_content()), (is_error, None));
            assert_eq!(
                out.content,
                ToolContent::Mixed {
                    text: Some(text.into()),
                    json: Some(metadata.clone()),
                }
            );
        }
    }

    #[test]
    fn function_tool_output_with_display_content() {
        let out = FunctionToolOutput::success("canonical").with_display_content("display");
        assert_eq!(out.display_content(), Some("display"));
        assert!(matches!(out.content, ToolContent::Text(ref text) if text == "canonical"));
    }

    #[test]
    fn tool_output_trait_impl() {
        let out = Box::new(FunctionToolOutput::success("trait test"));
        assert!(!out.is_error());
        assert_eq!(out.display_content(), None);
        let content = out.to_content();
        assert!(matches!(content, ToolContent::Text(ref t) if t == "trait test"));
    }
}
