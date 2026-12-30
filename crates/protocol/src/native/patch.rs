//! Tri-state patch field: `Missing | Null | Value(T)`.
//!
//! Public wire types never expose `Option<Option<T>>` for patches. A field
//! that is omitted from the JSON object means "leave unchanged", an explicit
//! `null` means "clear", and any other value means "set". Struct fields using
//! this type must be annotated with:
//!
//! ```rust,ignore
//! #[serde(default, skip_serializing_if = "PatchField::is_missing")]
//! pub title: PatchField<String>,
//! ```

use schemars::JsonSchema;
use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;
use serde::Serializer;

#[derive(Debug, Clone, PartialEq, Eq, Default, JsonSchema)]
#[serde(untagged)]
pub enum PatchField<T> {
    #[default]
    Missing,
    Null,
    Value(T),
}

impl<T> PatchField<T> {
    pub fn is_missing(&self) -> bool {
        matches!(self, Self::Missing)
    }
}

impl<T: Serialize> Serialize for PatchField<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            // Callers are expected to skip `Missing` via `skip_serializing_if`;
            // serializing it directly degrades to `null` rather than failing.
            Self::Missing | Self::Null => serializer.serialize_none(),
            Self::Value(value) => value.serialize(serializer),
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for PatchField<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // A present field is either `null` or a value; absence is handled by
        // `#[serde(default)]` on the containing struct field.
        Ok(Option::<T>::deserialize(deserializer)?.map_or(Self::Null, Self::Value))
    }
}
