//! Fold only bytes beyond the last committed watermark. Keep message bodies
//! in JSONL: the index contains byte ranges, not a second transcript.
use super::*;
use devo_core::CanonicalHistory;
use devo_core::durable_execution::{ExecutionRecord, ExecutionReplay};

pub(super) fn ingest(
    tx: &Transaction,
    state: &mut State,
    file: &mut File,
    length: u64,
    stop: &tokio_util::sync::CancellationToken,
) -> Result<()> {
    tx.execute("DELETE FROM totals", [])?;
    let mut offset = state.writer.observed.len;
    let mut reader = BufReader::new(file.take(length));
    let mut text = String::new();
    let mut headers = HashMap::<SessionId, CanonicalHistory>::new();
    let mut prompts = HashMap::new();
    let mut dirty = HashSet::new();
    let mut changed = HashSet::new();
    let mut insert = tx.prepare("INSERT INTO facts VALUES (?1,?2,?3,?4,?5,?6)")?;
    loop {
        ensure!(!stop.is_cancelled(), "cancelled journal migration");
        text.clear();
        let pos = offset;
        let size = reader.read_line(&mut text)?;
        if size == 0 {
            break;
        }
        offset += size as u64;
        state.writer.next_line_index += 1;
        if text.trim().is_empty() {
            continue;
        }
        // An unfinished row is never acknowledged by the cache. The normal
        // reader handles a crash tail, and the writer repairs it under lease.
        let line = parse_rollout_line(&text)?;
        let id = line.session_id().context("missing journal owner")?;
        changed.insert(id);
        state.membership.observe(&line);
        if let RolloutLine::SessionMeta { extras, .. } = &line {
            let merged =
                merge_session_extras(state.writer.session_extras.get(&id), extras.as_deref());
            state.writer.session_extras.insert(id, merged);
        }
        state
            .writer
            .session_state_mut(id)
            .observe_rollout_line(&line);
        let mut turn = None;
        let mut ordinal = None;
        let kind = match &line {
            RolloutLine::SessionMeta { .. } => "meta",
            RolloutLine::Item { item, .. } => {
                turn = Some(item.turn_id);
                ordinal = Some(item.seq);
                dirty.insert(id);
                "item"
            }
            RolloutLine::Turn { turn: entry, .. } => {
                if state.writer.observed.len > 0
                    && entry.status != devo_protocol::native::turn::TurnStatus::InProgress
                {
                    prompts.insert(id, entry.id);
                }
                turn = Some(entry.id);
                ordinal = Some(u64::from(entry.sequence));
                dirty.insert(id);
                "turn"
            }
            RolloutLine::CompactionSnapshot { .. } => "compact",
            RolloutLine::Internal {
                entry: InternalRecord::UsageRecord { .. },
                ..
            } => "usage",
            RolloutLine::Internal {
                entry: InternalRecord::SessionDeleted { .. },
                ..
            } => "deleted",
            RolloutLine::Internal {
                entry: InternalRecord::GoalState { .. },
                ..
            } => "goal",
            RolloutLine::Internal {
                entry: InternalRecord::Execution { record },
                turn_id,
                ..
            } => {
                turn = *turn_id;
                if matches!(
                    record,
                    ExecutionRecord::PromptCheckpoint { .. }
                        | ExecutionRecord::LegCheckpoint { .. }
                ) {
                    ordinal = Some(1);
                }
                if let Some(t) = turn {
                    prompts.insert(id, t);
                }
                if matches!(record, ExecutionRecord::Recovery { .. }) {
                    "recovery"
                } else {
                    "execution"
                }
            }
            RolloutLine::SessionRollback { .. }
            | RolloutLine::Internal {
                entry: InternalRecord::TreeEdge { .. } | InternalRecord::SessionLeaf { .. },
                ..
            } => {
                dirty.insert(id);
                "tree"
            }
            _ => "other",
        };
        insert.execute(params![
            pos,
            size,
            id.as_str(),
            kind,
            turn.as_ref().map(NativeTurnId::as_str),
            ordinal
        ])?;
        // A missing occupancy leaves the previous measurement in place.
        let occupancy = match &line {
            RolloutLine::Turn { extras, .. } => extras
                .as_ref()
                .and_then(|extras| extras.context_occupancy.as_ref()),
            RolloutLine::CompactionSnapshot {
                context_occupancy, ..
            } => context_occupancy.as_ref(),
            _ => None,
        };
        if occupancy.is_some()
            || matches!(
                line,
                RolloutLine::Item {
                    delivery: Some(_),
                    ..
                } | RolloutLine::SessionMeta { .. }
                    | RolloutLine::SessionTitleUpdated { .. }
                    | RolloutLine::Internal {
                        entry: InternalRecord::SessionSettings { .. }
                            | InternalRecord::SessionLeaf { .. },
                        ..
                    }
            )
        {
            let header = match headers.entry(id) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(e) => {
                    e.insert(read::header(tx, id)?.unwrap_or_default())
                }
            };
            if let Some(occupancy) = occupancy {
                header.latest_context_occupancy = Some(occupancy.clone());
            } else if let RolloutLine::Item {
                item,
                delivery: Some(delivery),
                ..
            } = &line
            {
                if delivery.leaf_epoch >= header.leaf_epoch {
                    header.leaf_id = Some(item.id);
                    header.leaf_epoch = delivery.leaf_epoch;
                }
            } else {
                devo_core::apply_rollout_line(header, line);
            }
        }
    }
    for (id, header) in headers {
        tx.execute(
            "INSERT OR REPLACE INTO headers VALUES (?1,?2)",
            params![
                id.as_str(),
                serde_json::to_vec(&(
                    header.session,
                    header.leaf_id,
                    header.leaf_epoch,
                    header.latest_context_occupancy
                ))?
            ],
        )?;
    }
    for id in &state.membership.index.deleted {
        tx.execute("DELETE FROM prompts WHERE owner=?1", [id.as_str()])?;
        tx.execute("DELETE FROM headers WHERE owner=?1", [id.as_str()])?;
        tx.execute("DELETE FROM pages WHERE owner=?1", [id.as_str()])?;
        prompts.remove(id);
    }
    for id in changed {
        tx.execute("DELETE FROM actor WHERE owner=?1", [id.as_str()])?;
    }
    for id in &dirty {
        tx.execute("DELETE FROM ready WHERE owner=?1", [id.as_str()])?;
    }
    // Keep a single resumable context per session, never a chain of snapshots.
    // For live deltas, roll forward from the last snapshot at terminal
    // boundaries rather than rewriting megabytes for every tool event.
    let file = reader.into_inner().into_inner();
    for (id, turn) in prompts {
        ensure!(!stop.is_cancelled(), "cancelled prompt migration");
        let completed = tx
            .query_row(
                "SELECT pos FROM facts WHERE owner=?1 AND kind='turn' ORDER BY pos DESC LIMIT 1",
                [id.as_str()],
                |r| r.get::<_, u64>(0),
            )
            .optional()?;
        if state.writer.observed.len > 0 && completed.is_none_or(|p| p < state.writer.observed.len)
        {
            continue;
        }
        if let Ok(execution) = read::execution(tx, file, id, turn) {
            save_prompt(tx, id, turn, offset, execution)?;
        }
    }
    Ok(())
}

fn save_prompt(
    tx: &Transaction,
    id: SessionId,
    turn: NativeTurnId,
    end: u64,
    execution: ExecutionReplay,
) -> Result<()> {
    const MAX_PROMPT_BYTES: usize = 8 * 1024 * 1024;
    let bytes = serde_json::to_vec(&execution)?;
    if bytes.len() <= MAX_PROMPT_BYTES {
        tx.execute(
            "INSERT OR REPLACE INTO prompts VALUES(?1,?2,?3,?4)",
            params![id.as_str(), turn.as_str(), end, bytes],
        )?;
    } else {
        // Never truncate messages, tool pairs, artifact identities or signatures.
        tx.execute("DELETE FROM prompts WHERE owner=?1", [id.as_str()])?;
    }
    Ok(())
}
