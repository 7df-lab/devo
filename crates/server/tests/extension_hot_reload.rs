use devo_server::{ClientTransportKind, TestRuntime};
use pretty_assertions::assert_eq;
use serde_json::json;

#[tokio::test]
async fn native_mcp_list_observes_toml_added_and_removed_after_startup() {
    let home = tempfile::tempdir().expect("Devo home");
    let runtime = TestRuntime::noop()
        .with_mcp_file_reload()
        .runtime(home.path());
    let (outbound, _notifications) = devo_server::test_outbound_channel(128);
    let connection = runtime
        .register_connection(ClientTransportKind::Stdio, outbound)
        .await;
    let response = runtime
        .handle_incoming(
            connection,
            json!({
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "_meta": {"devo": {"protocol": "native"}}
                },
            }),
        )
        .await
        .expect("initialize");
    assert!(response.get("error").is_none());

    let config_file = home.path().join("config.toml");
    let mut store =
        devo_core::AppConfigStore::load(home.path().to_path_buf(), None).expect("open user config");
    let record = devo_core::mcp_server_record_for_cli(
        "live",
        devo_core::McpTransportConfig::Stdio {
            command: vec!["__devo_mcp_not_started_test__".into()],
            cwd: None,
            env: Default::default(),
            env_vars: Vec::new(),
        },
    );
    store.upsert_mcp_server(record).expect("save MCP record");
    let request = |id| json!({"id": id, "method": "mcp/list", "params": {}});
    let expected = json!({"servers": [{"name":"live", "status":"not_started", "toolCount":0}]});
    let response = runtime
        .handle_incoming(connection, request(2))
        .await
        .expect("list added MCP");
    assert_eq!(response["result"], expected);

    let saved_config = std::fs::read(&config_file).expect("read valid config");
    std::fs::write(&config_file, "[mcp_servers.live").expect("write incomplete config");
    let response = runtime
        .handle_incoming(connection, request(3))
        .await
        .expect("list through incomplete write");
    assert_eq!(response["result"], expected);

    std::fs::write(&config_file, saved_config).expect("restore valid config");
    store.remove_mcp_server("live").expect("remove MCP record");
    let response = runtime
        .handle_incoming(connection, request(4))
        .await
        .expect("list removed MCP");
    assert_eq!(response["result"], json!({"servers": []}));

    let settings_file = home.path().join("settings.json");
    std::fs::write(
        &settings_file,
        json!({
            "mcpServers": {
                "legacy": {"type": "http", "url": "http://127.0.0.1:1/mcp"}
            }
        })
        .to_string(),
    )
    .expect("write TUI MCP registration");
    let expected = json!({"servers": [{"name":"legacy", "status":"not_started", "toolCount":0}]});
    let response = runtime
        .handle_incoming(connection, request(5))
        .await
        .expect("list TUI MCP");
    assert_eq!(response["result"], expected);

    std::fs::write(&settings_file, "{").expect("write incomplete TUI settings");
    let response = runtime
        .handle_incoming(connection, request(6))
        .await
        .expect("list through incomplete TUI write");
    assert_eq!(response["result"], expected);

    std::fs::remove_file(&settings_file).expect("remove TUI settings");
    let response = runtime
        .handle_incoming(connection, request(7))
        .await
        .expect("list after actual removal");
    assert_eq!(response["result"], json!({"servers": []}));
}
