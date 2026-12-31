//! Indexed ownership traversal for usage attribution. Resolving one family
//! must not depend on unrelated sessions' metadata or journal availability.

use super::*;

pub(crate) struct UsageSource {
    pub(crate) id: SessionId,
    pub(crate) parent: Option<SessionId>,
    pub(crate) updated_at: chrono::DateTime<Utc>,
    pub(crate) rollout_path: Option<PathBuf>,
}

impl Database {
    /// Walk both directions on agent edges so a nested caller also finds
    /// sibling agents and legacy independent journals. UNION deduplicates
    /// visits and terminates even when a damaged parent chain contains a cycle.
    pub(crate) fn usage_sources(&self, id: SessionId) -> Result<Vec<UsageSource>> {
        let conn = self.conn.lock().expect("database mutex poisoned");
        let mut query = conn.prepare_cached(
            "WITH RECURSIVE family(id) AS (
                VALUES (?1)
                UNION
                SELECT s.parent_session_id FROM family f JOIN sessions s ON s.id = f.id
                WHERE s.agent_path IS NOT NULL AND s.parent_session_id IS NOT NULL
                UNION
                SELECT s.id FROM family f JOIN sessions s ON s.parent_session_id = f.id
                WHERE s.agent_path IS NOT NULL
             )
             SELECT s.id, CASE WHEN s.agent_path IS NOT NULL THEN s.parent_session_id END,
                    s.updated_at, NULLIF(s.rollout_path, '')
             FROM family f JOIN sessions s ON s.id = f.id",
        )?;
        let rows = query.query_map([id.as_str()], |row| {
            Ok(UsageSource {
                id: parse_session_id_column(row.get(0)?, /*column*/ 0)?,
                parent: row
                    .get::<_, Option<String>>(1)?
                    .map(|id| parse_session_id_column(id, /*column*/ 1))
                    .transpose()?,
                updated_at: Utc
                    .timestamp_opt(row.get(2)?, 0)
                    .single()
                    .unwrap_or_else(Utc::now),
                rollout_path: row.get::<_, Option<String>>(3)?.map(PathBuf::from),
            })
        })?;
        let mut sources = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        sources.retain(|source| {
            !source
                .rollout_path
                .as_deref()
                .is_some_and(|path| self.nested_home_journal(path))
        });
        Ok(sources)
    }
}
