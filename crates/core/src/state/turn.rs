use devo_protocol::{PendingInputItem, TurnKind};

#[derive(Debug)]
pub(crate) struct TurnState {
    pub pending_input: Vec<PendingInputItem>,
}

impl TurnState {
    pub fn new(_kind: TurnKind) -> Self {
        Self {
            pending_input: Vec::new(),
        }
    }

    pub fn push_pending_input(&mut self, item: PendingInputItem) {
        self.pending_input.push(item);
    }

    pub fn take_pending_input(&mut self) -> Vec<PendingInputItem> {
        std::mem::take(&mut self.pending_input)
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use pretty_assertions::assert_eq;

    use super::*;

    fn sample_item(text: &str) -> PendingInputItem {
        PendingInputItem::new(
            devo_protocol::PendingInputKind::UserText { text: text.into() },
            /*metadata*/ None,
            Utc::now(),
        )
    }

    #[test]
    fn drains_each_batch_once_in_fifo_order() {
        let mut state = TurnState::new(TurnKind::Regular);
        for batch in [&[][..], &["test"], &["a", "b", "c"], &["a", "a"]] {
            let expected: Vec<_> = batch.iter().copied().map(sample_item).collect();
            for item in &expected {
                state.push_pending_input(item.clone());
            }
            let taken = state.take_pending_input();
            assert_eq!(
                serde_json::to_value(taken).unwrap(),
                serde_json::to_value(expected).unwrap()
            );
            assert!(state.take_pending_input().is_empty());
        }
    }
}
