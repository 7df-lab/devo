//! Verify normalization through the real HTTP/SSE provider adapters.

use std::sync::{Arc, Mutex};

use devo_protocol::native::usage::UsageField;
use devo_protocol::{ModelProfileKey, ModelRequest, StreamEvent, Usage};
use devo_provider::ModelProviderSDK;
use devo_provider::anthropic::AnthropicProvider;
use devo_provider::google::GoogleGenerativeAiProvider;
use devo_provider::openai::{OpenAIProvider, OpenAIResponsesProvider};
use futures::StreamExt;
use pretty_assertions::assert_eq;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Clone, Copy, Debug)]
enum Family {
    Chat,
    Responses,
    Anthropic,
    Google,
}

#[derive(Clone, Copy, Debug)]
enum Mode {
    Completion,
    Stream,
}

impl Family {
    fn provider(self, url: String) -> Box<dyn ModelProviderSDK> {
        match self {
            Self::Chat => Box::new(OpenAIProvider::new(url)),
            Self::Responses => Box::new(OpenAIResponsesProvider::new(url)),
            Self::Anthropic => Box::new(AnthropicProvider::new(url)),
            Self::Google => Box::new(GoogleGenerativeAiProvider::new(url, "test-key")),
        }
    }

    fn zero(self) -> Value {
        match self {
            Self::Chat => json!({"prompt_tokens": 0, "completion_tokens": 0}),
            Self::Responses | Self::Anthropic => json!({"input_tokens": 0, "output_tokens": 0}),
            Self::Google => json!({"promptTokenCount": 0, "candidatesTokenCount": 0}),
        }
    }

    fn response(self, usage: Option<Value>) -> Value {
        let mut response = match self {
            Self::Chat => json!({"id": "chat", "choices": []}),
            Self::Responses => json!({"id": "response", "status": "completed", "output": []}),
            Self::Anthropic => json!({"id": "message", "content": [], "stop_reason": "end_turn"}),
            Self::Google => json!({"responseId": "google", "candidates": []}),
        };
        if let Some(usage) = usage {
            let field = match self {
                Self::Google => "usageMetadata",
                Self::Chat | Self::Responses | Self::Anthropic => "usage",
            };
            response[field] = usage;
        }
        response
    }

    fn body(self, mode: Mode, usage: Option<Value>) -> (String, &'static str) {
        let response = self.response(usage);
        match (self, mode) {
            (Self::Google, _) | (Self::Chat | Self::Anthropic, Mode::Completion) => {
                (response.to_string(), "application/json")
            }
            (Self::Chat, Mode::Stream) => (
                format!("data: {response}\n\ndata: [DONE]\n\n"),
                "text/event-stream",
            ),
            (Self::Responses, _) => (
                format!(
                    "event: response.completed\ndata: {}\n\n",
                    json!({"response": response})
                ),
                "text/event-stream",
            ),
            (Self::Anthropic, Mode::Stream) => (
                format!(
                    "event: message_start\ndata: {}\n\nevent: message_delta\ndata: {}\n\nevent: message_stop\ndata: {{}}\n\n",
                    json!({"message": response}),
                    json!({"usage": response.get("usage")})
                ),
                "text/event-stream",
            ),
        }
    }
}

// Independent expected coverage when exactly the two primary counters were sent.
fn primary_usage(input_tokens: usize, output_tokens: usize) -> Usage {
    Usage {
        input_tokens,
        output_tokens,
        reported: true,
        unreported_fields: Some(vec![
            UsageField::ReasoningTokens,
            UsageField::CacheReadInputTokens,
            UsageField::CacheCreationInputTokens,
        ]),
        ..Usage::default()
    }
}

// Successful streams have one terminal event. Keep deltas separate from its snapshot.
async fn stream_usage(
    provider: &dyn ModelProviderSDK,
    request: ModelRequest,
) -> (Vec<Usage>, Usage) {
    let mut stream = provider.completion_stream(request).await.expect("stream");
    let mut samples = Vec::new();
    while let Some(event) = stream.next().await {
        match event.expect("stream event") {
            StreamEvent::UsageDelta(usage) => samples.push(usage),
            StreamEvent::MessageDone { response } => {
                assert!(stream.next().await.is_none(), "events after MessageDone");
                return (samples, response.usage);
            }
            _ => {}
        }
    }
    panic!("stream ended before MessageDone")
}

#[tokio::test]
async fn all_providers_distinguish_missing_placeholders_and_reported_zero() {
    for family in [
        Family::Chat,
        Family::Responses,
        Family::Anthropic,
        Family::Google,
    ] {
        for mode in [Mode::Completion, Mode::Stream] {
            for usage in [
                None,
                Some(Value::Null),
                Some(json!({})),
                Some(json!({"service_tier": "default"})),
                Some(family.zero()),
            ] {
                let expected = if usage.as_ref() == Some(&family.zero()) {
                    primary_usage(/*input_tokens*/ 0, /*output_tokens*/ 0)
                } else {
                    Usage::default()
                };
                let (body, content_type) = family.body(mode, usage.clone());
                let (url, server) = serve(body, content_type).await;
                let provider = family.provider(url);
                let actual = match mode {
                    Mode::Completion => provider.completion(request()).await.unwrap().usage,
                    Mode::Stream => {
                        let (samples, done) = stream_usage(provider.as_ref(), request()).await;
                        let terminal = Usage {
                            terminal_sample: true,
                            ..expected.clone()
                        };
                        let deltas = match (expected.reported, family) {
                            (false, _) | (true, Family::Responses) => Vec::new(),
                            (true, Family::Anthropic) => vec![expected.clone(), terminal],
                            (true, Family::Chat) => vec![terminal],
                            (true, Family::Google) => vec![expected.clone()],
                        };
                        assert_eq!(samples, deltas, "{family:?}: {usage:?}");
                        done
                    }
                };
                assert_eq!(actual, expected, "{family:?} {mode:?}: {usage:?}");
                server.await.expect("server task");
            }
        }
    }
}

#[tokio::test]
async fn streaming_placeholders_do_not_erase_a_reported_sample() {
    for family in [Family::Chat, Family::Responses, Family::Anthropic] {
        let reported = match family {
            Family::Chat => json!({"prompt_tokens": 7, "completion_tokens": 2}),
            _ => json!({"input_tokens": 7, "output_tokens": 2}),
        };
        let body = match family {
            Family::Chat => format!(
                "data: {}\n\ndata: {{\"usage\":{{}}}}\n\ndata: [DONE]\n\n",
                json!({"id": "chat", "usage": reported})
            ),
            Family::Responses => format!(
                "data: {}\n\nevent: response.completed\ndata: {}\n\n",
                json!({"usage": reported}),
                json!({"response": {"status": "completed", "usage": {}}})
            ),
            Family::Anthropic => format!(
                "event: message_start\ndata: {}\n\nevent: message_delta\ndata: {{\"usage\":{{}}}}\n\nevent: message_stop\ndata: {{}}\n\n",
                json!({"message": {"id": "message", "usage": reported}})
            ),
            Family::Google => unreachable!("Google uses a synthetic stream"),
        };
        let (url, server) = serve(body, "text/event-stream").await;
        let provider = family.provider(url);
        let expected = primary_usage(/*input_tokens*/ 7, /*output_tokens*/ 2);
        let delta = Usage {
            terminal_sample: !matches!(family, Family::Anthropic),
            ..expected.clone()
        };
        assert_eq!(
            stream_usage(provider.as_ref(), request()).await,
            (vec![delta], expected),
            "{family:?}"
        );
        server.await.expect("server task");
    }
}

async fn serve_failed_response() -> (String, tokio::task::JoinHandle<()>) {
    let failure = json!({"response": {
        "status": "failed", "usage": {"input_tokens": 7, "output_tokens": 2},
        "error": {"code": "server_error", "message": "failed after generation"}
    }});
    serve(
        format!("event: response.failed\ndata: {failure}\n\n"),
        "text/event-stream",
    )
    .await
}

fn failed_usage() -> Usage {
    Usage {
        terminal_sample: true,
        ..primary_usage(/*input_tokens*/ 7, /*output_tokens*/ 2)
    }
}

#[tokio::test]
async fn failed_responses_emit_reported_usage_before_the_error() {
    let (url, server) = serve_failed_response().await;
    let provider = Family::Responses.provider(url);
    let mut stream = provider.completion_stream(request()).await.expect("stream");
    assert_eq!(
        stream.next().await.expect("usage").expect("usage sample"),
        StreamEvent::UsageDelta(failed_usage())
    );
    assert!(stream.next().await.expect("terminal error").is_err());
    assert!(stream.next().await.is_none());
    server.await.expect("server task");
}

fn request() -> ModelRequest {
    ModelRequest {
        model_slug: ModelProfileKey::Generic,
        model: "test-model".to_string(),
        system: None,
        messages: Vec::new(),
        max_tokens: 16,
        tools: None,
        hosted_tools: Vec::new(),
        sampling: Default::default(),
        request_thinking: None,
        reasoning_effort: None,
        extra_body: None,
    }
}

async fn serve(body: String, content_type: &'static str) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept");
        let mut request = Vec::new();
        loop {
            let mut buffer = [0_u8; 4096];
            let read = socket.read(&mut buffer).await.expect("read request");
            assert!(read > 0, "request ended before the body");
            request.extend_from_slice(&buffer[..read]);
            if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..end]);
                let length = headers
                    .lines()
                    .find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                if request.len() >= end + 4 + length {
                    break;
                }
            }
        }
        let length = body.len();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
        );
        socket
            .write_all(response.as_bytes())
            .await
            .expect("response");
        socket.shutdown().await.expect("shutdown");
    });
    (format!("http://{address}"), task)
}

#[tokio::test]
async fn partial_payloads_preserve_unknown_primary_fields_independently_from_total() {
    for family in [
        Family::Chat,
        Family::Responses,
        Family::Anthropic,
        Family::Google,
    ] {
        let (input, output, total) = match family {
            Family::Chat => ("prompt_tokens", "completion_tokens", "total_tokens"),
            Family::Responses | Family::Anthropic => {
                ("input_tokens", "output_tokens", "total_tokens")
            }
            Family::Google => (
                "promptTokenCount",
                "candidatesTokenCount",
                "totalTokenCount",
            ),
        };
        for mode in [Mode::Completion, Mode::Stream] {
            for field in [input, output, total] {
                if field == total && matches!(family, Family::Anthropic) {
                    continue;
                }
                let (body, content_type) = family.body(mode, Some(json!({field: 0})));
                let (url, server) = serve(body, content_type).await;
                let provider = family.provider(url);
                let usage = match mode {
                    Mode::Completion => provider.completion(request()).await.unwrap().usage,
                    Mode::Stream => stream_usage(provider.as_ref(), request()).await.1,
                };
                assert!(usage.is_reported());
                let expected = UsageField::ALL
                    .into_iter()
                    .filter(|counter| {
                        !((*counter == UsageField::InputTokens && field == input)
                            || (*counter == UsageField::OutputTokens && field == output)
                            || (*counter == UsageField::TotalTokens && field == total))
                    })
                    .collect::<Vec<_>>();
                assert_eq!(
                    usage.unreported_fields,
                    Some(expected),
                    "{family:?} {mode:?} {field}"
                );
                server.await.unwrap();
            }
        }
    }
}

#[tokio::test]
async fn anthropic_stream_fills_primary_coverage_without_erasing_start_fields() {
    let body = concat!(
        "event: message_start\ndata: {\"message\":{\"id\":\"x\",\"usage\":{\"input_tokens\":5,\"cache_read_input_tokens\":0}}}\n\n",
        "event: message_delta\ndata: {\"usage\":{\"output_tokens\":0}}\n\n",
        "event: message_stop\ndata: {}\n\n"
    );
    let (url, server) = serve(body.to_string(), "text/event-stream").await;
    let provider = Family::Anthropic.provider(url);
    let start = Usage {
        reported: true,
        input_tokens: 5,
        cache_read_input_tokens: Some(0),
        unreported_fields: Some(vec![
            UsageField::OutputTokens,
            UsageField::ReasoningTokens,
            UsageField::CacheCreationInputTokens,
            UsageField::TotalTokens,
        ]),
        ..Usage::default()
    };
    let done = Usage {
        unreported_fields: Some(vec![
            UsageField::ReasoningTokens,
            UsageField::CacheCreationInputTokens,
        ]),
        ..start.clone()
    };
    let delta = Usage {
        terminal_sample: true,
        ..done.clone()
    };
    assert_eq!(
        stream_usage(provider.as_ref(), request()).await,
        (vec![start, delta], done)
    );
    server.await.unwrap();
}

#[tokio::test]
async fn completion_observer_preserves_usage_when_responses_fails() {
    let (url, server) = serve_failed_response().await;
    let samples = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&samples);
    let result = Family::Responses
        .provider(url)
        .completion_with_usage_observer(
            request(),
            Arc::new(move |usage| observed.lock().unwrap().push(usage.clone())),
        )
        .await;
    assert!(result.is_err());
    assert_eq!(*samples.lock().unwrap(), vec![failed_usage()]);
    server.await.unwrap();
}

#[tokio::test]
async fn completion_observer_reports_each_responses_sample_and_final_snapshot() {
    let body = concat!(
        "data: {\"usage\":{\"input_tokens\":7,\"output_tokens\":1}}\n\n",
        "event: response.completed\ndata: {\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":7,\"output_tokens\":2}}}\n\n"
    );
    let (url, server) = serve(body.to_string(), "text/event-stream").await;
    let samples = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&samples);
    let response = Family::Responses
        .provider(url)
        .completion_with_usage_observer(
            request(),
            Arc::new(move |usage| observed.lock().unwrap().push(usage.clone())),
        )
        .await
        .unwrap();
    let expected = vec![
        Usage {
            terminal_sample: true,
            ..primary_usage(/*input_tokens*/ 7, /*output_tokens*/ 1)
        },
        primary_usage(/*input_tokens*/ 7, /*output_tokens*/ 2),
    ];
    assert_eq!(*samples.lock().unwrap(), expected);
    assert_eq!(response.usage, expected[1]);
    server.await.unwrap();
}

#[tokio::test]
async fn completion_observer_keeps_default_adapters_and_unknown_usage_compatible() {
    for family in [
        Family::Chat,
        Family::Responses,
        Family::Anthropic,
        Family::Google,
    ] {
        for usage in [None, Some(family.zero())] {
            let (body, content_type) = family.body(Mode::Completion, usage.clone());
            let (url, server) = serve(body, content_type).await;
            let samples = Arc::new(Mutex::new(Vec::new()));
            let observed = Arc::clone(&samples);
            let response = family
                .provider(url)
                .completion_with_usage_observer(
                    request(),
                    Arc::new(move |usage| observed.lock().unwrap().push(usage.clone())),
                )
                .await
                .unwrap();
            let expected =
                usage.map(|_| primary_usage(/*input_tokens*/ 0, /*output_tokens*/ 0));
            assert_eq!(
                response.usage,
                expected.clone().unwrap_or_default(),
                "{family:?}"
            );
            assert_eq!(
                *samples.lock().unwrap(),
                expected.into_iter().collect::<Vec<_>>(),
                "{family:?}"
            );
            server.await.unwrap();
        }
    }
}

#[tokio::test]
async fn google_thoughts_and_cache_do_not_imply_a_reported_total() {
    for (thoughts, total) in [(0, None), (5, None), (5, Some(18)), (0, Some(13))] {
        let mut payload = json!({
            "promptTokenCount": 10, "candidatesTokenCount": 3,
            "thoughtsTokenCount": thoughts, "cachedContentTokenCount": 2
        });
        let mut missing = vec![UsageField::CacheCreationInputTokens];
        if let Some(value) = total {
            payload["totalTokenCount"] = json!(value);
        } else {
            missing.push(UsageField::TotalTokens);
        }
        let (body, content_type) = Family::Google.body(Mode::Completion, Some(payload));
        let (url, server) = serve(body, content_type).await;
        let response = Family::Google
            .provider(url)
            .completion(request())
            .await
            .unwrap();
        assert_eq!(
            response.usage,
            Usage {
                reported: true,
                input_tokens: 10,
                output_tokens: 3,
                reasoning_output_tokens: Some(thoughts),
                cache_read_input_tokens: Some(2),
                total_tokens: total,
                unreported_fields: Some(missing),
                ..Usage::default()
            }
        );
        server.await.unwrap();
    }
}

#[tokio::test]
async fn routed_completion_observer_preserves_failed_responses_usage() {
    use devo_protocol::ProviderWireApi;
    use devo_provider::{MultiProviderRouter, ProviderRoute, ProviderRouter, SingleProviderRouter};

    #[derive(Debug, Clone, Copy)]
    enum Routing {
        Single,
        MultiDefault,
        MultiConnection,
    }

    for routing in [
        Routing::Single,
        Routing::MultiDefault,
        Routing::MultiConnection,
    ] {
        let (url, server) = serve_failed_response().await;
        let provider = Arc::new(OpenAIResponsesProvider::new(url));
        let connection = ProviderRoute::connection_model(
            "selected",
            ProviderWireApi::OpenAIResponses,
            "test-model",
        );
        let (router, route): (Box<dyn ProviderRouter>, _) = match routing {
            // Single-provider dispatch deliberately ignores the selected route.
            Routing::Single => (Box::new(SingleProviderRouter::new(provider)), connection),
            Routing::MultiDefault => (
                Box::new(MultiProviderRouter::new(provider)),
                ProviderRoute::Default,
            ),
            Routing::MultiConnection => {
                // A fallback to the default adapter cannot supply the expected sample.
                let mut router = MultiProviderRouter::new(Arc::new(OpenAIResponsesProvider::new(
                    "http://127.0.0.1:1",
                )));
                router.insert_route(connection.clone(), provider);
                (Box::new(router), connection)
            }
        };
        let samples = Arc::new(Mutex::new(Vec::new()));
        let observed = Arc::clone(&samples);
        let result = router
            .complete_with_usage_observer(
                route,
                request(),
                Arc::new(move |usage| observed.lock().unwrap().push(usage.clone())),
            )
            .await;
        assert!(result.is_err(), "{routing:?}");
        assert_eq!(
            *samples.lock().unwrap(),
            vec![failed_usage()],
            "{routing:?}"
        );
        server.await.unwrap();
    }
}

#[tokio::test]
async fn provisional_zero_only_counts_when_confirmed_by_a_terminal_sample() {
    for family in [Family::Chat, Family::Responses, Family::Anthropic] {
        let zero = family.zero();
        for terminal in [None, Some(&zero)] {
            let body = match family {
                Family::Chat => {
                    let mut body = format!(
                        "data: {}\n\ndata: {}\n\n",
                        json!({"id":"initial-zero","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}],"usage":zero}),
                        json!({"id":"initial-zero","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":"stop"}]}),
                    );
                    if let Some(usage) = terminal {
                        let sample = json!({"choices":[],"usage":usage});
                        body.push_str(&format!("data: {sample}\n\n"));
                    }
                    body + "data: [DONE]\n\n"
                }
                Family::Responses => {
                    let mut end =
                        json!({"response":{"id":"initial-zero","status":"completed","output":[]}});
                    if let Some(usage) = terminal {
                        end["response"]["usage"] = usage.clone();
                    }
                    format!(
                        "event: response.in_progress\ndata: {}\n\nevent: response.completed\ndata: {end}\n\n",
                        json!({"type":"response.in_progress","usage":zero,"response":{"id":"initial-zero","status":"in_progress"}})
                    )
                }
                Family::Anthropic => {
                    let mut body = format!(
                        "event: message_start\ndata: {}\n\nevent: message_delta\ndata: {}\n\n",
                        json!({"message":{"id":"initial-zero","content":[],"stop_reason":null,"usage":zero}}),
                        json!({"delta":{"stop_reason":"end_turn"}}),
                    );
                    if let Some(usage) = terminal {
                        let sample = json!({"usage":usage});
                        body.push_str(&format!("event: message_delta\ndata: {sample}\n\n"));
                    }
                    body + "event: message_stop\ndata: {}\n\n"
                }
                Family::Google => unreachable!("Google uses a synthetic stream"),
            };
            let (url, server) = serve(body, "text/event-stream").await;
            let provider = family.provider(url);
            let (_, done) = stream_usage(provider.as_ref(), request()).await;
            let expected = terminal
                .map(|_| primary_usage(/*input_tokens*/ 0, /*output_tokens*/ 0))
                .unwrap_or_default();
            assert_eq!(done, expected, "{family:?}: {terminal:?}");
            assert_eq!(done.is_reported(), terminal.is_some());
            assert_eq!(done.display_total_tokens(), 0);
            server.await.unwrap();
        }
    }
}

#[tokio::test]
async fn terminal_zero_remains_authoritative_when_a_later_event_is_malformed() {
    for family in [Family::Chat, Family::Responses, Family::Anthropic] {
        let positive = match family {
            Family::Chat => json!({"prompt_tokens":7,"completion_tokens":2}),
            _ => json!({"input_tokens":7,"output_tokens":2}),
        };
        let body = match family {
            Family::Chat => format!(
                "data: {}\n\ndata: {}\n\ndata: invalid-json\n\n",
                json!({"choices":[{"index":0,"delta":{"role":"assistant"}}],"usage":positive}),
                json!({"choices":[],"usage":family.zero()})
            ),
            Family::Anthropic => format!(
                "event: message_start\ndata: {}\n\nevent: message_delta\ndata: {}\n\nevent: content_block_delta\ndata: invalid-json\n\n",
                json!({"message":{"id":"m","usage":positive}}),
                json!({"usage":family.zero()})
            ),
            Family::Responses => format!(
                "event: response.in_progress\ndata: {}\n\nevent: response.completed\ndata: {}\n\n",
                json!({"usage":positive}),
                json!({"usage":family.zero(),"response":{"status":"completed","output":[{"type":"function_call","name":"python","arguments":"not-json","call_id":"bad"}]}})
            ),
            Family::Google => unreachable!(),
        };
        let (url, server) = serve(body, "text/event-stream").await;
        let mut stream = family
            .provider(url)
            .completion_stream(request())
            .await
            .unwrap();
        let mut last = None;
        let mut failed = false;
        while let Some(event) = stream.next().await {
            match event {
                Ok(StreamEvent::UsageDelta(usage)) => last = Some(usage),
                Err(_) => {
                    failed = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(failed, "{family:?}");
        let last = last.expect("terminal sample before error");
        assert!(
            last.terminal_sample && last.is_trusted_stream_sample(),
            "{family:?}"
        );
        assert_eq!(last.display_total_tokens(), 0, "{family:?}");
        server.await.unwrap();
    }
}

#[tokio::test]
async fn nonselected_chat_choice_finish_does_not_authorize_placeholder_zero() {
    for selected_index in [Some(0), None] {
        let body = format!(
            "data: {}\n\ndata: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"choices":[{"index":selected_index,"delta":{"content":"a"}}],"usage":{"prompt_tokens":7,"completion_tokens":2}}),
            json!({"choices":[{"index":1,"delta":{"content":"discarded"},"finish_reason":"stop"}],"usage":Family::Chat.zero()}),
            json!({"choices":[{"index":selected_index,"delta":{"content":"b"},"finish_reason":"stop"}]})
        );
        let (url, server) = serve(body, "text/event-stream").await;
        let mut request = request();
        request.extra_body = Some(json!({"n":2}));
        let provider = Family::Chat.provider(url);
        let (samples, done) = stream_usage(provider.as_ref(), request).await;
        assert_eq!(samples.len(), 2);
        assert!(!samples[1].terminal_sample);
        assert_eq!(done, primary_usage(/*input_tokens*/ 7, /*output_tokens*/ 2));
        assert_eq!(done.display_total_tokens(), 9);
        server.await.unwrap();
    }
}
