# Devo product TUI (`apps/tui`)

InteractiveMode + Native `AgentConnection`. There is no `vendor/` tree.

## How it connects

```
devo CLI  →  tsx apps/tui/src/index.ts
                 │
                 ├─ host.ts                 InteractiveMode + AgentsViewMode (Native-only)
                 ├─ native-agent-connection.ts   AgentConnection over Native JSON-RPC
                 └─ lib/coding-agent        UI widgets, slash chrome, Agents View
                      lib/tui               terminal toolkit
                      lib/ai                model catalog / provider APIs
                      lib/agent             agent-core types used by the UI
```

RLM Python runtime lives in `crates/kernel/rlm-runtime`. Bundled skills live in
`crates/skills/assets/bundled`. Third-party notice: `THIRD-PARTY.md`.

## Layout

- UI libraries: `lib/{tui,ai,agent,coding-agent}`
- Host / adapter: `src/` (`NativeAgentConnection` emits InteractiveMode `session_event` shapes only)
- Launch: `devo` CLI → `node tsx apps/tui/src/index.ts` with `DEVO_SERVER_BIN`

## Setup

```bash
cd apps/tui && npm install --ignore-scripts
```

## Run

```bash
# via CLI (TTY required)
cargo run -p devo-cli

# direct
cd apps/tui && npm start
```

Config/auth: `DEVO_CODING_AGENT_DIR` / `PRIME_AGENT_CODING_AGENT_DIR` → `~/.devo` (never `~/.prime`).

## Skills and session controls

- Run `/skills office` to find Word (.docx), PowerPoint (.pptx), and Excel
  (.xlsx). For example, `/skill:word Draft a project brief` sends the selected
  skill and the task together. Use `/skills` to find additional installed
  skills, including commands and delegation templates created in Desktop.
- Use `/skills disable <name>` and `/skills enable <name>` to change availability.
  The **Built-in skill shortcuts** setting only controls autocomplete.
- Pick a model with `/model` or Ctrl+L. The selector searches the available
  models and saves the selected model as the default.
- Session tree labels last only while the TUI session is running.
- Run `/autonomous status` to inspect the current goal. The `on` and `off`
  arguments resume and pause it. Use `/goal <objective>` to start one.

## Queued input

`steer` asks to deliver at a safe point during a turn. `follow` waits for the
current turn to finish. Neither can jump ahead of earlier queued input. During a
turn, use Enter to steer or Alt+Enter to queue as follow (default shortcuts).

Press Alt+Up to browse the queue. The input area is labeled **Queue** while
a queued message is selected. Press Alt+Enter to switch a queued message you
sent between `follow` and `steer`. This changes its delivery only, not its
contents or position. A `steer` behind an earlier `follow` still waits its turn.
Press Enter to save a text edit without changing delivery, or clear the text
and press Enter to remove an ordinary entry. Press Esc to return to your draft
without interrupting the turn.

In a persistent session, each ordinary message keeps the same ID through
edits, delivery changes and restarts. Both delivery modes commit the user
message to history before it leaves the queue for processing. At that point
the turn owns it, even if the model has yet to see it. Recovering the turn
uses the existing history entry.

## Stop and recover

Stop interrupts the active turn and pauses the queue. Persistent sessions keep
the pause and the order of pending messages across restarts. Opening a session
or reconnecting leaves that work alone.

- Use `/recover` to try the unfinished turn first, then process eligible messages
  in order. If recovery is unavailable or fails, safe queued work can proceed.
  The command takes no arguments or attachments. Invalid submissions leave
  recovery and the queue unchanged.
- Send an ordinary message to skip the unfinished turn. Once accepted, it wakes
  the queue and runs behind earlier messages. Failed or duplicate submissions,
  edits and background notifications leave the pause in place.

A live turn can keep waiting for your approval or answer across a reconnect.
Stop and server restarts expire those requests. Recovery can ask again using a
fresh request. Sending a message never approves a tool or answers a question.

## Tool output

Web search, web fetch, and other provider-hosted tools use the same call/result
lifecycle in live turns and restored history. Queries and URLs are refreshed
when the provider supplies final arguments. Web search and fetch use Python-style compact rows: a status marker, muted tool
name, query or URL, and bounded result preview, including failures. They do not
use the generic boxed tool panel. When a long query or URL fills the row, the
result or failure preview gets its own bounded line so it remains visible.
Expanded rows retain the same header and show
full arguments and readable results beneath it.
Ctrl+O expands result details: search titles, URLs and snippets, or fetched page
text. Expanded output is capped to keep large provider responses manageable.

Background shell results, agent messages, refinement outcomes, and successful
compaction summaries use compact transcript rows. Cycling conversation detail with Ctrl+O keeps the same
header and adds the full output, message, or summary under a single `╰─` gutter
in expanded mode. Changing the detail level does not add separators between
transcript rows. Blank lines in the content remain visible when expanded.
The `shell` row keeps the exit status and command. The `agent`
row shows sender → receiver before the preview, shortening the preview first in
narrow terminals. The `refine` row shows the outcome and change count; expand it
for the summary, change list, and per-edit diffs when available. Compaction token
counts and warnings remain visible without expansion.

## Traces

Native protocol traffic (TUI ↔ server NDJSON) can be recorded for debugging.

```bash
DEVO_PROTOCOL_TRACE=1 npm start                      # enable at launch (1/true)
DEVO_PROTOCOL_TRACE=1 DEVO_PROTOCOL_TRACE_FILE=/tmp/my-trace.ndjsonl npm start
```

Files land in `DEVO_HOME/traces/protocol-<pid>-<UTC>.ndjsonl` (`~/.devo/traces` by default), with the
same record shape the desktop logger writes (`timestamp`, `direction`, `kind`, `id`, `method`,
`payload`) so one reader can consume traces from any Devo host.

In-session control via `/traces`:

- `/traces` or `/traces status` — enabled state, active file, trace file count
- `/traces on` / `/traces off` — start/stop recording at runtime (`on` creates a new file)
- `/traces preview [count]` — last records (`count` defaults to 20, capped at 50)

Devo traces are local-only: there is no upload/login path. `/traces` is host-owned — the vendored
upload-oriented builtin is disabled through `excludedBuiltinCommands` (`src/host.ts`) and Devo serves
the command from `src/native-agent-connection.ts` over the `src/native-traffic-log.ts` sink.

## Removing an agent

Press Left from chat to open Agents View. Select a top-level session, press
Ctrl+X, then press Ctrl+X again while the confirmation is visible. The first
press stops running work. The second deletes the session and its child agents.
While deletion is in progress, Enter cannot reopen the selection and repeated
Ctrl+X presses cannot delete another row. If deletion fails, confirm again to
retry. A successful deletion leaves the list open. Press Enter on another row
or Ctrl+N to create a session.

## Transcript navigation

Open a saved or working session from Agents View to start drafting immediately.
Press Enter to send once the chat opens. Keystrokes during connection never queue
a submission. If opening fails, retry that session to recover the draft.

Agents View, `/resume <session-id>` and `devo resume <session-id>` open with the
latest 50 transcript items. When a turn is running, its streamed text appears
alongside the saved messages. Scroll up with the wheel or Page Up to fetch earlier
pages while keeping your place. Ctrl+End returns to live output. In inline
mode, press Page Up to load an earlier page into terminal scrollback.
The initial transcript shares the request started during resume. A failed
history read or a live change can trigger a fresh read.

Tree navigation replaces the visible transcript with the selected active path. Navigating to
an earlier user message restores that message to an empty editor rather than replaying it twice.
Deferred history from an abandoned path is invalidated; overlapping navigation renders are
serialized so a late snapshot cannot append an old branch or overwrite the latest draft.
Normal live model deltas do not delay initial history rendering.

## Scheduled tasks

- `/schedule every 5m Check build progress` sets your recurring check for this session.
- `/schedule` shows its status; `/schedule pause`, `/schedule resume`, and
  `/schedule clear` manage it.
- `/schedules` opens the task list for schedules created by you and your agents.

The bundled `rlm-schedule` skill manages agent-owned checks. In the Python REPL,
use `import rlm_schedule` and read `rlm_schedule.list()` results from the
`schedules` key. Existing scheduled jobs do not need to be recreated.

## Tests

```bash
cd apps/tui && npm test
npm run test:tmux -- T1
```

Smoke scenarios: `T1` startup, `T2` completed model turn, `T3` interruption,
`goal` set/pause, `bash` shell output, `agents` agent manager, and `schedule`
status. The suite also checks scheduled delivery and cleanup.

The shared Node runner uses tmux (Unix) or psmux (Windows), an explicit repository
cwd, a unique session, and an isolated temporary Devo home. It copies local
provider configuration/auth for model scenarios, skips onboarding, and removes
the test session and home in `finally`. It never reuses or kills an existing
named session. No product shortcuts are changed: `agents` uses Left to open the
manager; Ctrl+O continues to change conversation detail.

Startup requires successful Native session creation and visible chat chrome.
Model and interrupt checks require matching Native turn outcomes, without
asserting exact model text. Scheduled delivery requires a Native user item,
which avoids passing on the echoed scheduling command. Failures exit nonzero
and print the last captured pane.

Overrides: `DEVO_BIN` (or `DEVO_SERVER_BIN`), `DEVO_TMUX_BIN`,
`DEVO_TUI_TEST_SESSION` (must not exist), and `DEVO_TUI_TEST_TIMEOUT_MS`
(per-outcome timeout, default 90000). Build the CLI before running the harness.
