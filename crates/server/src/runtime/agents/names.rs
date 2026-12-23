use super::*;

/// Hold an address from selection through registry publication. Dropping a
/// failed or canceled spawn releases the address without an async cleanup task.
pub(super) struct NameReservation<'a> {
    runtime: &'a ServerRuntime,
    key: (SessionId, String),
}

impl Drop for NameReservation<'_> {
    fn drop(&mut self) {
        self.runtime
            .pending_agent_names
            .lock()
            .expect("pending agent names poisoned")
            .remove(&self.key);
    }
}

impl ServerRuntime {
    pub(super) async fn reserve_agent_name(
        &self,
        parent: SessionId,
        child: SessionId,
        requested: Option<&str>,
    ) -> Result<(String, NameReservation<'_>), ToolCallError> {
        // Select and claim together. Neither lock spans journal writes, actor
        // creation or model startup, so unrelated children can run in parallel.
        let registries = self.agent_registries.lock().await;
        let mut pending = self
            .pending_agent_names
            .lock()
            .expect("pending agent names poisoned");
        let mut used = HashSet::new();
        if let Some(registry) = registries.get(&parent) {
            used.extend(registry.agents.values().map(|meta| meta.nickname.as_str()));
        }
        used.extend(
            pending
                .iter()
                .filter(|(id, _)| *id == parent)
                .map(|(_, name)| name.as_str()),
        );
        let name = match requested.map(str::trim).filter(|name| !name.is_empty()) {
            Some(name) if used.contains(name) => {
                return Err(ToolCallError::InvalidInput(format!(
                    "agent name already in use: {name}"
                )));
            }
            Some(name) => name.to_string(),
            None => {
                let count = AGENT_NAME_ADJECTIVES.len() * AGENT_NAME_NOUNS.len();
                let start = generated_name_start_index(child, count);
                (0..count)
                    .map(|offset| {
                        let index = (start + offset) % count;
                        let adjective = AGENT_NAME_ADJECTIVES[index / AGENT_NAME_NOUNS.len()];
                        let noun = AGENT_NAME_NOUNS[index % AGENT_NAME_NOUNS.len()];
                        format!("{adjective}-{noun}")
                    })
                    .find(|candidate| !used.contains(candidate.as_str()))
                    .ok_or_else(|| {
                        ToolCallError::InvalidInput(
                            "no unique generated agent names available".to_string(),
                        )
                    })?
            }
        };
        let key = (parent, name.clone());
        pending.insert(key.clone());
        Ok((name, NameReservation { runtime: self, key }))
    }
}
