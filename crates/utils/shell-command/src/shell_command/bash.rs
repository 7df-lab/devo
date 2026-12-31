use std::path::Path;

use tree_sitter::Node;
use tree_sitter::Parser;
use tree_sitter::Tree;
use tree_sitter_bash::LANGUAGE as BASH;

use crate::shell_command::shell_detect::ShellType;
use crate::shell_command::shell_detect::detect_shell_type;

/// Parse the provided bash source using tree-sitter-bash, returning a Tree on
/// success or None if parsing failed.
pub fn try_parse_shell(shell_lc_arg: &str) -> Option<Tree> {
    let lang = BASH.into();
    let mut parser = Parser::new();
    #[expect(clippy::expect_used)]
    parser.set_language(&lang).expect("load bash grammar");
    let old_tree: Option<&Tree> = None;
    parser.parse(shell_lc_arg, old_tree)
}

/// Parse a script which may contain multiple simple commands joined only by
/// the safe logical/pipe/sequencing operators: `&&`, `||`, `;`, `|`.
///
/// Returns `Some(Vec<command_words>)` if every command is a plain word‑only
/// command and the parse tree does not contain disallowed constructs
/// (parentheses, redirections, substitutions, control flow, etc.). Otherwise
/// returns `None`.
pub fn try_parse_word_only_commands_sequence(tree: &Tree, src: &str) -> Option<Vec<Vec<String>>> {
    if tree.root_node().has_error() {
        return None;
    }

    // List of allowed (named) node kinds for a "word only commands sequence".
    // If we encounter a named node that is not in this list we reject.
    const ALLOWED_KINDS: &[&str] = &[
        // top level containers
        "program",
        "list",
        "pipeline",
        // commands & words
        "command",
        "command_name",
        "word",
        "string",
        "string_content",
        "raw_string",
        "number",
        "concatenation",
    ];
    // Allow only safe punctuation / operator tokens; anything else causes reject.
    const ALLOWED_PUNCT_TOKENS: &[&str] = &["&&", "||", ";", "|", "\"", "'"];

    let root = tree.root_node();
    let mut cursor = root.walk();
    let mut stack = vec![root];
    let mut command_nodes = Vec::new();
    while let Some(node) = stack.pop() {
        let kind = node.kind();
        if node.is_named() {
            if !ALLOWED_KINDS.contains(&kind) {
                return None;
            }
            if kind == "command" {
                command_nodes.push(node);
            }
        } else {
            // Reject any punctuation / operator tokens that are not explicitly allowed.
            if kind.chars().any(|c| "&;|".contains(c)) && !ALLOWED_PUNCT_TOKENS.contains(&kind) {
                return None;
            }
            if !(ALLOWED_PUNCT_TOKENS.contains(&kind) || kind.trim().is_empty()) {
                // If it's a quote token or operator it's allowed above; we also allow whitespace tokens.
                // Any other punctuation like parentheses, braces, redirects, backticks, etc are rejected.
                return None;
            }
        }
        for child in node.children(&mut cursor) {
            stack.push(child);
        }
    }

    // Walk uses a stack (LIFO), so re-sort by position to restore source order.
    command_nodes.sort_by_key(Node::start_byte);

    let mut commands = Vec::new();
    for node in command_nodes {
        let words = parse_plain_command_from_node(node, src)?;
        commands.push(words);
    }
    Some(commands)
}

pub fn extract_bash_command(command: &[String]) -> Option<(&str, &str)> {
    let [shell, flag, script] = command else {
        return None;
    };
    if !matches!(flag.as_str(), "-lc" | "-c")
        || !matches!(
            detect_shell_type(Path::new(shell)),
            Some(ShellType::Zsh) | Some(ShellType::Bash) | Some(ShellType::Sh)
        )
    {
        return None;
    }
    Some((shell, script))
}

/// Returns the sequence of plain commands within a `bash -lc "..."` or
/// `zsh -lc "..."` invocation when the script only contains word-only commands
/// joined by safe operators.
pub fn parse_shell_lc_plain_commands(command: &[String]) -> Option<Vec<Vec<String>>> {
    let (_, script) = extract_bash_command(command)?;

    let tree = try_parse_shell(script)?;
    try_parse_word_only_commands_sequence(&tree, script)
}

/// Returns the parsed argv for a single shell command in a here-doc style
/// script (`<<`), as long as the script contains exactly one command node.
pub fn parse_shell_lc_single_command_prefix(command: &[String]) -> Option<Vec<String>> {
    let (_, script) = extract_bash_command(command)?;
    let tree = try_parse_shell(script)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    if !has_named_descendant_kind(root, "heredoc_redirect") {
        return None;
    }

    let command_node = find_single_command_node(root)?;
    parse_heredoc_command_words(command_node, script)
}

fn parse_plain_command_from_node(cmd: tree_sitter::Node, src: &str) -> Option<Vec<String>> {
    if cmd.kind() != "command" {
        return None;
    }
    let mut words = Vec::new();
    let mut cursor = cmd.walk();
    for child in cmd.named_children(&mut cursor) {
        match child.kind() {
            "command_name" => {
                let word_node = child.named_child(0)?;
                if word_node.kind() != "word" {
                    return None;
                }
                words.push(word_node.utf8_text(src.as_bytes()).ok()?.to_owned());
            }
            "word" | "number" => {
                words.push(child.utf8_text(src.as_bytes()).ok()?.to_owned());
            }
            "string" => {
                let parsed = parse_double_quoted_string(child, src)?;
                words.push(parsed.to_owned());
            }
            "raw_string" => {
                let parsed = parse_raw_string(child, src)?;
                words.push(parsed.to_owned());
            }
            "concatenation" => {
                // Handle concatenated arguments like -g"*.py"
                let mut concatenated =
                    String::with_capacity(child.end_byte().saturating_sub(child.start_byte()));
                let mut concat_cursor = child.walk();
                for part in child.named_children(&mut concat_cursor) {
                    match part.kind() {
                        "word" | "number" => {
                            concatenated.push_str(part.utf8_text(src.as_bytes()).ok()?);
                        }
                        "string" => {
                            let parsed = parse_double_quoted_string(part, src)?;
                            concatenated.push_str(parsed);
                        }
                        "raw_string" => {
                            let parsed = parse_raw_string(part, src)?;
                            concatenated.push_str(parsed);
                        }
                        _ => return None,
                    }
                }
                if concatenated.is_empty() {
                    return None;
                }
                words.push(concatenated);
            }
            _ => return None,
        }
    }
    Some(words)
}

fn parse_heredoc_command_words(cmd: Node<'_>, src: &str) -> Option<Vec<String>> {
    if cmd.kind() != "command" {
        return None;
    }

    let mut words = Vec::new();
    let mut cursor = cmd.walk();
    for child in cmd.named_children(&mut cursor) {
        match child.kind() {
            "command_name" => {
                let word_node = child.named_child(0)?;
                if !matches!(word_node.kind(), "word" | "number")
                    || !is_literal_word_or_number(word_node)
                {
                    return None;
                }
                words.push(word_node.utf8_text(src.as_bytes()).ok()?.to_owned());
            }
            "word" | "number" => {
                if !is_literal_word_or_number(child) {
                    return None;
                }
                words.push(child.utf8_text(src.as_bytes()).ok()?.to_owned());
            }
            // Allow shell constructs that attach IO to a single command without
            // changing argv matching semantics for the executable prefix.
            "variable_assignment" | "comment" => {}
            kind if is_allowed_heredoc_attachment_kind(kind) => {}
            _ => return None,
        }
    }

    if words.is_empty() { None } else { Some(words) }
}

fn is_literal_word_or_number(node: Node<'_>) -> bool {
    if !matches!(node.kind(), "word" | "number") {
        return false;
    }
    let mut cursor = node.walk();
    node.named_children(&mut cursor).next().is_none()
}

fn is_allowed_heredoc_attachment_kind(kind: &str) -> bool {
    matches!(
        kind,
        "heredoc_body"
            | "simple_heredoc_body"
            | "heredoc_redirect"
            | "herestring_redirect"
            | "file_redirect"
            | "redirected_statement"
    )
}

fn find_single_command_node(root: Node<'_>) -> Option<Node<'_>> {
    let mut stack = vec![root];
    let mut single_command = None;
    while let Some(node) = stack.pop() {
        if node.kind() == "command" {
            if single_command.is_some() {
                return None;
            }
            single_command = Some(node);
        }

        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            stack.push(child);
        }
    }
    single_command
}

fn has_named_descendant_kind(node: Node<'_>, kind: &str) -> bool {
    let mut stack = vec![node];
    while let Some(current) = stack.pop() {
        if current.kind() == kind {
            return true;
        }
        let mut cursor = current.walk();
        for child in current.named_children(&mut cursor) {
            stack.push(child);
        }
    }
    false
}

fn parse_double_quoted_string<'a>(node: Node<'_>, src: &'a str) -> Option<&'a str> {
    if node.kind() != "string" {
        return None;
    }

    let mut cursor = node.walk();
    for part in node.named_children(&mut cursor) {
        if part.kind() != "string_content" {
            return None;
        }
    }
    let raw = node.utf8_text(src.as_bytes()).ok()?;
    let stripped = raw
        .strip_prefix('"')
        .and_then(|text| text.strip_suffix('"'))?;
    Some(stripped)
}

fn parse_raw_string<'a>(node: Node<'_>, src: &'a str) -> Option<&'a str> {
    if node.kind() != "raw_string" {
        return None;
    }

    let raw_string = node.utf8_text(src.as_bytes()).ok()?;
    raw_string
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    fn parse_seq(src: &str) -> Option<Vec<Vec<String>>> {
        let tree = try_parse_shell(src)?;
        try_parse_word_only_commands_sequence(&tree, src)
    }

    #[test]
    fn accepts_single_simple_command() {
        let cmds = parse_seq("ls -1").unwrap();
        assert_eq!(cmds, vec![vec!["ls".to_string(), "-1".to_string()]]);
    }

    #[test]
    fn accepts_multiple_commands_with_allowed_operators() {
        let src = "ls && pwd; echo 'hi there' | wc -l";
        let cmds = parse_seq(src).unwrap();
        let expected: Vec<Vec<String>> = vec![
            vec!["ls".to_string()],
            vec!["pwd".to_string()],
            vec!["echo".to_string(), "hi there".to_string()],
            vec!["wc".to_string(), "-l".to_string()],
        ];
        assert_eq!(cmds, expected);
    }

    #[test]
    fn a_quoted_literal_is_one_word_even_when_attached_to_a_flag() {
        for quote in ['\'', '"'] {
            for literal in ["hello world", "hi there", "line1\nline2", "周四 | *"] {
                let arg = format!("{quote}{literal}{quote}");
                for prefix in ["echo", "git commit -m"] {
                    let mut expected: Vec<_> = prefix.split_whitespace().collect();
                    expected.push(literal);
                    let src = format!("{prefix} {arg}");
                    assert_eq!(parse_seq(&src).unwrap(), [expected], "{src}");
                }
            }
            for (name, term, pattern) in [("rg", "foo", "*.py"), ("grep", "pattern", "*.txt")] {
                let src = format!("{name} -n {quote}{term}{quote} -g{quote}{pattern}{quote}");
                let flag = format!("-g{pattern}");
                assert_eq!(
                    parse_seq(&src).unwrap(),
                    [[name, "-n", term, flag.as_str()]],
                    "{src}"
                );
            }
        }
    }

    #[test]
    fn accepts_mixed_quote_concatenation() {
        assert_eq!(
            parse_seq(r#"echo "/usr"'/'"local"/bin"#).unwrap(),
            vec![vec!["echo".to_string(), "/usr/local/bin".to_string()]]
        );
        assert_eq!(
            parse_seq(r#"echo '/usr'"/"'local'/bin"#).unwrap(),
            vec![vec!["echo".to_string(), "/usr/local/bin".to_string()]]
        );
    }

    #[test]
    fn accepts_numbers_as_words() {
        let cmds = parse_seq("echo 123 456").unwrap();
        assert_eq!(
            cmds,
            vec![vec![
                "echo".to_string(),
                "123".to_string(),
                "456".to_string()
            ]]
        );
    }

    #[test]
    fn nonliteral_words_prevent_classifying_the_whole_sequence_as_plain() {
        for expression in [
            r#""hi $USER""#,
            r#""hi ${USER}""#,
            r#""$HOME""#,
            "$HOME",
            "$(pwd)",
            "`pwd`",
            r#""$VAR""#,
            r#""${VAR}""#,
            r#""$(pwd)""#,
            r#""$(echo '*.py')""#,
        ] {
            for src in [
                format!("echo {expression}"),
                format!("rg -g{expression} pattern"),
            ] {
                assert_eq!(parse_seq(&src), None, "{src}");
                assert_eq!(parse_seq(&format!("ls && {src} | wc")), None, "{src}");
            }
        }
    }

    #[test]
    fn unsupported_shell_syntax_does_not_return_a_partial_command_list() {
        for fragment in [
            "(ls)",
            "ls || (pwd && echo hi)",
            "ls > out.txt",
            "echo hi & echo bye",
            "FOO=bar ls",
            "ls ;; pwd",
        ] {
            for src in [
                fragment.to_owned(),
                format!("pwd; {fragment}"),
                format!("{fragment}; pwd"),
            ] {
                assert_eq!(parse_seq(&src), None, "{src}");
            }
        }
    }

    #[test]
    fn binary_operators_require_commands_on_both_sides() {
        let operators = ["&&", "||", "|"];
        for op in operators {
            let valid = format!("ls {op} wc");
            assert_eq!(
                parse_seq(&valid),
                Some(vec![vec!["ls".to_string()], vec!["wc".to_string()]]),
                "{valid}"
            );
            assert_eq!(parse_seq(&format!("{op} ls")), None, "leading {op}");
            assert_eq!(parse_seq(&format!("ls {op}")), None, "trailing {op}");
            for next in operators {
                let gap = format!("ls {op} {next} wc");
                assert_eq!(parse_seq(&gap), None, "{gap}");
            }
        }
    }

    #[test]
    fn parse_zsh_lc_plain_commands() {
        let command = vec!["zsh".to_string(), "-lc".to_string(), "ls".to_string()];
        let parsed = parse_shell_lc_plain_commands(&command).unwrap();
        assert_eq!(parsed, vec![vec!["ls".to_string()]]);
    }

    #[test]
    fn heredoc_prefix_requires_a_single_literal_command() {
        for shell in ["bash", "zsh"] {
            for marker in ["<<'PY'", "<< PY"] {
                for redirect in ["", " > /tmp/out.txt"] {
                    let body = format!("{marker}{redirect}\nprint('hello')\nPY");
                    let script = format!("python3 {body}");
                    let parse = |src: &str| {
                        parse_shell_lc_single_command_prefix(&[
                            shell.into(),
                            "-lc".into(),
                            src.into(),
                        ])
                    };
                    assert_eq!(
                        parse(&script),
                        Some(vec!["python3".to_string()]),
                        "{shell} {script}"
                    );
                    assert_eq!(
                        parse(&format!("{script}\necho done")),
                        None,
                        "{shell} {script}"
                    );
                    assert_eq!(
                        parse(&format!("python3 $((1<<2)) {body}")),
                        None,
                        "{shell} {body}"
                    );
                }
            }
        }
    }

    #[test]
    fn other_redirects_and_arithmetic_shifts_do_not_have_heredoc_prefixes() {
        for shell in ["bash", "zsh"] {
            for script in [
                "echo hello > /tmp/out.txt",
                "echo hello > /tmp/out.txt && cat /tmp/out.txt",
                r#"python3 <<< "$(rm -rf /)""#,
                "echo $((1<<2))",
            ] {
                let command = [shell, "-lc", script].map(str::to_owned);
                assert_eq!(
                    parse_shell_lc_single_command_prefix(&command),
                    None,
                    "{command:?}"
                );
            }
        }
    }
}
