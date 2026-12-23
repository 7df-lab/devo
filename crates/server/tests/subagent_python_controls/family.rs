use super::*;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn nested_agent_can_discover_and_message_its_python_workers() -> Result<()> {
    let home = TempDir::new()?;
    let provider = Arc::new(ScriptedProvider::for_agent_tasks([
        ScriptedProvider::ipython_code_tool_call(
            r#"
from pathlib import Path
from rlm import host_request
import json
worker = await rlm.spawn('Review docs', name='reviewer')
other = await rlm.spawn('Review code', name='code-reviewer')
roster = await host_request('agent_observe.list')
children = [entry['sessionId'] for entry in roster['agents'] if entry['relationship'] == 'child']
try:
    receipt = await host_request('agent_message.send', {
        'receiver_role': 'child', 'receiver_name': 'reviewer', 'message': 'Verify the example'
    })
except RuntimeError as error:
    receipt = {'error': str(error)}
Path('workers.json').write_text(json.dumps({
    'children': children, 'target': receipt.get('targetSessionId'), 'queued': receipt.get('queued'),
    'error': receipt.get('error'),
}))
await rlm.end_turn()
"#,
        ),
        StreamScript::Pending,
        StreamScript::Pending,
    ]));
    let runtime = build_runtime(home.path(), provider.clone())?;
    let (connection, mut notifications) = initialize_connection(&runtime).await?;
    let parent = start_parent_session(&runtime, connection, home.path()).await?;
    let updated = runtime.handle_incoming(connection, json!({
        "id": 3, "method": "session/metadata/update",
        "params": {"sessionId": parent, "expectedVersion": 0, "settings": {"permissionProfile":"fullAccess"}}
    })).await.context("test workspace permissions")?;
    assert!(updated.get("error").is_none(), "{updated}");
    let lead = spawn_child_named(
        &runtime,
        parent,
        "Coordinate the reviews",
        Some("none"),
        Some("lead"),
    )
    .await?;
    let completed = wait_for_session_notification_with_timeout(
        &mut notifications,
        "turn/completed",
        lead.child_session_id,
        Duration::from_secs(/*secs*/ 15),
    )
    .await?;
    assert_eq!(
        completed["params"]["turn"]["status"], "completed",
        "{completed}"
    );
    let children = request_agent_list(&runtime, connection, lead.child_session_id)
        .await?
        .agents;
    let report: serde_json::Value =
        serde_json::from_slice(&std::fs::read(home.path().join("workers.json"))?)?;
    let ids: Vec<_> = children.iter().map(|child| child.session_id).collect();
    assert_eq!(ids.len(), 2);
    assert_eq!(
        report,
        json!({"children": ids, "target": ids[0], "queued": true, "error": null})
    );
    for child in children {
        request_agent_close(
            &runtime,
            connection,
            lead.child_session_id,
            &child.agent_nickname,
        )
        .await?;
    }
    Ok(())
}
