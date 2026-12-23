use super::*;
use crate::query::completion_review::ReviewSeed;
use pretty_assertions::assert_eq;

fn read_response(id: &str) -> ScriptStreamResponse {
    let (event, tool) = tool_use_pair(/*index*/ 0, id, "read", json!({"path":"report.txt"}));
    ScriptStreamResponse {
        preamble: vec![event],
        content: vec![tool],
        metadata: Default::default(),
    }
}

fn answer(text: &str) -> ScriptStreamResponse {
    ScriptStreamResponse {
        preamble: vec![],
        content: vec![ResponseContent::Text(text.into())],
        metadata: Default::default(),
    }
}

fn thinking_only() -> ScriptStreamResponse {
    ScriptStreamResponse {
        preamble: vec![],
        content: vec![ResponseContent::ProviderReasoning {
            provider: "anthropic".into(),
            payload: json!({"type": "thinking", "thinking": "internal plan", "signature": "sig_plan"}),
        }],
        metadata: Default::default(),
    }
}

#[tokio::test]
async fn headless_final_reasoning_only_never_reports_a_completed_draft() {
    let mut fixtures = ScriptToolFixtures::new(
        Arc::new(display_content_tool()),
        leak_spec("read", "read tool").clone(),
        "Inspect the existing report",
    );
    let provider = ScriptStreamProvider::new(
        "review",
        vec![
            read_response("first-read"),
            answer("unverified draft"),
            read_response("second-read"),
            thinking_only(),
        ],
    );
    let events = Arc::new(Mutex::new(Vec::new()));
    let error = fixtures
        .query(
            provider.clone(),
            Some(recording_callback(&events)),
            TurnConfig::new(Model::default(), /*reasoning_effort_selection*/ None),
            QueryOptions {
                agent_identity: crate::AgentPromptIdentity::Headless,
                completion_review: Some("Inspect independently"),
                ..Default::default()
            },
        )
        .await
        .expect_err("reasoning is not a final answer");
    assert!(error.to_string().contains("without a visible final answer"));
    assert_eq!(provider.calls.load(Ordering::SeqCst), 4);
    assert!(
        !events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, QueryEvent::TurnComplete { .. }))
    );
}

#[tokio::test]
async fn headless_keeps_the_existing_thinking_only_retry() {
    let provider = ScriptStreamProvider::new(
        "thinking-only",
        vec![thinking_only(), answer("visible reply")],
    );
    let (mut session, registry, runtime) = empty_query_env("Hello");
    let model = Model {
        slug: "deepseek-v4-pro".into(),
        provider: devo_protocol::ProviderWireApi::AnthropicMessages,
        ..Model::default()
    };
    query(
        &mut session,
        &TurnConfig::new(model, /*reasoning_effort_selection*/ None),
        provider.clone(),
        registry,
        &runtime,
        /*on_event*/ None,
        QueryOptions {
            agent_identity: crate::AgentPromptIdentity::Headless,
            ..Default::default()
        },
    )
    .await
    .expect("provider-specific retry should produce the final answer");
    assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        session.messages.last(),
        Some(&Message::assistant_text("visible reply"))
    );
}

#[tokio::test]
async fn review_request_omits_draft_and_keeps_execution_history_intact() {
    let mut fixtures = ScriptToolFixtures::new(
        Arc::new(display_content_tool()),
        leak_spec("read", "read tool").clone(),
        "Inspect the existing report",
    );
    let provider = ScriptStreamProvider::new(
        "review",
        vec![
            read_response("first-read"),
            answer("biased draft"),
            answer("unsubstantiated confidence"),
            read_response("independent-read"),
            answer("checked report"),
        ],
    );
    fixtures
        .query(
            provider.clone(),
            /*callback*/ None,
            TurnConfig::new(Model::default(), /*reasoning_effort_selection*/ None),
            QueryOptions {
                agent_identity: crate::AgentPromptIdentity::Headless,
                completion_review: Some("Inspect independently"),
                ..Default::default()
            },
        )
        .await
        .expect("review should complete after one reminder");
    let sent: Vec<_> = provider
        .requests
        .lock()
        .unwrap()
        .iter()
        .map(|request| serde_json::to_string(&request.messages).unwrap())
        .collect();
    assert_eq!(sent.len(), 5);
    assert!(sent[1].contains("first-read"));
    assert!(sent[2].contains("Inspect the existing report"));
    assert!(sent[2].contains("Inspect independently"));
    assert!(!sent[2].contains("biased draft"));
    assert!(!sent[2].contains("first-read"));
    assert!(!sent[2].contains("canonical"));
    assert!(sent[3].contains("No independent check ran"));
    assert!(sent[4].contains("independent-read"));
    let transcript = &fixtures.session.messages;
    assert!(transcript.contains(&Message::assistant_text("biased draft")));
    assert_eq!(
        transcript.last(),
        Some(&Message::assistant_text("checked report"))
    );
}

#[tokio::test]
async fn unsupported_review_claim_stops_with_an_error_after_one_reminder() {
    let mut fixtures = ScriptToolFixtures::new(
        Arc::new(display_content_tool()),
        leak_spec("read", "read tool").clone(),
        "Inspect the existing report",
    );
    let provider = ScriptStreamProvider::new(
        "review",
        vec![
            read_response("first-read"),
            answer("done"),
            answer("checked"),
        ],
    );
    let error = fixtures
        .query(
            provider.clone(),
            /*callback*/ None,
            TurnConfig::new(Model::default(), /*reasoning_effort_selection*/ None),
            QueryOptions {
                agent_identity: crate::AgentPromptIdentity::Headless,
                completion_review: Some("Inspect independently"),
                ..Default::default()
            },
        )
        .await
        .expect_err("a repeated assertion must not count as an independent check");
    assert!(error.to_string().contains("verification incomplete"));
    assert_eq!(provider.calls.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn interactive_hosts_never_enter_the_headless_review() {
    let mut fixtures = ScriptToolFixtures::new(
        Arc::new(display_content_tool()),
        leak_spec("read", "read tool").clone(),
        "Inspect the existing report",
    );
    let provider =
        ScriptStreamProvider::new("interactive", vec![read_response("read"), answer("done")]);
    fixtures
        .query(
            provider.clone(),
            /*callback*/ None,
            TurnConfig::new(Model::default(), /*reasoning_effort_selection*/ None),
            QueryOptions {
                agent_identity: crate::AgentPromptIdentity::Root,
                completion_review: Some("Inspect independently"),
                ..Default::default()
            },
        )
        .await
        .expect("an interactive session should finish normally");
    assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
}

#[test]
fn prior_scope_and_denials_survive_projection_and_compaction() {
    let (mut session, _, _) = empty_query_env("Older transcript");
    let original = Message::user("Work only in this folder");
    session.set_prompt_messages(vec![original.clone()]);
    let seed = ReviewSeed::capture(&session, "Check independently");
    let denied = ContentBlock::ToolUse {
        id: "denied".into(),
        name: "write".into(),
        input: json!({"path":"archive.txt"}),
    };
    let refusal = ContentBlock::ToolResult {
        tool_use_id: "denied".into(),
        content: "User refused, leave the archive alone".into(),
        is_error: true,
    };
    session.push_message(Message {
        role: Role::Assistant,
        content: vec![
            ContentBlock::Reasoning {
                text: "private".into(),
            },
            ContentBlock::ToolUse {
                id: "ok".into(),
                name: "read".into(),
                input: json!({}),
            },
            denied.clone(),
        ],
    });
    session.push_message(Message {
        role: Role::User,
        content: vec![
            ContentBlock::ToolResult {
                tool_use_id: "ok".into(),
                content: "success".into(),
                is_error: false,
            },
            ContentBlock::Image {
                mime_type: "image/png".into(),
                data_base64: "cG5n".into(),
            },
            refusal.clone(),
        ],
    });
    let steering = Message::user("Do not publish");
    session.push_message(steering.clone());
    session.set_prompt_messages(vec![Message::user("Compacted summary")]);
    session.push_message(Message::assistant_text("First draft"));
    let transcript = session.messages.clone();
    seed.start(&mut session);
    let view = session.prompt_source_messages();
    assert_eq!(
        &view[..view.len() - 1],
        &[
            original,
            Message {
                role: Role::Assistant,
                content: vec![denied]
            },
            Message {
                role: Role::User,
                content: vec![refusal]
            },
            steering,
        ]
    );
    assert_eq!(&session.messages[..transcript.len()], transcript.as_slice());
    assert_eq!(view.last(), session.messages.last());
}
