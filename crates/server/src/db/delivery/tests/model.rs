//! A small independent specification over event tuples, an ordered list,
//! receipts and consumption tombstones. It deliberately does not call any
//! production identity, queue, delivery or reconciliation helpers to predict
//! outcomes. SQLite is reopened on actual temporary files.
use super::*;
use pretty_assertions::assert_eq;
use proptest::prelude::*;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Source {
    Human,
    Agent(u8),
    Schedule(u8),
    Background(u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct Event {
    source: Source,
    sequence: u8,
}

impl Event {
    fn metadata(self) -> serde_json::Value {
        let event = format!("event-{}", self.sequence);
        let (source, sender) = match self.source {
            Source::Human => return json!({"clientUserMessageId":event}),
            Source::Agent(id) => ("agent", id),
            Source::Schedule(id) => ("schedule", id),
            Source::Background(id) => ("backgroundTask", id),
        };
        json!({
            "clientUserMessageId":event,
            "host_message_origin":{
                "eventId":event, "sender":format!("peer-{sender}"),
                "source":source, "delivery":"followUp"
            }
        })
    }

    // This fixture uses peer-N senders and event-N external IDs. The historical
    // untagged host key belongs to agents for this spelling.
    fn receipt_key(self) -> String {
        let event = format!("event-{}", self.sequence);
        match self.source {
            Source::Human => json!(["human", event]),
            Source::Agent(id) => json!(["host", format!("peer-{id}"), event]),
            Source::Schedule(id) => json!(["host", "schedule", format!("peer-{id}"), event]),
            Source::Background(id) => {
                json!(["host", "backgroundTask", format!("peer-{id}"), event])
            }
        }
        .to_string()
    }
}

#[derive(Clone, Debug)]
enum Op {
    Submit(Event),
    Consume(Event),
    Remove(usize),
    Edit(usize, HostMessageDelivery),
    Deliver,
    CrashAfterCommit,
    Stop,
    Recover,
    Restart,
}

fn operation() -> impl Strategy<Value = Op> {
    let event = (
        prop_oneof![
            Just(Source::Human),
            (0..2u8).prop_map(Source::Agent),
            (0..2u8).prop_map(Source::Schedule),
            (0..2u8).prop_map(Source::Background),
        ],
        0..2u8,
    )
        .prop_map(|(source, sequence)| Event { source, sequence });
    prop_oneof![
        8 => event.prop_map(Op::Submit),
        2 => (0..2u8,0..2u8).prop_map(|(id,sequence)| Op::Consume(Event{source:Source::Background(id),sequence})),
        2 => (0..5usize).prop_map(Op::Remove),
        3 => (0..5usize,prop_oneof![Just(HostMessageDelivery::Steer),Just(HostMessageDelivery::FollowUp)])
             .prop_map(|(at,mode)| Op::Edit(at,mode)),
        2 => Just(Op::Deliver),
        2 => Just(Op::CrashAfterCommit),
        1 => Just(Op::Stop),
        1 => Just(Op::Recover),
        1 => Just(Op::Restart),
    ]
}

struct Waiting {
    event: Event,
    id: ItemId,
    text: String,
    mode: Option<HostMessageDelivery>,
}

#[derive(Default)]
struct Model {
    fifo: Vec<Waiting>,
    receipts: HashMap<Event, (ItemId, Option<TurnId>)>,
    consumed: HashSet<Event>,
    paused: bool,
}

impl Model {
    fn submit(&mut self, event: Event, id: ItemId, text: String) -> bool {
        if self.consumed.contains(&event) || self.receipts.contains_key(&event) {
            return false;
        }
        self.receipts.insert(event, (id, None));
        self.fifo.push(Waiting {
            event,
            id,
            text,
            mode: None,
        });
        if event.source == Source::Human {
            self.paused = false;
        }
        true
    }

    fn consume(&mut self, event: Event) -> InboxConsumption {
        if self.consumed.contains(&event) {
            return InboxConsumption::AlreadyConsumed;
        }
        if let Some(at) = self.fifo.iter().position(|w| w.event == event) {
            self.fifo.remove(at);
        } else if self.receipts.contains_key(&event) {
            return InboxConsumption::AlreadyDelivered;
        }
        self.consumed.insert(event);
        InboxConsumption::Consumed
    }

    fn check(&self, db: &Database, session: SessionId) -> Result<()> {
        assert_eq!(db.inbox_paused(session)?, self.paused);
        let expected: Vec<_> = self
            .fifo
            .iter()
            .map(|entry| {
                let mut metadata = entry.event.metadata();
                if let Some(mode) = entry.mode {
                    metadata["inboxDelivery"] = json!(mode);
                }
                (
                    entry.id,
                    json!({"type":"user_text","text":entry.text}),
                    Some(metadata),
                )
            })
            .collect();
        let actual: Vec<_> = db
            .list_pending(&session, QueueType::Turn)?
            .into_iter()
            .map(|i| (i.id, json!(i.kind), i.metadata))
            .collect();
        assert_eq!(actual, expected);
        assert_eq!(db.count_pending(&session, QueueType::Steer)?, 0);
        let conn = db.conn.lock().unwrap();
        let receipts = conn.prepare(
            "SELECT event_key,pending_input_id,delivered_turn_id FROM inbox_receipts WHERE session_id=?1",
        )?.query_map([session.as_str()],|r| Ok((
            r.get::<_,String>(0)?,
            (ItemId::from_string(r.get(1)?),r.get::<_,Option<String>>(2)?.map(TurnId::from_string)),
        )))?.collect::<rusqlite::Result<HashMap<_,_>>>()?;
        assert_eq!(
            receipts,
            self.receipts
                .iter()
                .map(|(k, v)| (k.receipt_key(), *v))
                .collect::<HashMap<_, _>>()
        );
        let consumed = conn
            .prepare("SELECT event_key FROM inbox_consumptions WHERE session_id=?1")?
            .query_map([session.as_str()], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        assert_eq!(
            consumed,
            self.consumed
                .iter()
                .map(|k| k.receipt_key())
                .collect::<HashSet<_>>()
        );
        let claims: usize =
            conn.query_row("SELECT COUNT(*) FROM queue_steer_receipts", [], |row| {
                row.get(0)
            })?;
        assert_eq!(claims, 0);
        Ok(())
    }
}

fn verify(operations: Vec<Op>) -> Result<()> {
    let (dir, mut db, session) = database();
    let mut model = Model::default();
    let mut journal = Vec::new();
    for (step, op) in operations.into_iter().enumerate() {
        let mut restart = matches!(op, Op::Restart);
        let text = format!("body-{step}");
        match op {
            Op::Submit(event) => {
                let mut candidate = input(&text);
                candidate.metadata = Some(event.metadata());
                let effect = if event.source == Source::Human {
                    AdmissionEffect::Human { supersedes: None }
                } else {
                    AdmissionEffect::Preserve
                };
                assert_eq!(
                    db.admit_with_effect(&session, &candidate, effect)?,
                    model.submit(event, candidate.id, text)
                );
            }
            Op::Consume(event) => {
                let live = db
                    .list_pending(&session, QueueType::Turn)?
                    .into_iter()
                    .find(|i| i.admission_key() == event.receipt_key())
                    .map(|i| i.id);
                assert_eq!(
                    db.consume_inbox_completion(&session, &event.receipt_key(), live)?,
                    model.consume(event)
                );
            }
            Op::Remove(at) => {
                if at < model.fifo.len() {
                    let id = model.fifo.remove(at).id;
                    assert!(db.remove_pending_by_id(&session, QueueType::Turn, &id)?);
                }
            }
            Op::Edit(at, mode) => {
                if let Some(entry) = model.fifo.get_mut(at) {
                    let mut item = db.list_pending(&session, QueueType::Turn)?.remove(at);
                    item.kind = PendingInputKind::UserText { text: text.clone() };
                    item.set_delivery(mode);
                    assert!(db.update_pending_content(&session, QueueType::Turn, &item)?);
                    entry.mode = Some(mode);
                    entry.text = text;
                }
            }
            Op::Deliver | Op::CrashAfterCommit => {
                if !model.paused && !model.fifo.is_empty() {
                    let turn = TurnId::new();
                    let head = model.fifo.remove(0);
                    model.receipts.insert(head.event, (head.id, Some(turn)));
                    let input = db.list_pending(&session, QueueType::Turn)?.remove(0);
                    journal.push(evidence(&input, turn));
                    if matches!(op, Op::CrashAfterCommit) {
                        restart = true;
                    } else {
                        db.complete_inbox_delivery(&session, &input, &turn)?;
                    }
                }
            }
            Op::Stop => {
                db.pause_inbox(session, /*active*/ None)?;
                model.paused = true;
            }
            Op::Recover => {
                db.release_inbox(session, /*supersedes*/ None)?;
                model.paused = false;
            }
            Op::Restart => {}
        }
        if restart {
            drop(db);
            db = Database::open(dir.path().join("delivery.db"))?;
            db.reconcile_inbox(&session, /*history*/ None, &journal)?;
        }
        model.check(&db, session)?;
    }
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]
    #[test]
    fn inbox_matches_reference_after_every_operation(ops in prop::collection::vec(operation(),1..48)) {
        verify(ops).unwrap();
    }
}
