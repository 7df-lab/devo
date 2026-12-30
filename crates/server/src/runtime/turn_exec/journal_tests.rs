//! Checkpoint encoding must preserve both the active prompt and the ledger of
//! acknowledged tool calls. Rewriting a tool result is common after offload.
use super::*;
use devo_core::ResponseItem;
use pretty_assertions::assert_eq;

#[test]
fn rewriting_a_tool_output_and_truncating_the_tail_replay_losslessly() {
    let output = |content: &str| ResponseItem::ToolCallOutput {
        tool_use_id: "a".into(),
        content: content.into(),
        is_error: false,
    };
    let call = ResponseItem::ToolCall {
        id: "a".into(),
        name: "shell".into(),
        input: serde_json::json!({}),
    };
    let mut replay = ExecutionReplay::default();
    replay
        .apply(&ExecutionRecord::IntentBatch {
            calls: vec![call.clone()],
        })
        .unwrap();
    replay
        .apply(&ExecutionRecord::Outcomes {
            results: vec![output("long output")],
        })
        .unwrap();
    let id = devo_protocol::native::ids::ItemId::new();
    for tail in [vec![output("artifact reference")], vec![]] {
        let full = ExecutionRecord::PromptCheckpoint {
            items: std::iter::once(call.clone()).chain(tail.clone()).collect(),
            incorporated_input_ids: vec![id],
            turn_input_indices: vec![0],
            counters: None,
        };
        let encoded = encode_prompt_checkpoint(&replay, full.clone());
        assert_eq!(
            encoded,
            ExecutionRecord::LegCheckpoint {
                from: 1,
                items: tail,
                incorporated_input_ids: vec![id],
                turn_input_indices: vec![0],
                counters: None,
            }
        );
        let mut expected = replay.clone();
        expected.apply(&full).unwrap();
        replay.apply(&encoded).unwrap();
        assert_eq!(replay, expected);
    }
}

/// Read-only probe against an existing rollout. Compare all final replay
/// states and measure only the bytes that would change on the write path.
#[test]
#[ignore = "set DEVO_RESUME_PERF_PROBE to a local session journal"]
fn measure_checkpoint_encoding() -> anyhow::Result<()> {
    use std::collections::HashMap;
    use std::io::BufRead;

    let file = std::fs::File::open(std::env::var_os("DEVO_RESUME_PERF_PROBE").unwrap())?;
    let bytes = file.metadata()?.len();
    let mut original = HashMap::new();
    let mut encoded = HashMap::new();
    let mut saved = 0_i64;
    let mut changed = 0;
    for raw in std::io::BufReader::new(file).lines() {
        let raw = raw?;
        let mut line = devo_core::parse_rollout_line(&raw)?;
        let RolloutLine::Internal {
            session_id,
            turn_id: Some(turn),
            entry: InternalRecord::Execution { record },
            ..
        } = &mut line
        else {
            continue;
        };
        let key = (*session_id, *turn);
        original
            .entry(key)
            .or_insert_with(ExecutionReplay::default)
            .apply(record)?;
        let replay = encoded.entry(key).or_insert_with(ExecutionReplay::default);
        if matches!(record, ExecutionRecord::PromptCheckpoint { .. }) {
            *record = encode_prompt_checkpoint(replay, record.clone());
            if matches!(record, ExecutionRecord::LegCheckpoint { .. }) {
                changed += 1;
                saved += raw.len() as i64 - serde_json::to_vec(&line)?.len() as i64;
                let RolloutLine::Internal {
                    entry: InternalRecord::Execution { record },
                    ..
                } = devo_core::parse_rollout_line(&serde_json::to_string(&line)?)?
                else {
                    unreachable!()
                };
                replay.apply(&record)?;
                continue;
            }
        }
        replay.apply(record)?;
    }
    eprintln!(
        "turns={} changed={changed} bytes={bytes} saved={saved}",
        original.len()
    );
    anyhow::ensure!(
        original == encoded,
        "checkpoint encoding changed execution replay"
    );
    Ok(())
}
