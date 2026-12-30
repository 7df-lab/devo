use super::*;
use devo_core::{ContentBlock, InboxDelivery, Role, SessionConfig};
use devo_protocol::PromptImagePart;
use devo_protocol::native::item::UserInput;
use devo_protocol::native::turn::TurnKind;
use pretty_assertions::assert_eq;

fn delivery(turn_id: TurnId, id: ItemId, text: &str) -> (TurnId, InboxDelivery) {
    (
        turn_id,
        InboxDelivery {
            admission_key: id.to_string(),
            leaf_epoch: 1,
            input: RecoveryInput {
                receipt_key: None,
                item_id: id,
                content: vec![UserInput::Text {
                    text: "display".into(),
                }],
                prompt_text: text.into(),
                prompt_messages: Vec::new(),
                prompt_images: Vec::new(),
            },
        },
    )
}

#[test]
fn recovery_appends_only_missing_materializations_and_only_to_the_prompt() {
    let turn = TurnId::new();
    let first = ItemId::new();
    let second = ItemId::new();
    let third = ItemId::new();
    let mut attachment = delivery(turn, third, "fallback");
    attachment.1.input.prompt_messages = vec!["expanded".into(), "second part".into()];
    attachment.1.input.prompt_images.push(PromptImagePart {
        mime_type: "image/png".into(),
        data_base64: "aW1hZ2U=".into(),
    });
    let history = CanonicalHistory {
        inbox_deliveries: vec![
            delivery(turn, first, "same text"),
            delivery(TurnId::new(), ItemId::new(), "sibling turn"),
            delivery(turn, second, "same text"),
            attachment,
        ],
        ..Default::default()
    };
    let mut core = SessionState::new(SessionConfig::default(), std::env::temp_dir());
    core.push_message(Message::user("display"));
    let checkpoint = vec![
        Message::user("same text"),
        Message::assistant_text("response"),
    ];
    let old_transcript = core.messages.clone();
    for _ in 0..2 {
        let inputs = RecoveryInputs::select(turn, history.clone(), &[first], Vec::new()).unwrap();
        assert!(inputs.unprojected_legacy.is_empty());
        let mode = inputs.restore_prompt(
            &mut core,
            &[],
            /*snapshot*/ None,
            Some(checkpoint.clone()),
        );
        assert_eq!(
            mode,
            TurnInputMode::Recovery {
                input_start: 2,
                input_ids: vec![second, third],
            }
        );
        assert_eq!(core.messages, old_transcript);
        assert_eq!(
            core.prompt_source_messages(),
            &[
                Message::user("same text"),
                Message::assistant_text("response"),
                Message::user("same text"),
                Message {
                    role: Role::User,
                    content: vec![
                        ContentBlock::Text {
                            text: "expanded".into()
                        },
                        ContentBlock::Text {
                            text: "second part".into()
                        },
                        ContentBlock::Image {
                            mime_type: "image/png".into(),
                            data_base64: "aW1hZ2U=".into(),
                        },
                    ],
                },
            ]
        );
    }
    let acknowledged =
        RecoveryInputs::select(turn, history, &[first, second, third], Vec::new()).unwrap();
    assert!(acknowledged.is_empty());
}

#[test]
fn before_first_checkpoint_recovery_replaces_display_projection_by_identity() {
    let turn = TurnId::new();
    let id = ItemId::new();
    let mut current = delivery(turn, id, "fallback");
    current.1.input.prompt_messages = vec!["expanded".into(), "more".into()];
    let history = CanonicalHistory {
        inbox_deliveries: vec![current],
        ..Default::default()
    };
    let rows = [(TurnId::new(), ItemId::new()), (turn, id)].map(|(owner, item_id)| {
        PersistedTurnItem::new(
            owner,
            TurnKind::Regular,
            item_id,
            Item::UserMessage {
                origin: None,
                client_user_message_id: None,
                content: vec![UserInput::Text {
                    text: "display".into(),
                }],
                entry: UserMessageEntry::TurnStart,
            },
        )
    });
    let mut core = SessionState::new(SessionConfig::default(), std::env::temp_dir());
    core.set_prompt_messages(vec![Message::user("display"), Message::user("display")]);
    let pending = RecoveryInputs::select(turn, history, &[], Vec::new()).unwrap();
    let mode = pending.restore_prompt(
        &mut core, &rows, /*snapshot*/ None, /*checkpoint*/ None,
    );
    assert_eq!(
        mode,
        TurnInputMode::Recovery {
            input_start: 1,
            input_ids: vec![id]
        }
    );
    assert_eq!(
        core.prompt_source_messages(),
        &[
            Message::user("display"),
            Message::user("expanded"),
            Message::user("more")
        ]
    );
}

#[test]
fn invalid_delivery_order_or_duplicate_identity_is_not_replayed() {
    let turn = TurnId::new();
    let first = ItemId::new();
    let second = ItemId::new();
    let mut history = CanonicalHistory {
        inbox_deliveries: vec![delivery(turn, first, "a"), delivery(turn, second, "b")],
        ..Default::default()
    };
    assert!(RecoveryInputs::select(turn, history.clone(), &[second], Vec::new()).is_err());
    history.inbox_deliveries.push(delivery(turn, first, "c"));
    assert!(RecoveryInputs::select(turn, history, &[], Vec::new()).is_err());
}

#[test]
fn only_accepted_legacy_directives_can_require_projection() {
    let turn = TurnId::new();
    let old = ItemId::new();
    let current = ItemId::new();
    let history = CanonicalHistory {
        inbox_deliveries: vec![delivery(turn, current, "new")],
        ..Default::default()
    };
    let directive = delivery(turn, old, "legacy").1.input;
    let pending = RecoveryInputs::select(turn, history, &[], vec![directive]).unwrap();
    assert_eq!(pending.unprojected_legacy, HashSet::from([old]));
    assert_eq!(
        pending
            .pending
            .iter()
            .map(|entry| entry.item_id)
            .collect::<Vec<_>>(),
        vec![old, current]
    );
}

// The reference model has only an ordered list and a count of incorporated
// entries. The implementation folds journal records and reconciles by ItemId.
#[derive(Clone, Debug)]
enum Operation {
    Deliver,
    DeliverOtherTurn,
    Checkpoint,
    Compact,
    FailCheckpoint,
    Crash,
}

proptest::proptest! {
    #[test]
    fn delivery_suffix_matches_a_counting_model_after_every_operation(
        steps in proptest::collection::vec(
            proptest::prop_oneof![
                5 => proptest::strategy::Just(Operation::Deliver),
                1 => proptest::strategy::Just(Operation::DeliverOtherTurn),
                2 => proptest::strategy::Just(Operation::Checkpoint),
                1 => proptest::strategy::Just(Operation::Compact),
                1 => proptest::strategy::Just(Operation::FailCheckpoint),
                2 => proptest::strategy::Just(Operation::Crash),
            ],
            1..40,
        )
    ) {
        use devo_core::durable_execution::{ExecutionRecord, ExecutionReplay};
        use proptest::prop_assert_eq;
        let mut history = CanonicalHistory::default();
        let turn = TurnId::new();
        let sibling = TurnId::new();
        let mut replay = ExecutionReplay::default();
        let mut journal = Vec::new();
        let mut ordered = Vec::new();
        let mut acknowledged = 0;
        for step in steps {
            match step {
                Operation::Deliver | Operation::DeliverOtherTurn => {
                    let id = ItemId::new();
                    let owner = if matches!(step, Operation::Deliver) {
                        ordered.push(id);
                        turn
                    } else {
                        sibling
                    };
                    history.inbox_deliveries.push(delivery(owner, id, "identical"));
                }
                Operation::Checkpoint | Operation::Compact | Operation::FailCheckpoint => {
                    let missing = RecoveryInputs::select(turn, history.clone(), &replay.incorporated_input_ids, Vec::new()).unwrap();
                    let mut incorporated = replay.incorporated_input_ids.clone();
                    incorporated.extend(missing.pending.iter().map(|entry| entry.item_id));
                    let record = if matches!(step, Operation::Compact) {
                        ExecutionRecord::PromptCheckpoint {
                            incorporated_input_ids: incorporated,
                            items: vec![devo_core::ResponseItem::Message(Message::assistant_text("summary"))],
                            turn_input_indices: Vec::new(),
                            counters: None,
                        }
                    } else {
                        ExecutionRecord::LegCheckpoint {
                            from: replay.items.len(),
                            incorporated_input_ids: incorporated,
                            items: missing.pending.into_iter().map(|entry| {
                                devo_core::ResponseItem::Message(Message::user(entry.prompt_text))
                            }).collect(),
                            turn_input_indices: Vec::new(),
                            counters: None,
                        }
                    };
                    // A failed write discards the speculative replay.
                    let mut staged = replay.clone();
                    staged.apply(&record).unwrap();
                    if !matches!(step, Operation::FailCheckpoint) {
                        acknowledged = ordered.len();
                        replay = staged;
                        journal.push(serde_json::to_vec(&record).unwrap());
                    }
                }
                Operation::Crash => {
                    replay = ExecutionReplay::default();
                    for record in &journal {
                        replay.apply(&serde_json::from_slice(record).unwrap()).unwrap();
                    }
                }
            }
            prop_assert_eq!(replay.incorporated_input_ids.as_slice(), &ordered[..acknowledged]);
            let resolved = RecoveryInputs::select(turn, history.clone(), &replay.incorporated_input_ids, Vec::new()).unwrap();
            let suffix: Vec<_> = resolved.pending.iter().map(|entry| entry.item_id).collect();
            prop_assert_eq!(suffix.as_slice(), &ordered[acknowledged..]);
        }
    }
}
