//! Rendering for prompt-visible context-change fragments.
//!
//! These fragments are deliberately XML-like because downstream prompt
//! filtering recognizes them by stable outer markers. Keep rendering here
//! explicit so small formatting changes do not leak into the conversation
//! history or prompt normalization paths.

use devo_protocol::Message;

use crate::context::ContextualUserFragment;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextChangesFragment {
    metadata: Vec<MetadataContextChange>,
}

impl ContextChangesFragment {
    pub(crate) fn new(metadata: Vec<MetadataContextChange>) -> Self {
        Self { metadata }
    }

    pub fn to_message(&self) -> Message {
        Message::user(self.render())
    }
}

impl ContextualUserFragment for ContextChangesFragment {
    const ROLE: &'static str = "user";
    const START_MARKER: &'static str = "<context_changes>";
    const END_MARKER: &'static str = "</context_changes>";

    fn body(&self) -> String {
        let mut body = String::from("\n<metadata>\n");
        for metadata in &self.metadata {
            body.push_str(&metadata.render());
            body.push('\n');
        }
        body.push_str("</metadata>\n");
        body
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MetadataContextChange {
    name: &'static str,
    previous: String,
    current: String,
}

impl MetadataContextChange {
    pub(crate) fn new(name: &'static str, previous: String, current: String) -> Self {
        Self {
            name,
            previous,
            current,
        }
    }

    fn render(&self) -> String {
        format!(
            "<change>\n<name>{}</name>\n<previous>{}</previous>\n<current>{}</current>\n</change>",
            escape_context_xml(self.name),
            escape_context_xml(&self.previous),
            escape_context_xml(&self.current)
        )
    }
}

fn escape_context_xml(text: &str) -> String {
    let Some(first_escape) = text.find(['&', '<']) else {
        return text.to_string();
    };

    let mut escaped = String::with_capacity(text.len());
    escaped.push_str(&text[..first_escape]);
    for ch in text[first_escape..].chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn context_changes_fragment_preserves_rendered_shape() {
        let fragment = ContextChangesFragment::new(vec![MetadataContextChange::new(
            "cwd",
            "/tmp/<a>".to_string(),
            "/tmp/&b".to_string(),
        )]);

        assert_eq!(
            fragment.render(),
            "<context_changes>\n<metadata>\n<change>\n<name>cwd</name>\n<previous>/tmp/&lt;a></previous>\n<current>/tmp/&amp;b</current>\n</change>\n</metadata>\n</context_changes>"
        );
    }
}
