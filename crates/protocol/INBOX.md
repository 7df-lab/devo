# Inbox ownership and turn recovery

This document accompanies the [Native contract](README.md#turn-and-recovery-methods).
It describes the implemented behavior. The last section lists verification limits.

## Stop, Recover and Send

Stop interrupts live execution and pauses dispatch, including while idle. A
persistent pause survives restarts. Opening a session with twenty waiters three
days later displays those waiters. Inspection, reconnect, cold load, queue
edits and background notifications cannot release a pause or abandon recovery.

Bare `/recover` tries the previous unfinished turn first. Successful recovery
allows eligible waiting work to follow in order. If continuation is unavailable
or fails, proceed with eligible waiters whenever ownership is safe. A newer
Stop wins. Return `nothing` only when neither opportunity exists. An unsafe
storage boundary can produce an error. `resumed` identifies the original
turn and `queued` requests scheduling. Neither promises completion.

`session/recover` accepts only `sessionId` and `idempotencyKey`. TUI and
Desktop reject arguments. The strict `turn/resume` additionally requires
the expected turn and recovery revision. Old persisted instructions remain
readable, including records requiring confirmation by a matching command
receipt. No command accepts fresh recovery input.

A fresh ordinary human Send abandons the previous opportunity, appends at the
tail and wakes the entire FIFO. In the example, messages 1 through 20 run
before message 21. Duplicates and failed admissions change neither permission
nor recovery. A submission during an active turn does not cancel a future
recovery opportunity for a failure that has yet to occur.

## State dimensions and authority

| Dimension | Authority and transitions | Observation |
| --- | --- | --- |
| Message | A SQLite receipt maps destination and provenance key to one opaque `ItemId`. A waiting row owns its ordered payload until a journal commit or explicit removal. | `queueItemId` remains the wire field. A moving head is temporarily unavailable to queue APIs. |
| Delivery mode | `followUp` or `steer` on the waiting item. An allowed edit preserves identity and relative order. | `queue/updated` carries a revision and snapshot. Changes are `added`, `updated`, `removed` and `dequeued`. |
| Dispatch | A durable Stop, live turn, saved opportunity, startup gate, closed child or turn limit can block selection independently of queue length. | A wake requests a scheduling check. An intentionally paused queue is valid. |
| Session | Session ID scopes database rows and journal facts, even in a shared file. | Client selection, subscription and actor residence are separate from permission to execute. |
| Turn | The active registry owns the task and cancellation token. A working set returns through merge. Turn records, checkpoints, tool outcomes and recovery dispositions survive restart. | The terminal cache is a notification aid. Completion is a turn outcome, separate from a queue transition. |
| Interaction | A live approval or question requires the original execution and response receiver. | Admission remains possible. No new request consumes the queue while awaiting a response. Ordinary messages cannot answer or grant access. |
| Coordination | Parent and child lifetimes, goal eligibility and job identity determine delivery. | Background tickets track pending activity independently of prompt contents. |

## Admission, selection and settlement

1. [Admission](../server/src/runtime/inbox.rs) serializes the final decision
   with Stop and competing sends under the session gate. Input resolution can
   race a retry, so check the receipt again at the decision point.
   [SQLite](../server/src/db/inbox.rs) commits the provenance receipt, FIFO
   row and applicable wake and supersession in one transaction. An immediate
   start also has a waiting row. Failure before an acknowledged direct header
   can roll back that exact admission and restore the prior controls. A lost
   response after success can be retried with the same key. Ephemeral sessions
   use process-local receipts and have no restart guarantee.
2. [Queue APIs](../server/src/runtime/handlers/queue.rs) edit a waiting item
   by ID or remove it before transfer. Durable mutation precedes publication.
   Removal retains the admission receipt. The foreground consumer of a
   background result may write a [consumption tombstone](../server/src/db/inbox_consumption.rs)
   before any message exists. Once admitted it can withdraw only a matching
   live waiter. Human, agent, schedule and background keys are disjoint.
3. [Selection](../server/src/runtime/turn_exec/followup.rs) checks eligibility
   under the gate. An idle session takes its first waiter. During an active
   turn only a contiguous steer prefix is eligible at a model boundary.
   A follow-up or opted-in command blocks later steers. The expected turn
   must be local to the target session, including legitimate late steering.
   A foreign or unknown turn fails with `ExpectedTurnMismatch`.
4. [Delivery](../server/src/runtime/inbox_delivery.rs) moves the live head
   into one transient owner with a session permit. This prevents simultaneous
   edits, removals, duplicate dispatch and overtaking. New admissions and
   cancellation do not wait for this permit. A separate writer orders
   transcript parent selection and publication. The queue and stream locks
   are released before journal I/O. Cancellation signals immediately. The
   supervised write settles even when the query future is dropped.
   [Turn launch](../server/src/runtime/turn_lifecycle.rs) rechecks the actor
   and registry under the same gate as interrupt timeout cleanup. If Stop
   already retired the turn, its delayed launcher cannot install another task.
   A header failure restores an existing waiter at the head and refreshes the
   queue snapshot. A concurrent human Send gets a fresh scheduling check
   after a failed start releases ownership. A storage failure alone cannot
   cause an automatic retry loop.
5. A single [journal item](../core/src/conversation/rollout.rs) contains the
   completed user envelope, parent edge, leaf epoch, admission key and
   resolved prompt payload. The envelope ID names the new leaf. A complete
   valid record transfers ownership irreversibly. Persistence acknowledges
   after synchronization. A failed append with successful truncation restores
   only that head. Uncertain rollback blocks further dispatch pending a
   strict read. Earlier inputs in a partially successful batch stay committed.
6. [SQLite settlement](../server/src/db/delivery.rs) records the turn on the
   receipt and deletes the waiter together. The live projection uses the
   same ID. Only settled delivery can emit `dequeued`. A failed cleanup leaves
   journal ownership intact and suppresses that event. Reconciliation repairs
   the stale row. Clients can refresh the snapshot after a lost event.
7. Queued compact, refine and goal work use an exceptional execution receipt.
   The transaction stores the exact payload and execution identity while
   withdrawing the waiter before work can have effects. A crash can leave an
   authorized operation incomplete. Automatic retry is unsafe. A rejected
   model binding or obsolete goal can be removed without invoking a provider.

## Crash cuts and recovery invariants

[Cold hydration](../server/src/runtime/lifecycle.rs) reconciles before the
actor offers queue edits or dispatch. [Migration](../server/src/db/inbox_reconciliation.rs)
uses unpruned, session-scoped evidence. Legacy opaque IDs remain valid.
For old writers that created a second ID on materialization, the actual history
ID wins. An unresolved old claim is preserved in the legacy archive. An
unclaimed legacy steer stays waiting. No ordinary transfer writes a claim.

| Evidence | Decision |
| --- | --- |
| No admission transaction | Nothing accepted. A retry can create a message. |
| Receipt and waiter, no complete delivery | Retain ordered, editable input. A header alone cannot authorize prompt replay. |
| Complete delivery and stale waiter | Finalize the original receipt and remove the stale row atomically. |
| Complete delivery without waiter | Keep the turn owner, including across branch changes, rollback and compaction. |
| Truncated final JSON value | The incomplete record never committed. Preserve the waiter. The writer repairs the tail before appending. |
| Malformed, conflicting or unreadable evidence | Fail closed and retain the data. Never infer non-delivery from absence in a visible branch. |
| Committed input missing from a checkpoint | Explicit recovery appends the missing inputs in journal order, with their original IDs, images and expanded messages. |
| Tool intent with uncertain effects | Preserve interruption evidence and avoid automatic repetition. A journal cannot prove a remote side effect did or did not happen. |

The [checkpoint](../core/src/durable_execution.rs) records incorporated IDs
and prompt data together. [Reconstruction](../server/src/runtime/turn_exec/recovery_input.rs)
uses those IDs, never text comparison. Without a checkpoint it excludes the
committed inputs from the base projection before appending their resolved
payloads once. No second user item is emitted. Ending a turn clears only
turn-local staging. A failed or interrupted turn can remain recoverable.
Abandoning recovery never turns a delivered input back into a waiter.

Delivery to a turn precedes prompt inclusion. A checkpoint can precede a
provider request. A provider can fail after observing a request. Neither the
receipt nor the checkpoint certifies successful completion or exactly-once
external effects. A new recovery attempt can submit the same prompt again.
The executor rejects reused durable tool call IDs within a turn. A new call ID
cannot establish whether its effects would duplicate an earlier operation.

Stop expires live interaction requests. Clean shutdown or post-crash
reconciliation marks orphaned requests interrupted. Restoring history cannot
recreate a receiver. Explicit recovery can issue a new request with a fresh
identity. Stale responses have no authority over later turns. An expired
interaction is never a dispatch gate.

## Sessions and agent coordination

- A user fork copies the selected conversation prefix into a new journal.
  [The shared constructor](../server/src/runtime/handlers/session.rs) allocates
  independent queues for the new ID. It marks inherited turn records so they
  cannot satisfy steering or recovery in the new session. For legacy forks
  without the marker, exclude the fork point and turns predating creation,
  using the same time boundary as usage replay. This fallback assumes
  chronological timestamps in old journals. Source waiters,
  transfers, pause, running tasks and interaction channels stay with the
  source. Rollback keeps the original session ID and queues. A history edit
  or branch selection changes conversation context. It is separate from
  editing a waiting item.
- A client switch or disconnect detaches the view. Live work and actionable
  requests remain server-owned. Transport-specific close and cancellation
  have separate scopes. In particular ACP session close can remove an actor.
  Eviction of a cold unpinned session drops transient state. Reload restores
  durable inbox state. Archive changes visibility and supplies no Stop
  guarantee. Delete retires the targeted sessions, including their pending
  work and control records. A user fork is a separate lineage.
- The [family resolver](../server/src/runtime/agents/family.rs) permits
  direct parent and child edges and siblings. Unrelated roots cannot send to
  each other through this API. Two coordinators can communicate as siblings
  when they share a parent. Cousins and arbitrary descendants are outside
  that scope. Broadcast snapshots the family and reports per-target results.
  A retry with new event IDs is new work.
- A parent sends follow-ups to an open child. The initial assignment is
  gated on successful startup and the exact first entry. A child sends a
  follow-up or explicit steer to its parent. Its terminal report is a
  separate host event. Siblings send follow-ups. Self-delivery is a steer
  at a later safe boundary. A child can also be a parent. A child limit
  can block dispatch without removing the queue. Explicit child close
  abandons its work and has stronger effects than detaching a client.
- [Host delivery](../server/src/runtime/host_messages.rs) derives provenance
  from the trusted sender. A scheduled occurrence, agent event and background
  result have different source namespaces even with equal sender and event
  strings. The [key encoding](src/native/host_message.rs) preserves canonical
  legacy producer spellings. Human input uses a separate namespace. Display
  name, text, provider role and delivery mode do not establish identity.
  Destination scope also applies when reconciling a shared rollout.

## Verification and limits

- [Deterministic runtime tests](../server/src/runtime/inbox_tests.rs) gate
  provider and journal activity, race cancellation with ownership, force
  concurrent duplicate submissions and inject a short write partway through
  a steer batch. Check the waiting suffix, tree, leaf, prompt and identity.
  [Launch tests](../server/src/runtime/inbox_tests/launch.rs) advance virtual
  time through the Stop deadline and inject single header and delivery
  failures while another client admits work.
- [Native handoff tests](../server/tests/atomic_queue_steer/handoff.rs)
  exercise cleanup failure, restart, same-key retries and fork independence.
  [Recovery integration tests](../server/tests/atomic_queue_steer/recover.rs)
  cover failed admission, Stop, command receipts and racing Send.
- An [independent generated model](../server/src/db/delivery/tests/model.rs)
  compares ordered waiting input, receipts, consumption and dispatch after
  each generated operation. Shrunk traces provide counterexamples. Random
  testing cannot prove safety for every execution or scheduler.
- Progress requires a running eligible session, a wake, eventual storage
  access, a responding or canceled provider, fair scheduling and release
  of blocking interactions or child work. An unavailable writer or unresolved
  side effect may require intervention. Fault injection and restart fixtures
  exercise defined cuts. They do not establish guarantees about faulty
  hardware, arbitrary filesystem corruption or every possible interleaving.
