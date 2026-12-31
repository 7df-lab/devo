use std::fmt;
use std::str::FromStr;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A normalized message role used by provider adapters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "lowercase")]
pub enum RequestRole {
    System,
    Developer,
    User,
    Assistant,
    Tool,
    Function,
}

impl RequestRole {
    /// Returns the stable wire label for this role.
    pub fn as_str(self) -> &'static str {
        match self {
            RequestRole::System => "system",
            RequestRole::Developer => "developer",
            RequestRole::User => "user",
            RequestRole::Assistant => "assistant",
            RequestRole::Tool => "tool",
            RequestRole::Function => "function",
        }
    }
}

impl fmt::Display for RequestRole {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for RequestRole {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let s = s.trim();
        if s.eq_ignore_ascii_case("system") {
            Ok(RequestRole::System)
        } else if s.eq_ignore_ascii_case("developer") {
            Ok(RequestRole::Developer)
        } else if s.eq_ignore_ascii_case("user") {
            Ok(RequestRole::User)
        } else if s.eq_ignore_ascii_case("assistant") {
            Ok(RequestRole::Assistant)
        } else if s.eq_ignore_ascii_case("tool") {
            Ok(RequestRole::Tool)
        } else if s.eq_ignore_ascii_case("function") {
            Ok(RequestRole::Function)
        } else {
            Err(format!("invalid request role: {}", s.to_ascii_lowercase()))
        }
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn request_roles_accept_case_and_whitespace_but_emit_canonical_names() {
        for (role, name) in [
            (RequestRole::System, "system"),
            (RequestRole::Developer, "developer"),
            (RequestRole::User, "user"),
            (RequestRole::Assistant, "assistant"),
            (RequestRole::Tool, "tool"),
            (RequestRole::Function, "function"),
        ] {
            let padded = format!(" {} ", name.to_ascii_uppercase());
            assert_eq!(name.parse::<RequestRole>(), Ok(role));
            assert_eq!(padded.parse::<RequestRole>(), Ok(role));
            assert_eq!(role.as_str(), name);
            assert_eq!(role.to_string(), name);
            assert_eq!(serde_json::to_value(role).unwrap(), serde_json::json!(name));
        }
    }

    #[test]
    fn request_role_error_keeps_normalized_value() {
        assert_eq!(
            "CUSTOM".parse::<RequestRole>(),
            Err("invalid request role: custom".to_string())
        );
    }
}
