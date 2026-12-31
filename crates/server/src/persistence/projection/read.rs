use super::*;
use devo_core::tools::output_store::OutputArtifact;
use devo_core::{CanonicalHistory, durable_execution::ExecutionReplay};
use devo_protocol::native::session::Session;

pub(super) fn header(tx: &Transaction, id: SessionId) -> Result<Option<CanonicalHistory>> {
    let Some(bytes) = tx
        .query_row(
            "SELECT value FROM headers WHERE owner=?1",
            [id.as_str()],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let (session, leaf_id, leaf_epoch, latest_context_occupancy) = serde_json::from_slice(&bytes)?;
    Ok(Some(CanonicalHistory {
        session,
        leaf_id,
        leaf_epoch,
        latest_context_occupancy,
        ..Default::default()
    }))
}

pub(super) fn fact(file: &mut File, pos: u64, size: u64) -> Result<RolloutLine> {
    file.seek(SeekFrom::Start(pos))?;
    let mut text = String::new();
    ensure!(
        file.take(size).read_to_string(&mut text)? as u64 == size,
        "incomplete indexed fact"
    );
    Ok(parse_rollout_line(&text)?)
}

pub(super) fn execution(
    tx: &Transaction,
    file: &mut File,
    id: SessionId,
    turn: NativeTurnId,
) -> Result<ExecutionReplay> {
    let previous = tx
        .query_row(
            "SELECT pos,value FROM prompts WHERE owner=?1 AND turn_id=?2",
            params![id.as_str(), turn.as_str()],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, Vec<u8>>(1)?)),
        )
        .optional()?;
    let (start, mut execution) = match previous {
        Some((pos, value)) => (pos, serde_json::from_slice(&value)?),
        None => (0, ExecutionReplay::default()),
    };
    let mut stmt = tx.prepare(
        "SELECT pos,size,kind FROM facts WHERE owner=?1 AND kind='compact' AND pos>=?2
        UNION ALL SELECT pos,size,kind FROM facts WHERE owner=?1 AND turn_id=?3 AND pos>=?2
        AND kind IN ('execution','recovery') ORDER BY pos",
    )?;
    let mut rows = stmt.query(params![id.as_str(), start, turn.as_str()])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(2)? == "compact" {
            execution.has_checkpoint = false;
            continue;
        }
        let RolloutLine::Internal {
            session_id,
            turn_id,
            entry: InternalRecord::Execution { record },
            ..
        } = fact(file, row.get(0)?, row.get(1)?)?
        else {
            anyhow::bail!("invalid execution range")
        };
        ensure!(
            session_id == id && turn_id == Some(turn),
            "unexpected execution owner"
        );
        execution.apply(&record)?;
    }
    Ok(execution)
}

/// Replay the requested owner only. Execution payloads have independent
/// checkpoints. The conversation fold needs just their turn IDs and recovery rows.
pub(super) fn fold_history(
    tx: &Transaction,
    file: &mut File,
    id: SessionId,
    stop: &tokio_util::sync::CancellationToken,
) -> Result<(ReplayState, CanonicalHistory)> {
    let mut stmt = tx.prepare(
        "SELECT pos,size FROM facts WHERE owner=?1 AND kind NOT IN
                    ('execution','usage','goal') ORDER BY pos",
    )?;
    let mut rows = stmt.query([id.as_str()])?;
    let mut replay = ReplayState::default();
    let mut history = CanonicalHistory::default();
    while let Some(row) = rows.next()? {
        ensure!(!stop.is_cancelled(), "cancelled history migration");
        let line = fact(file, row.get(0)?, row.get(1)?)?;
        ensure!(line.session_id() == Some(id), "wrong owner");
        ensure!(
            !matches!(
                line,
                RolloutLine::Internal {
                    entry: InternalRecord::SessionDeleted { .. },
                    ..
                }
            ),
            "session deleted"
        );
        devo_core::apply_rollout_line(&mut history, line.clone());
        replay.apply_rollout_line(line)?;
    }
    let mut checkpoints = tx.prepare(
        "SELECT DISTINCT turn_id FROM facts WHERE owner=?1 AND kind='execution' AND
                    ordinal=?2 AND turn_id IS NOT NULL",
    )?;
    for turn in
        checkpoints.query_map(params![id.as_str(), CHECKPOINT], |r| r.get::<_, String>(0))?
    {
        history
            .checkpointed_turn_ids
            .insert(NativeTurnId::from_string(turn?));
    }
    pages::materialize(tx, id, &history)?;
    if replay.latest_turn.as_ref().is_some_and(|turn| {
        turn.native.status == devo_protocol::native::turn::TurnStatus::Completed
    }) && !history.items.iter().any(|row| {
        matches!(
            row.item,
            NativeItem::UserInputRequest { .. } | NativeItem::Approval { .. }
        )
    }) && history.approval_checkpoints.is_empty()
        && let Ok(bytes) = serde_json::to_vec(&replay)
        && bytes.len() <= 1024 * 1024
    {
        tx.execute(
            "INSERT OR REPLACE INTO actor VALUES(?1,?2)",
            params![id.as_str(), bytes],
        )?;
    }
    Ok((replay, history))
}

impl RolloutStore {
    /// Read the original artifact records in journal order. The index only
    /// locates them; it never supplies a path or an identity to delete.
    pub(in crate::persistence) fn journal_output_references(
        &self,
        path: &Path,
    ) -> Result<Vec<OutputArtifact>> {
        let indexed = self.indexed(path, |tx, stamp| {
            // Never infer absence from an incomplete projection. Blank journal
            // lines have no facts, so those journals use the canonical reader.
            let covered: u64 =
                tx.query_row("SELECT COALESCE(sum(size),0) FROM facts", [], |row| {
                    row.get(0)
                })?;
            ensure!(covered == stamp.len, "incomplete journal projection");
            let mut state = read_state(tx, path)?;
            let mut output_records = 0;
            let mut file = File::open(path)?;
            let mut replay = ExecutionReplay::default();
            let mut upgrades = Vec::new();
            let mut query = tx.prepare(
                "SELECT pos,size,ordinal,owner,turn_id FROM facts WHERE kind='execution'
                 AND (ordinal IS NULL OR ordinal NOT IN (?1,?2)) ORDER BY pos",
            )?;
            let mut rows = query.query(params![OTHER_EXECUTION, CHECKPOINT])?;
            while let Some(row) = rows.next()? {
                let pos = row.get(0)?;
                let RolloutLine::Internal {
                    session_id,
                    turn_id,
                    entry: InternalRecord::Execution { record },
                    ..
                } = fact(&mut file, pos, row.get(1)?)?
                else {
                    anyhow::bail!("invalid execution range in journal projection");
                };
                ensure!(
                    session_id.as_str() == row.get::<_, String>(3)?
                        && turn_id.as_ref().map(NativeTurnId::as_str)
                            == row.get::<_, Option<String>>(4)?.as_deref(),
                    "wrong execution owner"
                );
                let ordinal = execution_ordinal(&record);
                match row.get::<_, Option<u64>>(2)? {
                    Some(cached) => ensure!(cached == ordinal, "inconsistent execution ordinal"),
                    None => upgrades.push((pos, ordinal)),
                }
                if ordinal == OUTPUT_ARTIFACTS {
                    output_records += 1;
                    replay.apply(&record)?;
                }
            }
            // Finish the ordered scan before updating any legacy rows.
            drop(rows);
            if let Some(expected) = state.output_records {
                ensure!(output_records == expected, "incomplete output references");
            } else {
                state.output_records = Some(output_records);
                tx.execute("UPDATE head SET state=?1", [serde_json::to_vec(&state)?])?;
            }
            if !upgrades.is_empty() {
                let mut update = tx.prepare("UPDATE facts SET ordinal=?2 WHERE pos=?1")?;
                for (pos, ordinal) in upgrades {
                    update.execute(params![pos, ordinal])?;
                }
            }
            Ok(replay.artifacts.into_values().collect())
        });
        match indexed {
            Some(references) => Ok(references),
            None => devo_core::output_replay::read_output_references(path),
        }
    }

    pub(crate) fn projected_header(&self, path: &Path, id: SessionId) -> Option<Box<Session>> {
        self.indexed(path, |tx, _| {
            let header = header(tx, id)?.context("missing header")?;
            ensure!(
                !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM facts WHERE owner=?1 AND kind='deleted')",
                    [id.as_str()],
                    |row| row.get::<_, bool>(0)
                )?,
                "deleted"
            );
            header.session.context("missing session")
        })
    }

    pub(in crate::persistence) fn projected_execution(
        &self,
        path: &Path,
        id: SessionId,
        turn: NativeTurnId,
    ) -> Option<ExecutionReplay> {
        self.indexed(path, |tx, _| {
            execution(tx, &mut File::open(path)?, id, turn)
        })
    }

    /// An indexed journal with no occupancy is distinct from an index miss.
    pub(crate) fn projected_occupancy(
        &self,
        path: &Path,
        id: SessionId,
    ) -> Option<Option<devo_protocol::native::item::ContextOccupancy>> {
        self.indexed(path, |tx, _| {
            Ok(header(tx, id)?
                .context("missing header")?
                .latest_context_occupancy)
        })
    }

    pub(crate) fn projected_goals(&self, path: &Path, id: SessionId) -> Option<Vec<RolloutLine>> {
        self.indexed(path, |tx, _| {
            let mut file = File::open(path)?;
            let mut stmt = tx.prepare(
                "SELECT pos,size FROM facts WHERE owner=?1 AND kind='goal' ORDER BY pos",
            )?;
            let mut rows = stmt.query([id.as_str()])?;
            let mut goals = Vec::new();
            while let Some(row) = rows.next()? {
                goals.push(fact(&mut file, row.get(0)?, row.get(1)?)?);
            }
            Ok(goals)
        })
    }

    pub(crate) fn projected_usage(
        &self,
        path: &Path,
        start: u64,
        end: u64,
    ) -> Option<Vec<RolloutLine>> {
        self.indexed(path, |tx, stamp| {
            ensure!(stamp.len == end, "different usage snapshot");
            let mut file = File::open(path)?;
            let mut stmt = tx.prepare(
                "SELECT pos,size FROM facts WHERE pos>=?1 AND kind IN
                    ('usage','meta','turn','compact') ORDER BY pos",
            )?;
            let mut rows = stmt.query([start])?;
            let mut usage = Vec::new();
            while let Some(row) = rows.next()? {
                usage.push(fact(&mut file, row.get(0)?, row.get(1)?)?);
            }
            Ok(usage)
        })
    }

    /// Run on a blocking worker. Each owner has an independent transaction
    /// so cancellation cannot publish a partially prepared transcript.
    pub(crate) fn prepare_history(
        &self,
        path: &Path,
        id: SessionId,
        stop: &tokio_util::sync::CancellationToken,
    ) -> Option<()> {
        self.indexed(path, |tx, _| {
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM ready WHERE owner=?1)",
                [id.as_str()],
                |r| r.get::<_, bool>(0),
            )? {
                fold_history(tx, &mut File::open(path)?, id, stop)?;
            }
            Ok(())
        })
    }

    pub(crate) async fn projected_runtime(
        &self,
        path: &Path,
        id: SessionId,
        deps: &ServerRuntimeDependencies,
    ) -> Result<Option<(RuntimeSession, CanonicalHistory)>> {
        let store = self.clone();
        let journal = path.to_owned();
        let loaded = tokio::task::spawn_blocking(move || {
            store.indexed(&journal, |tx, _| {
                let mut file = File::open(&journal)?;
                fold_history(
                    tx,
                    &mut file,
                    id,
                    &tokio_util::sync::CancellationToken::new(),
                )
            })
        })
        .await?;
        let Some((replay, history)) = loaded else {
            return Ok(None);
        };
        let runtime = self
            .finish_replay(path, id, deps, Some(&history), replay)
            .await?;
        Ok(Some((runtime, history)))
    }
}

impl RolloutStore {
    /// Only an idle, already validated session with no queue/controls may
    /// defer its archival payloads. In particular a cold recovery must see
    /// initial messages and checkpoint receipts before reconciling a claim.
    pub(crate) async fn idle_session(
        &self,
        path: &Path,
        id: SessionId,
        deps: &ServerRuntimeDependencies,
    ) -> Result<Option<RuntimeSession>> {
        let Some(replay) = self.indexed(path, |tx, _| {
            let bytes: Vec<u8> = tx.query_row(
                "SELECT value FROM actor JOIN ready USING(owner) WHERE owner=?1",
                [id.as_str()],
                |row| row.get(0),
            )?;
            let replay: ReplayState = serde_json::from_slice(&bytes)?;
            ensure!(
                replay.session.as_ref().is_some_and(|s| s.native.id == id),
                "wrong actor"
            );
            Ok(replay)
        }) else {
            return Ok(None);
        };
        if deps.db.count_pending(&id, crate::db::QueueType::Turn)? != 0
            || deps.db.count_pending(&id, crate::db::QueueType::Steer)? != 0
            || deps.db.get_stats(&id)?.is_none()
        {
            return Ok(None);
        }
        let mut session = replay.into_runtime_session(deps).await?;
        session.rollout_path = Some(path.to_owned());
        session.summary.session_dir = self.session_dir_for(path, &id);
        session.deferred_history = true;
        Ok(Some(session))
    }
}
