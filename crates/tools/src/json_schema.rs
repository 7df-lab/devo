//! Minimal JSON Schema value model for tool specifications.
//!
//! Tool schemas are serialized into provider/runtime metadata, so this module
//! keeps the builder surface explicit and dependency-free instead of exposing a
//! general-purpose schema generator.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JsonSchemaPrimitiveType {
    String,
    Number,
    Boolean,
    Integer,
    Object,
    Array,
    Null,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonSchemaType {
    Single(JsonSchemaPrimitiveType),
    Multiple(Vec<JsonSchemaPrimitiveType>),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum AdditionalProperties {
    Bool(bool),
    Schema(Box<JsonSchema>),
}

impl From<bool> for AdditionalProperties {
    fn from(b: bool) -> Self {
        AdditionalProperties::Bool(b)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct JsonSchema {
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub schema_type: Option<JsonSchemaType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<JsonValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub items: Option<Box<JsonSchema>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub properties: Option<BTreeMap<String, JsonSchema>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additional_properties: Option<AdditionalProperties>,
}

impl JsonSchema {
    pub fn string(description: Option<&str>) -> Self {
        Self::primitive(JsonSchemaPrimitiveType::String, description)
    }

    pub fn boolean(description: Option<&str>) -> Self {
        Self::primitive(JsonSchemaPrimitiveType::Boolean, description)
    }

    pub fn integer(description: Option<&str>) -> Self {
        Self::primitive(JsonSchemaPrimitiveType::Integer, description)
    }

    pub fn number(description: Option<&str>) -> Self {
        Self::primitive(JsonSchemaPrimitiveType::Number, description)
    }

    fn primitive(schema_type: JsonSchemaPrimitiveType, description: Option<&str>) -> Self {
        JsonSchema {
            schema_type: Some(JsonSchemaType::Single(schema_type)),
            description: description.map(str::to_owned),
            ..Default::default()
        }
    }

    pub fn array(items: JsonSchema, description: Option<&str>) -> Self {
        JsonSchema {
            schema_type: Some(JsonSchemaType::Single(JsonSchemaPrimitiveType::Array)),
            description: description.map(str::to_owned),
            items: Some(Box::new(items)),
            ..Default::default()
        }
    }

    pub fn object(
        properties: BTreeMap<String, JsonSchema>,
        required: Option<Vec<String>>,
        additional_properties: Option<bool>,
    ) -> Self {
        JsonSchema {
            schema_type: Some(JsonSchemaType::Single(JsonSchemaPrimitiveType::Object)),
            properties: Some(properties),
            required,
            additional_properties: additional_properties.map(Into::into),
            ..Default::default()
        }
    }

    pub fn to_json_value(&self) -> JsonValue {
        serde_json::to_value(self).unwrap_or(JsonValue::Null)
    }
}

#[cfg(test)]
mod tests {
    use std::hint::black_box;
    use std::time::Instant;

    use super::*;

    use pretty_assertions::assert_eq;
    use serde_json::json;

    #[test]
    fn primitive_and_array_schemas_preserve_types_and_optional_descriptions() {
        for (kind, description, build) in [
            (
                "string",
                "a name",
                JsonSchema::string as fn(Option<&str>) -> JsonSchema,
            ),
            ("boolean", "flag", JsonSchema::boolean),
            ("integer", "count", JsonSchema::integer),
            ("number", "price", JsonSchema::number),
        ] {
            for description in [None, Some(description)] {
                let mut wire = json!({"type": kind});
                if let Some(text) = description {
                    wire["description"] = json!(text);
                }
                let schema = build(description);
                assert_eq!(schema.to_json_value(), wire);
                assert_eq!(schema, serde_json::from_value(wire.clone()).unwrap());
                let array = JsonSchema::array(schema, Some("list"));
                assert_eq!(
                    array.to_json_value(),
                    json!({"type":"array","description":"list","items":wire})
                );
            }
        }
    }

    #[test]
    fn object_schemas_preserve_nested_fields_and_distinguish_omitted_flags() {
        for extra in [None, Some(false), Some(true)] {
            for description in ["name", "The name"] {
                let schema = JsonSchema::object(
                    BTreeMap::from([
                        ("name".into(), JsonSchema::string(Some(description))),
                        ("count".into(), JsonSchema::integer(/*description*/ None)),
                    ]),
                    Some(vec!["name".into()]),
                    extra,
                );
                let mut expected = json!({
                    "type":"object", "required":["name"],
                    "properties":{"name":{"type":"string","description":description},"count":{"type":"integer"}}
                });
                if let Some(value) = extra {
                    expected["additionalProperties"] = json!(value);
                }
                assert_eq!(schema.to_json_value(), expected);
                assert_eq!(schema, serde_json::from_value(expected).unwrap());
            }
        }
    }

    #[test]
    fn default_schema_is_empty() {
        let s = JsonSchema::default();
        let json = s.to_json_value();
        assert_eq!(json, serde_json::json!({}));
    }

    fn large_nested_schema() -> JsonSchema {
        let leaf = JsonSchema::object(
            BTreeMap::from([
                (
                    "query".into(),
                    JsonSchema::string(Some("Search query text.")),
                ),
                (
                    "limit".into(),
                    JsonSchema::integer(Some("Maximum number of entries.")),
                ),
                (
                    "include_hidden".into(),
                    JsonSchema::boolean(Some("Whether hidden entries are included.")),
                ),
            ]),
            Some(vec!["query".into()]),
            Some(false),
        );
        JsonSchema::object(
            BTreeMap::from([
                ("request".into(), leaf.clone()),
                (
                    "filters".into(),
                    JsonSchema::array(leaf.clone(), Some("Filter objects.")),
                ),
                ("metadata".into(), leaf),
            ]),
            Some(vec!["request".into(), "filters".into()]),
            Some(false),
        )
    }

    #[test]
    #[ignore]
    fn bench_json_schema_to_json_value_large_schema() {
        let schema = large_nested_schema();
        let started = Instant::now();
        let mut total_properties = 0;

        for _ in 0..20_000 {
            let value = black_box(schema.to_json_value());
            total_properties += value["properties"]
                .as_object()
                .map_or(0, serde_json::Map::len);
        }

        let elapsed = started.elapsed();
        assert_eq!(total_properties, 60_000);
        println!(
            "json_schema_to_json_value_large_schema iterations=20000 elapsed_ms={} per_call_us={:.2}",
            elapsed.as_secs_f64() * 1_000.0,
            elapsed.as_secs_f64() * 1_000_000.0 / 20_000.0
        );
    }
}
