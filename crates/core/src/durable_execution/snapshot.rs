use std::fs::File;
use std::path::Path;

use devo_protocol::native::ids::{SessionId, TurnId};

use super::{ExecutionReplay, read_execution_replay_scoped};

/// A fixed prefix of an append-only journal, shared by both execution replay
/// passes. Writers may append new records while a reader scans the prefix.
pub struct ExecutionReplaySnapshot {
    pub(super) file: File,
    pub(super) len: u64,
}

impl ExecutionReplaySnapshot {
    /// Open under the journal writer lock to capture a committed boundary.
    /// Release the lock before scanning the file.
    pub fn open(path: &Path) -> std::io::Result<Self> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        Ok(Self { file, len })
    }

    /// Replay only the specified session's records through the captured end.
    pub fn read_for_session(
        self,
        turn_id: &TurnId,
        session_id: &SessionId,
    ) -> anyhow::Result<ExecutionReplay> {
        read_execution_replay_scoped(self, turn_id, Some(*session_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::durable_execution::ExecutionRecord;
    use crate::{InternalRecord, RolloutLine};
    use pretty_assertions::assert_eq;
    use std::io::Write;

    #[test]
    fn replay_does_not_consume_a_concurrent_append() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("journal.jsonl");
        let mut writer = File::create(&path)?;
        let session_id = SessionId::new();
        let turn = TurnId::new();
        let snapshot = ExecutionReplaySnapshot::open(&path)?;
        let checkpoint = RolloutLine::Internal {
            v: 2,
            timestamp: chrono::Utc::now(),
            session_id,
            turn_id: Some(turn),
            seq: 0,
            entry: InternalRecord::Execution {
                record: ExecutionRecord::PromptCheckpoint {
                    incorporated_input_ids: Vec::new(),
                    turn_input_indices: Vec::new(),
                    items: Vec::new(),
                    counters: None,
                },
            },
        };
        writeln!(writer, "{}", serde_json::to_string(&checkpoint)?)?;
        assert_eq!(
            snapshot.read_for_session(&turn, &session_id)?,
            ExecutionReplay::default(),
        );
        let next = ExecutionReplaySnapshot::open(&path)?;
        // A writer may be partway through a multibyte character. Neither
        // replay pass should even try to decode the later bytes.
        writer.write_all(&[0xe2, 0x82])?;
        assert!(next.read_for_session(&turn, &session_id)?.has_checkpoint);
        Ok(())
    }
}
