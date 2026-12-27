//! Reuse the canonical tree selector, including legacy compaction stitching
//! and rollback. Retain only positions, so rendering a page needs at most
//! limit random reads of JSONL payloads.
use super::*;
use devo_core::CanonicalHistory;
use devo_protocol::native::{
    item::ItemEnvelope,
    page::{Page, PageParams},
    turn::Turn,
};

pub(super) fn materialize(tx: &Transaction, id: SessionId, h: &CanonicalHistory) -> Result<()> {
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ready WHERE owner=?1)",
        [id.as_str()],
        |row| row.get::<_, bool>(0),
    )? {
        return Ok(());
    }
    let active = devo_core::active_path_items(h);
    let items = active.as_deref().unwrap_or(&h.items);
    let active_turns: HashSet<_> = items.iter().map(|item| item.turn_id).collect();
    let turns: Vec<_> = h
        .turns
        .iter()
        .filter(|turn| active.is_none() || active_turns.contains(&turn.id))
        .collect();
    ensure!(
        turns.windows(2).all(|w| w[0].sequence < w[1].sequence),
        "ambiguous turn order"
    );
    tx.execute("DELETE FROM pages WHERE owner=?1", [id.as_str()])?;
    let mut write = tx.prepare("INSERT INTO pages VALUES (?1,?2,?3,?4,?5)")?;
    let mut find =
        tx.prepare("SELECT pos,turn_id FROM facts WHERE owner=?1 AND kind='item' ORDER BY pos")?;
    let mut rows = find.query([id.as_str()])?;
    // A rollback drops whole turns. Match surviving rows to their original
    // ranges in order, including repeated revisions of the same item.
    let mut expected = items.iter().peekable();
    for item in &h.items {
        let pos = loop {
            let row = rows.next()?.context("missing item offset")?;
            if row.get::<_, String>(1)? == item.turn_id.as_str() {
                break row.get::<_, u64>(0)?;
            }
        };
        if expected.next_if(|next| *next == item).is_some() {
            write.execute(params![
                id.as_str(),
                "item",
                item.seq,
                pos,
                item.turn_id.as_str()
            ])?;
        }
    }
    ensure!(expected.next().is_none(), "unresolved history offset");
    let mut find = tx.prepare(
        "SELECT turn_id,MAX(pos) FROM facts WHERE owner=?1 AND kind='turn' GROUP BY turn_id",
    )?;
    let locations = find
        .query_map([id.as_str()], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    for turn in turns {
        let pos = locations
            .get(turn.id.as_str())
            .context("missing turn offset")?;
        write.execute(params![
            id.as_str(),
            "turn",
            turn.sequence,
            pos,
            turn.id.as_str()
        ])?;
    }
    tx.execute("INSERT INTO ready VALUES (?1)", [id.as_str()])?;
    Ok(())
}

impl RolloutStore {
    pub(crate) fn projected_items(
        &self,
        path: &Path,
        id: SessionId,
        turn: Option<NativeTurnId>,
        page: &PageParams,
    ) -> Option<Page<ItemEnvelope>> {
        self.indexed_page(path, id, turn, page, "item", |line| match line {
            RolloutLine::Item { item, .. } => Ok(item),
            _ => anyhow::bail!("unexpected indexed item"),
        })
    }
    pub(crate) fn projected_turns(
        &self,
        path: &Path,
        id: SessionId,
        page: &PageParams,
    ) -> Option<Page<Turn>> {
        self.indexed_page(
            path,
            id,
            /*turn*/ None,
            page,
            "turn",
            |line| match line {
                RolloutLine::Turn { turn, .. } => Ok(*turn),
                _ => anyhow::bail!("unexpected indexed turn"),
            },
        )
    }
    fn indexed_page<T>(
        &self,
        path: &Path,
        id: SessionId,
        turn: Option<NativeTurnId>,
        page: &PageParams,
        kind: &str,
        extract: impl Fn(RolloutLine) -> Result<T>,
    ) -> Option<Page<T>> {
        let limit = page.limit.unwrap_or(50).clamp(1, 200) as usize;
        let cursor = HistoryCursor::parse(page.cursor.as_deref()).ok()?;
        let reverse = cursor.reverse();
        self.indexed(path, |tx, _| {
            let (ready, deleted): (bool, bool) = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM ready WHERE owner=?1),
                        EXISTS(SELECT 1 FROM facts WHERE owner=?1 AND kind='deleted')",
                [id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            ensure!(!deleted, "deleted session");
            let mut file = File::open(path)?;
            if !ready {
                // Live appends invalidate the active path. Rebuild on the
                // first page read, outside the session actor and append path.
                read::fold_history(tx, &mut file, id, &tokio_util::sync::CancellationToken::new())?;
            }
            // Deferred assistant messages may be flushed just after a later
            // tool call. Journal order is the displayed order. Seek the
            // exclusive boundary by seq, then walk the physical positions.
            let (key, bound) = match cursor {
                HistoryCursor::Tail => (if kind == "item" { "pos" } else { "ordinal" }, i64::MAX),
                HistoryCursor::First => (if kind == "item" { "pos" } else { "ordinal" }, -1),
                HistoryCursor::Before(seq, rank) | HistoryCursor::After(seq, rank) => {
                    if kind == "turn" {
                        ("ordinal", i64::try_from(seq)?)
                    } else {
                        let pos = tx
                            .query_row(
                                "SELECT pos FROM pages WHERE owner=?1 AND kind='item' AND ordinal=?2 AND (?3
                    IS NULL OR turn_id=?3) ORDER BY pos LIMIT 1 OFFSET ?4",
                                params![id.as_str(), seq, turn.as_ref().map(NativeTurnId::as_str), rank],
                                |r| r.get::<_, i64>(0),
                            )
                            .optional()?;
                        match pos {
                            Some(pos) => ("pos", pos),
                            None => ("ordinal", i64::try_from(seq)?),
                        }
                    }
                }
            };
            let order = if reverse { "DESC" } else { "ASC" };
            let op = if reverse { "<" } else { ">" };
            let filter = if turn.is_some() { " AND p.turn_id=?5" } else { "" };
            let mut query = tx.prepare(&format!(
                "SELECT p.ordinal,p.pos,f.size FROM pages p JOIN facts f ON f.pos=p.pos
                    WHERE p.owner=?1 AND p.kind=?2 AND p.{key} {op} ?3 {filter} ORDER BY
                    p.{key} {order},p.pos {order} LIMIT ?4"
            ))?;
            let mut rows = if let Some(t) = turn {
                query.query(params![id.as_str(), kind, bound, limit + 1, t.as_str()])?
            } else {
                query.query(params![id.as_str(), kind, bound, limit + 1])?
            };
            let mut data = Vec::with_capacity(limit);
            let mut last = 0u64;
            let mut last_pos = 0u64;
            let mut next_cursor = None;
            while let Some(row) = rows.next()? {
                if data.len() == limit {
                    let rank = tx.query_row(
                        "SELECT count(*) FROM pages WHERE owner=?1 AND kind=?2 AND ordinal=?3 AND
                    pos<?4 AND (?5 IS NULL OR turn_id=?5)",
                        params![id.as_str(), kind, last, last_pos, turn.as_ref().map(NativeTurnId::as_str)],
                        |row| row.get(0),
                    )?;
                    next_cursor = Some(cursor.next(last, rank));
                    break;
                }
                last = row.get(0)?;
                last_pos = row.get(1)?;
                let line = read::fact(&mut file, last_pos, row.get(2)?)?;
                ensure!(line.session_id() == Some(id), "wrong page owner");
                data.push(extract(line)?);
            }
            if reverse {
                data.reverse();
            }
            Ok(Page { data, next_cursor })
        })
    }
}
