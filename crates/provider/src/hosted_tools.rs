//! Provider-specific serialization for hosted tools.
//!
//! The protocol exposes provider-neutral `HostedToolDefinition` values, but
//! each provider family wires them differently: OpenAI Responses appends them
//! to `tools`, OpenAI Chat Completions uses top-level option objects, and
//! Anthropic requires versioned server-tool type names. Keep those mappings
//! here so adapter code does not duplicate wire-format conditionals.

use devo_protocol::HostedToolDefinition;
use devo_protocol::HostedWebFetchTool;
use devo_protocol::HostedWebSearchTool;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;

const DEFAULT_ANTHROPIC_WEB_SEARCH_TOOL_TYPE: &str = "web_search_20260209";
const DEFAULT_ANTHROPIC_WEB_FETCH_TOOL_TYPE: &str = "web_fetch_20260209";

pub(crate) fn append_openai_responses_hosted_tools(
    root: &mut Value,
    hosted_tools: &[HostedToolDefinition],
) {
    append_rendered_tools(root, hosted_tools, |hosted_tool| match hosted_tool {
        HostedToolDefinition::WebSearch(options) => openai_web_search(options),
        HostedToolDefinition::WebFetch(options) => openai_web_fetch(options),
    });
}

pub(crate) fn apply_openai_chat_completions_hosted_tools(
    root: &mut Value,
    hosted_tools: &[HostedToolDefinition],
) {
    for hosted_tool in hosted_tools {
        match hosted_tool {
            HostedToolDefinition::WebSearch(options) => {
                let mut value = Map::new();
                append_web_search_common_options(&mut value, options);
                root["web_search_options"] = Value::Object(value);
            }
            HostedToolDefinition::WebFetch(options) => {
                root["web_fetch_options"] = openai_web_fetch_options(options);
            }
        }
    }
}

pub(crate) fn append_anthropic_hosted_tools(
    root: &mut Value,
    hosted_tools: &[HostedToolDefinition],
) {
    append_rendered_tools(root, hosted_tools, |hosted_tool| match hosted_tool {
        HostedToolDefinition::WebSearch(options) => anthropic_web_search(options),
        HostedToolDefinition::WebFetch(options) => anthropic_web_fetch(options),
    });
}

fn openai_web_search(options: &HostedWebSearchTool) -> Value {
    let mut value = Map::from_iter([("type".to_string(), json!("web_search"))]);
    append_web_search_common_options(&mut value, options);
    Value::Object(value)
}

fn openai_web_fetch(options: &HostedWebFetchTool) -> Value {
    let mut value = Map::from_iter([("type".to_string(), json!("web_fetch"))]);
    append_web_fetch_common_options(&mut value, options);
    Value::Object(value)
}

fn openai_web_fetch_options(options: &HostedWebFetchTool) -> Value {
    let mut value = Map::new();
    append_web_fetch_common_options(&mut value, options);
    Value::Object(value)
}

fn anthropic_web_search(options: &HostedWebSearchTool) -> Value {
    let tool_type = options
        .anthropic_tool_type
        .as_deref()
        .unwrap_or(DEFAULT_ANTHROPIC_WEB_SEARCH_TOOL_TYPE);
    let mut value = Map::from_iter([
        ("type".to_string(), json!(tool_type)),
        ("name".to_string(), json!("web_search")),
    ]);
    if let Some(max_uses) = options.max_uses {
        value.insert("max_uses".to_string(), json!(max_uses));
    }
    Value::Object(value)
}

fn anthropic_web_fetch(options: &HostedWebFetchTool) -> Value {
    let tool_type = options
        .anthropic_tool_type
        .as_deref()
        .unwrap_or(DEFAULT_ANTHROPIC_WEB_FETCH_TOOL_TYPE);
    let mut value = Map::from_iter([
        ("type".to_string(), json!(tool_type)),
        ("name".to_string(), json!("web_fetch")),
    ]);
    append_web_fetch_common_options(&mut value, options);
    if let Some(enabled) = options.citations {
        value.insert("citations".to_string(), json!({ "enabled": enabled }));
    }
    Value::Object(value)
}

fn append_web_search_common_options(value: &mut Map<String, Value>, options: &HostedWebSearchTool) {
    if let Some(search_context_size) = &options.search_context_size {
        value.insert(
            "search_context_size".to_string(),
            json!(search_context_size),
        );
    }
}

fn append_web_fetch_common_options(value: &mut Map<String, Value>, options: &HostedWebFetchTool) {
    if let Some(max_uses) = options.max_uses {
        value.insert("max_uses".to_string(), json!(max_uses));
    }
    if !options.allowed_domains.is_empty() {
        value.insert(
            "allowed_domains".to_string(),
            json!(options.allowed_domains),
        );
    }
    if !options.blocked_domains.is_empty() {
        value.insert(
            "blocked_domains".to_string(),
            json!(options.blocked_domains),
        );
    }
    if let Some(citations) = options.citations {
        value.insert("citations".to_string(), json!(citations));
    }
    if let Some(max_content_tokens) = options.max_content_tokens {
        value.insert("max_content_tokens".to_string(), json!(max_content_tokens));
    }
}

fn append_rendered_tools<F>(root: &mut Value, hosted_tools: &[HostedToolDefinition], mut render: F)
where
    F: FnMut(&HostedToolDefinition) -> Value,
{
    if hosted_tools.is_empty() {
        return;
    }
    match root.get_mut("tools").and_then(Value::as_array_mut) {
        Some(tools) => {
            tools.reserve(hosted_tools.len());
            for hosted_tool in hosted_tools {
                tools.push(render(hosted_tool));
            }
        }
        None => {
            let mut tools = Vec::with_capacity(hosted_tools.len());
            for hosted_tool in hosted_tools {
                tools.push(render(hosted_tool));
            }
            root["tools"] = Value::Array(tools);
        }
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use serde_json::json;

    use super::*;

    fn web_tools() -> [HostedToolDefinition; 2] {
        [
            HostedToolDefinition::WebSearch(HostedWebSearchTool::new()),
            HostedToolDefinition::WebFetch(HostedWebFetchTool {
                allowed_domains: vec!["docs.example".to_string()],
                citations: Some(true),
                ..HostedWebFetchTool::new()
            }),
        ]
    }

    fn assert_appends(
        render: fn(&mut Value, &[HostedToolDefinition]),
        search: Value,
        fetch: Value,
    ) {
        let mut tools = web_tools();
        for mut root in [json!({}), json!({"tools": []})] {
            render(&mut root, &tools[..1]);
            assert_eq!(root, json!({"tools":[search]}));
        }
        let mut root = json!({});
        render(&mut root, &tools[1..]);
        assert_eq!(root, json!({"tools":[fetch]}));

        let local = json!({"type":"function","name":"read"});
        let mut root = json!({"tools":[local]});
        tools.reverse();
        render(&mut root, &tools);
        assert_eq!(root, json!({"tools":[local, fetch, search]}));
    }

    #[test]
    fn responses_appends_search_and_fetch_after_local_tools() {
        assert_appends(
            append_openai_responses_hosted_tools,
            json!({"type":"web_search"}),
            json!({"type":"web_fetch","allowed_domains":["docs.example"],"citations":true}),
        );
    }

    #[test]
    fn anthropic_appends_versioned_tools_with_nested_citations() {
        assert_appends(
            append_anthropic_hosted_tools,
            json!({"type":"web_search_20260209","name":"web_search"}),
            json!({"type":"web_fetch_20260209","name":"web_fetch",
                "allowed_domains":["docs.example"],"citations":{"enabled":true}}),
        );
    }

    #[test]
    fn chat_adds_options_without_changing_the_model_or_creating_tools() {
        let tools = web_tools();
        let mut root = json!({"model":"vendor/search-capable-model"});
        apply_openai_chat_completions_hosted_tools(&mut root, &tools[..1]);
        assert_eq!(
            root,
            json!({"model":"vendor/search-capable-model","web_search_options":{}})
        );
        let mut fetch = json!({});
        apply_openai_chat_completions_hosted_tools(&mut fetch, &tools[1..]);
        assert_eq!(
            fetch,
            json!({"web_fetch_options":{"allowed_domains":["docs.example"],"citations":true}})
        );
        apply_openai_chat_completions_hosted_tools(&mut root, &tools[1..]);
        assert_eq!(
            root,
            json!({"model":"vendor/search-capable-model","web_search_options":{},
            "web_fetch_options":{"allowed_domains":["docs.example"],"citations":true}})
        );
    }
}
