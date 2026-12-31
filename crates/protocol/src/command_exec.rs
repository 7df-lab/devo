use std::path::PathBuf;

use schemars::JsonSchema;
use serde::Deserialize;
use serde::Serialize;
use ts_rs::TS;

use crate::SessionId;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecTerminalSize {
    pub rows: u16,
    pub cols: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CommandExecProgram {
    OneShot { command: String },
    InteractiveShell,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    pub process_id: String,
    pub cwd: Option<PathBuf>,
    pub program: CommandExecProgram,
    pub size: Option<CommandExecTerminalSize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecResult {
    pub process_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecWriteParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    pub process_id: String,
    pub delta_base64: Option<String>,
    #[serde(default)]
    pub close_stdin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecWriteResult {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecResizeParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    pub process_id: String,
    pub size: CommandExecTerminalSize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecResizeResult {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecTerminateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    pub process_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecTerminateResult {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum CommandExecOutputStream {
    Pty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecOutputDeltaPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    pub process_id: String,
    pub stream: CommandExecOutputStream,
    pub delta_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommandExecExitedPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    pub process_id: String,
    pub exit_code: Option<i32>,
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use serde::de::DeserializeOwned;
    use serde_json::{Value, json};

    use super::*;

    fn assert_command_wire<T>(message: T, mut wire: Value, session_id: Option<SessionId>)
    where
        T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
    {
        if let Some(id) = session_id {
            wire["session_id"] = json!(id.to_string());
        }
        assert_eq!(serde_json::to_value(&message).unwrap(), wire);
        assert_eq!(serde_json::from_value::<T>(wire).unwrap(), message);
    }

    #[test]
    fn command_programs_omit_absent_sessions_and_keep_nullable_size() {
        #[cfg(unix)]
        let cwd = "/tmp";
        #[cfg(windows)]
        let cwd = r"C:\tmp";
        for session_id in [None, Some(SessionId::new())] {
            for (program, size, program_wire, size_wire) in [
                (
                    CommandExecProgram::InteractiveShell,
                    Some(CommandExecTerminalSize {
                        rows: 24,
                        cols: 120,
                    }),
                    json!({"type": "interactive_shell"}),
                    json!({"rows": 24, "cols": 120}),
                ),
                (
                    CommandExecProgram::OneShot {
                        command: "pwd".into(),
                    },
                    None,
                    json!({"type": "one_shot", "command": "pwd"}),
                    Value::Null,
                ),
            ] {
                assert_command_wire(
                    CommandExecParams {
                        session_id,
                        process_id: "shell-1".into(),
                        cwd: Some(cwd.into()),
                        program,
                        size,
                    },
                    json!({"process_id": "shell-1", "cwd": cwd, "program": program_wire, "size": size_wire}),
                    session_id,
                );
            }
        }
    }

    #[test]
    fn command_notifications_preserve_session_scope_and_payload() {
        for session_id in [None, Some(SessionId::new())] {
            assert_command_wire(
                CommandExecOutputDeltaPayload {
                    session_id,
                    process_id: "shell-1".into(),
                    stream: CommandExecOutputStream::Pty,
                    delta_base64: "SGVsbG8K".into(),
                },
                json!({"process_id": "shell-1", "stream": "pty", "delta_base64": "SGVsbG8K"}),
                session_id,
            );
            assert_command_wire(
                CommandExecExitedPayload {
                    session_id,
                    process_id: "shell-1".into(),
                    exit_code: Some(0),
                },
                json!({"process_id": "shell-1", "exit_code": 0}),
                session_id,
            );
        }
    }
}
