use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use pretty_assertions::assert_eq;
use tempfile::TempDir;
use tokio::time::timeout;

#[path = "support/subagent_lifecycle.rs"]
mod support;

use support::{
    ScriptedProvider, build_runtime, initialize_connection, message_texts, request_agent_close,
    request_agent_list, request_agent_send_message, spawn_child, start_parent_session,
    wait_for_session_notification,
};

/// Keep the real hook open until the test observes the follow-up receipt.
fn gated_start_hook() -> Result<TempDir> {
    let home = TempDir::new()?;
    let script = home.path().join("startup.cjs");
    std::fs::write(
        &script,
        r#"
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(__dirname, 'started'), '');
const deadline = Date.now() + 12000;
const timer = setInterval(() => {
    if (Date.now() >= deadline || !fs.existsSync(__filename) || fs.existsSync(path.join(__dirname, 'release'))) {
        clearInterval(timer);
        if (fs.existsSync(path.join(__dirname, 'reject'))) process.exitCode = 2;
    }
}, 10);
"#,
    )?;
    // The hook's cwd lives in its JSON input. Avoid quoting a Windows
    // temporary path through both TOML and cmd.exe /C.
    let loader = "require(require('path').join(JSON.parse(require('fs').readFileSync(0,'utf8')).cwd,'startup.cjs'))";
    #[cfg(windows)]
    let command = format!("node -e {loader}");
    #[cfg(unix)]
    let command = format!("node -e \"{loader}\"");
    let command = serde_json::to_string(&command)?;
    std::fs::write(
        home.path().join("config.toml"),
        format!(
            r#"[[hooks.SubagentStart]]
[[hooks.SubagentStart.hooks]]
type = "command"
command = {command}
timeout = 15
"#
        ),
    )?;
    Ok(home)
}

async fn wait_for_start_hook(home: &TempDir) -> Result<()> {
    timeout(Duration::from_secs(5), async {
        while !home.path().join("started").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("SubagentStart hook did not start")
}

#[tokio::test]
async fn follow_up_during_start_hook_waits_behind_the_assignment() -> Result<()> {
    let home = gated_start_hook()?;
    let provider = Arc::new(ScriptedProvider::for_agent_tasks([
        ScriptedProvider::completed("initial result"),
        ScriptedProvider::completed("follow-up result"),
    ]));
    let runtime = build_runtime(home.path(), Arc::clone(&provider) as _)?;
    let (connection, mut notifications) = initialize_connection(&runtime).await?;
    let parent = start_parent_session(&runtime, connection, home.path()).await?;
    let child = spawn_child(&runtime, connection, parent)
        .await?
        .child_session_id;
    wait_for_start_hook(&home).await?;
    let receipt = timeout(
        Duration::from_secs(3),
        request_agent_send_message(&runtime, connection, parent, child, "also review tests"),
    )
    .await
    .context("a hook must not block a follow-up receipt")??;
    assert!(receipt.delivered);
    let roster = request_agent_list(&runtime, connection, parent).await?;
    let calls_during_hook = provider.task_stream_calls();
    std::fs::write(home.path().join("release"), "")?;
    assert_eq!(
        (roster.agents[0].status.as_str(), calls_during_hook),
        ("spawning", 0)
    );
    for _ in 0..2 {
        wait_for_session_notification(&mut notifications, "turn/completed", child).await?;
    }
    let tasks: Vec<_> = provider
        .task_requests()
        .iter()
        .map(|request| {
            message_texts(request)
                .into_iter()
                .filter(|text| {
                    text.contains("review the current changes")
                        || text.contains("also review tests")
                })
                .map(|text| text.lines().last().unwrap().to_owned())
                .collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(
        tasks,
        vec![
            vec!["review the current changes"],
            vec!["review the current changes", "also review tests"],
        ]
    );
    let roster = request_agent_list(&runtime, connection, parent).await?;
    assert_eq!(roster.agents[0].status.as_str(), "completed");
    Ok(())
}

#[tokio::test]
async fn rejected_start_discards_assignment_and_follow_up_without_calling_child_model() -> Result<()>
{
    let home = gated_start_hook()?;
    let provider = Arc::new(ScriptedProvider::new([ScriptedProvider::completed(
        "acknowledged startup failure",
    )]));
    let runtime = build_runtime(home.path(), Arc::clone(&provider) as _)?;
    let (connection, mut notifications) = initialize_connection(&runtime).await?;
    let parent = start_parent_session(&runtime, connection, home.path()).await?;
    let child = spawn_child(&runtime, connection, parent)
        .await?
        .child_session_id;
    wait_for_start_hook(&home).await?;
    request_agent_send_message(&runtime, connection, parent, child, "follow-up").await?;
    std::fs::write(home.path().join("reject"), "")?;
    std::fs::write(home.path().join("release"), "")?;
    wait_for_session_notification(&mut notifications, "turn/completed", parent).await?;
    let roster = request_agent_list(&runtime, connection, parent).await?;
    let requests = provider.requests();
    assert_eq!(
        (roster.agents[0].status.as_str(), requests.len()),
        ("failed", 1)
    );
    assert!(
        message_texts(&requests[0])
            .iter()
            .any(|text| text.contains("failed to start"))
    );
    assert!(
        request_agent_send_message(&runtime, connection, parent, child, "late")
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn closing_during_start_discards_both_queued_inputs() -> Result<()> {
    let home = gated_start_hook()?;
    let provider = Arc::new(ScriptedProvider::pending_agent_tasks());
    let runtime = build_runtime(home.path(), Arc::clone(&provider) as _)?;
    let (connection, _notifications) = initialize_connection(&runtime).await?;
    let parent = start_parent_session(&runtime, connection, home.path()).await?;
    let child = spawn_child(&runtime, connection, parent)
        .await?
        .child_session_id;
    wait_for_start_hook(&home).await?;
    request_agent_send_message(&runtime, connection, parent, child, "follow-up").await?;
    let closed = timeout(
        Duration::from_secs(3),
        request_agent_close(&runtime, connection, parent, child),
    )
    .await
    .context("close must not wait for the hook")??;
    std::fs::write(home.path().join("release"), "")?;
    let queue = runtime
        .handle_incoming(
            connection,
            serde_json::json!({
                "id": 3, "method": "session/queue/list", "params": {"sessionId": child}
            }),
        )
        .await
        .context("read child inbox")?;
    assert_eq!(queue["result"]["entries"], serde_json::json!([]));
    assert_eq!(
        (closed.status.as_str(), provider.task_stream_calls()),
        ("closed", 0)
    );
    Ok(())
}
