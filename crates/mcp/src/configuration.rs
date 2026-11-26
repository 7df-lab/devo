//! Apply persisted MCP records without disturbing unchanged transports.

use std::collections::BTreeMap;
use std::sync::Arc;

use super::{McpConfig, McpServerId, McpStartupState, OperationSlot, RmcpMcpManager, empty_status};

impl RmcpMcpManager {
    pub(super) async fn apply_config(&self, next: McpConfig) -> Vec<McpServerId> {
        let _gate = self.operation_gate.lock().await;
        let mut current = self.config.write().await;
        if *current == next {
            return Vec::new();
        }

        let before = current
            .servers
            .iter()
            .map(|record| (&record.id, record))
            .collect::<BTreeMap<_, _>>();
        let after = next
            .servers
            .iter()
            .map(|record| (&record.id, record))
            .collect::<BTreeMap<_, _>>();
        let mut operations = self.operations.write().await;
        let mut clients = self.clients.write().await;
        let mut tools = self.tool_cache.write().await;
        let mut statuses = self.statuses.write().await;
        let mut changed = Vec::new();

        for id in before
            .keys()
            .chain(after.keys().filter(|id| !before.contains_key(*id)))
        {
            if before.get(id) == after.get(id) {
                continue;
            }
            changed.push((*id).clone());
            if let Some(slot) = operations.remove(*id) {
                slot.invalidate();
                slot.completed.notify_waiters();
            }
            clients.remove(*id);
            tools.remove(*id);
            statuses.remove(*id);
            if let Some(record) = after.get(id) {
                let startup_state = if record.enabled {
                    McpStartupState::NotStarted
                } else {
                    McpStartupState::Disabled
                };
                operations.insert((*id).clone(), Arc::new(OperationSlot::default()));
                statuses.insert((*id).clone(), empty_status((*id).clone(), startup_state));
            }
        }
        *current = next;
        changed
    }
}
