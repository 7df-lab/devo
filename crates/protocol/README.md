# devo-protocol

This crate defines the protocol types shared by Devo clients and the Devo
server.

## ACP protocol

ACP support targets the stable v1.20 schema in `protocol-lock.json`. The schema
and v1 protocol documentation are normative for ACP wire behavior; the v2
draft is out of scope.

### Client-to-server methods

- `initialize`: negotiate protocol version, client capabilities, and server
  metadata.
- `authenticate`: authenticate when the server advertises an ACP authentication
  capability.
- `session/new`: create a new session for a working directory.
- `session/list`: list persisted sessions.
- `session/load`: load a persisted session and replay its conversation.
- `session/resume`: resume a persisted session without replaying its history.
- `session/close`: close an active session.
- `session/delete`: delete a persisted session.
- `session/prompt`: submit a prompt to an active session. The JSON-RPC response
  returns when the turn completes (`AcpPromptResult.stopReason`). Streaming
  progress is delivered through `session/update` notifications during the turn.
- `session/cancel`: cancel the active session turn. This is an ACP notification
  and has no JSON-RPC response.
- `session/set_mode`: select an advertised ACP session mode.
- `session/set_config_option`: update an advertised ACP session configuration
  option.
- `logout`: end the authenticated ACP client session when the server advertises
  the ACP logout capability.

### Server-to-client notifications

- `session/update`: stream session lifecycle, item, plan, usage, and turn-status
  updates to subscribed clients. The payload is an `AcpSessionNotification`
  whose `update.sessionUpdate` discriminator can include:
  - `session_info_update`: session title and update timestamp changes.
  - `user_message_chunk`: streamed user message content.
  - `agent_message_chunk`: streamed assistant message content.
  - `agent_thought_chunk`: streamed assistant reasoning or reasoning-summary
    content.
  - `tool_call`: initial tool or command-execution call metadata, including
    tool call id, title, kind, status, raw input, content, and locations.
  - `tool_call_update`: status, output, content, terminal, diff, or location
    updates for an existing tool call.
  - `plan`: current plan entries and their statuses.
  - `available_commands_update`: slash commands currently available to the
    client, including command descriptions and optional input hints.
  - `current_mode_update`: the current ACP session mode id.
  - `config_option_update`: configurable ACP session options currently exposed
    by the server.
  - `usage_update`: context-window usage and optional cost information.

### Server-to-client requests

- `session/request_permission`: ask an ACP client to approve or reject a tool
  or runtime action.
- `fs/read_text_file`: ask an ACP client to read an absolute text-file path.
- `fs/write_text_file`: ask an ACP client to write text to an absolute file
  path.

### ACP behavior and compatibility

ACP `session/load` always replays the complete conversation before returning.
The desktop SDK applies display history limits locally after replay; it does
not send a Devo-specific history-limit extension.

ACP paths (`cwd`, additional directories, file-system paths, and tool-call
locations) are absolute. ACP stdio MCP commands are absolute executable paths.

ACP extensions must follow ACP's underscore-prefixed method/notification rule.
Devo metadata may be carried in `_meta`, but it must not add non-standard root
fields or change standard ACP replay semantics.

ACP clients use only standard ACP request/response methods advertised during
initialization. In particular, `userInput/request` is not an ACP extension.

## Native protocol

Native is Devo's first-party protocol surface. Devo-specific APIs belong here;
they are not ACP methods. Existing route modules may retain their historical
internal layout during migration, but new user-facing documentation should call
this surface Native.

On a shared JSON-RPC transport, Native is selected during `initialize` with
`_meta: { "devo": { "protocol": "native" } }`. Without that marker, the
connection remains on the ACP adapter surface.

Native clients use Native approval requests rather than ACP reverse requests.
Event-driven clients that need an immediate turn acknowledgement should use
Native `turn/start`, which returns a turn snapshot promptly and streams turn
progress through server notifications.

### Server-to-client requests

- `approval/command/request`, `approval/fileChange/request`, and
  `approval/permission/request`: request a decision for the corresponding
  pending approval.
- `userInput/request`: request structured user input.
- `session/goal/completionApproval/request`: request approval before completing
  a goal.

### Connection and subscription methods

- `initialize`: negotiate the Native connection and capabilities.
- `runtime/ping`: return the server time.
- `subscription/create`, `subscription/update`, `subscription/ack`, and
  `subscription/unsubscribe`: create, manage, acknowledge, and stop durable
  event subscriptions.

### Session methods

- `session/new`, `session/list`, `session/read`, and `session/resume`: create,
  list, read, and resume Native sessions.
- `session/delete` removes the selected session and its agent descendants.
  User forks remain independent. A successful deletion emits `session/deleted`
  to session subscribers and to `sessionsByCwd` subscribers for the original
  directory. Deleting an already absent session emits no new event.
- `session/metadata/update`: update session metadata and settings with the
  Native patch shape, including title, model, reasoning effort, permission
  preset, sandbox profile, and compaction threshold.
- `session/compact/start`: start a manual compaction turn; keep emitting
  `session/compaction/*` for UI.
- `session/fork` copies history through the selected cut. Its new session has
  independent execution, empty waiting and steering queues and no inherited
  admission receipts. Rollback, editing and compaction change conversation
  context while preserving ownership and the same session’s inbox.
- `session/interrupt` with session scope signals the running turn and pauses
  inbox consumption even when idle. A persistent pause survives unloading,
  shutdown and restart. The boolean reports interruption of work. A false
  value can still mean the queue was paused. Task and process scopes affect
  the selected work only.
- `session/resume` opens an existing session. Startup, opening, inspection and
  reconnect do not grant permission to run the backlog or abandon recovery.
  Already running work continues through a client switch or disconnection.

### Turn and recovery methods

**Stop, Recover, or send a new message.** Both clients accept only bare
`/recover`. Unexpected arguments are rejected. Sending new instructions
is a separate ordinary admission and supersedes the previous opportunity.

- `session/recover` accepts only `sessionId` and `idempotencyKey`. It tries
  unfinished work first with the same turn ID. On success it releases the
  eligible FIFO. If recovery is unavailable or fails, waiting work can still
  proceed when safe. A newer Stop, storage uncertainty or a conflicting
  execution owner takes priority. Unknown tool outcomes are never silently
  replayed. Old persisted recovery records remain readable.
- Results describe admission. `resumed` includes the original turn, `queued`
  means FIFO processing was requested, and `nothing` means there was neither
  a recoverable turn nor waiting input. Reuse the key only for an exact retry.
- `turn/recovery/read` inspects the saved opportunity. `turn/resume` remains
  the strict operation requiring an expected turn ID and recovery revision.
  The recovery scope of `session/interrupt` remains available to older
  clients for explicit revision-checked cancellation.
- `turn/start` requests exclusive new work and rejects busy sessions or an
  earlier waiting entry. Use `session/queue/push` for a follow-up.
  `turn/read` returns a turn snapshot.
- `turn/steer` requires an active or retained terminal turn belonging to the
  destination. A late steer for that session still joins the FIFO. A foreign
  or unknown target returns `ExpectedTurnMismatch` without changing input.

### Queue methods

- `session/queue/push` starts immediately when possible or appends at the tail.
  A newly admitted ordinary human message supersedes the previous recovery,
  clears the pause and wakes FIFO processing, including older messages.
  This decision and persistent admission commit together. Text from an
  ordinary send is never interpreted as additional recovery instructions.
- `session/queue/list`, `session/queue/update` and `session/queue/remove`
  inspect, edit and withdraw waiting entries. Updating `delivery` between
  `followUp` and `steer` emits `updated` without reordering. A steer needs an
  eligible head prefix at a model boundary. A follow-up ahead of it blocks
  steering. Host entries and opted-in commands lock delivery. Legacy
  `session/queue/steer` and `session/queue/retry` return `InvalidParams`.
- A duplicate, rejected submission, queue edit, removal or host notification
  does not abandon recovery or lift a pause. Admission identity is scoped by
  destination and provenance. Humans use a client message ID or method-scoped
  key. Agent, schedule and background events use source, sender and event ID.
  Equal text or a human ID matching a schedule occurrence is insufficient to
  acknowledge the occurrence. Repeated delivery of one event is idempotent.
- The wire field `queueItemId` is the message’s `ItemId` from first admission.
  Retries, edits, mode changes, delivery and recovery reuse it. Keep IDs
  opaque, including IDs written by earlier releases. The receipt remains
  after removal or delivery. A foreground consumer can suppress a background
  result before admission using its provenance key alone.
- `queue/updated` carries a revisioned snapshot and exactly one change.
  `added` admits a waiter, `updated` edits it in place, `removed` withdraws
  or rejects it and `dequeued` transfers ownership. For ordinary persistent
  input, both steering and follow-up require a committed `UserMessage`
  and settled receipt before `dequeued`. Prompt inclusion, provider execution
  and completion are separate. Commands and goal work use a durable execution
  receipt. See [Inbox ownership and recovery](INBOX.md).

### Interactive waits

An approval or structured question is actionable only while the execution
waiting for that response is alive. A waiting turn accepts inbox entries but
cannot consume them. Reconnection can attach to a live request. Ordinary
messages never grant permission or answer a question. Stop, shutdown or loss
of the execution expires the request. History retains an interrupted record.
After a crash, restoration reconciles unanswered records without reissuing
them. Explicit recovery can ask again with a fresh ID. Expired requests cannot
consume replies or independently prevent inbox dispatch.

### Workspace methods

- `workspace/changes/read`: read branch, uncommitted, or turn-scoped
  workspace change views. Git workspaces support branch and uncommitted scopes;
  non-Git workspaces report those scopes as unsupported and only expose
  turn-scoped bounded filesystem snapshots.
- `workspace/changes/updated`: notify subscribed clients that the turn-scoped
  workspace change summary was finalized or updated. The notification carries a
  summary only; clients call `workspace/changes/read` for full diffs.

### Provider and model methods

- `provider/list`: list configured providers using the Native camelCase
  result. The result separates read-only directory templates from connected
  user providers.
- `provider/upsert`: add or update a provider Connection and its nested model directory.
- `provider/disconnect`: remove a user provider Connection while preserving
  its built-in directory template.
- `provider/model/remove`: remove one saved model from a user provider
  Connection while preserving the provider template and built-in directory.
- `provider/validate`: validate provider credentials and model settings.
- `provider/discover`: fetch a connected provider's model directory and persist
  the discovered metadata into its `providers.json` Connection record.

`provider/list` returns `connectionModels` separately from each provider's
effective `models` map. The former contains only models explicitly saved in
each user Connection and is the source for Connection model management in
onboarding.
- `model/list` and `model/preferences/*`: read and update the Native model
  catalog and preferences.
- `context/usage/read`: read the context-window usage for a session.
- `session/systemPrompt/read`: read the exact system prompt the server would
  send on the next model call for a session.

### MCP methods

- `mcp/list`: list configured MCP servers.
- `mcp/tools`: list tools exposed by one MCP server.
- `mcp/set_enabled`: enable or disable one MCP server.
- `mcp/reconnect`: replace one enabled Native server transport and rediscover tools.
  Accepts only `{name}`; never accepts credentials or replays tool calls. This is
  not an authored OAuth login/refresh API. Failures are redacted; read `mcp/list`
  for observed state.

### Skills methods

- `skill/list`: list available skills for a working directory; pass
  `forceReload: true` after workspace changes.
- `skill/set_enabled`: persistently enable or disable a skill.

### Command execution methods

- `task/start` with `kind: "process"`: launch a command execution task.
- `task/read` and `task/list`: inspect one task or all tasks in a session.
- `task/write_stdin`, `task/resize`, and `task/interrupt`: control the
  session-owned process task returned by `task/start`.

### Goal methods

- `session/goal/set`: create or replace a session goal.
- `session/goal/read`: read the current goal state.
- `session/goal/update`: edit the current goal in place.
- `session/goal/pause`, `session/goal/resume`, `session/goal/complete`,
  `session/goal/cancel`, and `session/goal/clear`: transition or clear a goal.

### Message methods

- `session/message/edit`: replace a user message and supersede the affected
  turn.

### Agent methods

- `task/start` with `kind: "agent"`: spawn a subagent task.
- `agent/list` and `agent/read`: inspect subagent tasks.
- `agent/message`: send a follow-up message to a subagent.
- `agent/cancel`: stop a subagent task.

### Reference search methods

- `search/start`: start a server-backed composer reference search.
- `search/update`: update the active reference-search query.
- `search/cancel`: cancel the active reference search.

### Current implementation exceptions

`NATIVE_METHODS` in `src/native/methods.rs` is the Native API contract and the
source for generated schemas and client bindings. The server runtime is not yet
fully aligned with that contract:

- Registered but not routed by the server: none of the remaining
  `NATIVE_METHODS` entries. `session/cwd/change`, `session/archive`,
  `turn/read`, `tool/list`, and `credential/*` are live.
- `task/start` and `task/resize` are registered and routed. Process list
  and kill live on `task/list` and `task/interrupt`.
- Transitional routes outside the Native registry: `session/start` and
  `command/exec` (plus `command/exec/write|resize|terminate` aliases).
  New clients should use `task/*` rather than depending on these routes.
