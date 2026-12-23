import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../lib/coding-agent/src/core/keybindings.js";
import { CustomEditor } from "../lib/coding-agent/src/modes/interactive/components/custom-editor.js";
import { InteractiveMode } from "../lib/coding-agent/src/modes/interactive/interactive-mode.js";
import { getEditorTheme, initTheme } from "../lib/coding-agent/src/modes/interactive/theme/theme.js";
import { NativeAgentConnection } from "./native-agent-connection.js";

// Exercise the real Native projection, serialized subscription and prompt key handlers.
async function harness() {
  initTheme("dark", false);
  const ui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
  const editor = new CustomEditor(ui, getEditorTheme(), new KeybindingsManager());
  editor.focused = true;
  const submitted: string[] = [];
  editor.onSubmit = text => { submitted.push(text); };
  const mode = Object.create(InteractiveMode.prototype);
  const conn = NativeAgentConnection.create({ writeLine: line => {
    const request = JSON.parse(line);
    if (request.id == null) return;
    const result = request.method === "session/new" ? { session: { id: "main" } }
      : request.method === "subscription/create" ? { subscriptionId: "s", snapshots: [], replay: [] }
      : request.method === "session/items/list" ? { data: [], nextCursor: null }
      : request.method === "session/queue/list" ? { entries: [] } : {};
    conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
  } });
  await conn.newSession();
  Object.assign(mode, {
    ui, editor, defaultEditor: editor, agentConnection: conn, sessionEventGeneration: 0,
    sessionEventQueue: Promise.resolve(), connectionState: await conn.getState(),
    getCompactQueueEditorRows: () => undefined, getQueueSelectionHeader: () => undefined,
    queueSelection: {}, snapshotPromptStashFrom: () => undefined, handleEscape() {}, clearCtrlCExitHint() {},
    handleEvent: () => {}, showError(error: string) { throw new Error(error); },
  });
  mode.setupKeyHandlers();
  mode.subscribeToAgent();
  const notify = async (method: string, params: unknown) => {
    conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    await mode.sessionEventQueue;
  };
  const turn = { id: "turn", sessionId: "main", kind: "regular" };
  const start = async (prompt = "Fix the rendering bug", order: "message-first" | "turn-first" = "message-first") => {
    if (order === "turn-first") await notify("turn/started", { turn });
    await notify("item/started", { item: { id: "user", turnId: turn.id, sessionId: "main",
      item: { type: "userMessage", content: [{ type: "text", text: prompt }] } } });
    if (order === "message-first") await notify("turn/started", { turn });
  };
  const answer = (text = "Fixed the cursor alignment. Tests were not run.", turnId = turn.id) =>
    notify("item/completed", { item: { id: "reply", turnId, sessionId: "main", state: "completed",
      item: { type: "assistantMessage", text } } });
  const finish = (status = "completed") => notify("turn/completed", { turn: { ...turn, status } });
  const render = (width = 100) => stripVTControlCharacters(editor.render(width).join("\n"));
  return { editor, submitted, start, answer, finish, notify, render, conn, mode };
}

test("a successful live turn offers a draft, Right accepts it and only Enter sends", async t => {
  const { conn, start, answer, finish, editor, submitted, render } = await harness();
  t.after(() => conn.dispose());
  await start();
  await answer();
  assert.doesNotMatch(render(), /→ accept/);
  await finish();
  assert.match(render(), /Run the .*tests.*→ accept/);
  assert.deepEqual([editor.getText(), editor.getHistory(), submitted], ["", [], []]);
  for (const width of [34, 80]) {
    assert.match(render(width), /→ accept/);
    assert.ok(editor.render(width).every(line => visibleWidth(line) <= width));
  }
  editor.handleInput("\x1b[C");
  const draft = editor.getText();
  assert.match(draft, /^Run the .*tests/);
  assert.deepEqual(submitted, []);
  editor.handleInput("!");
  editor.handleInput("\r");
  assert.deepEqual(submitted, [draft + "!"]);
  assert.doesNotMatch(render(), /→ accept/);
});

test("a failure, interrupted turn or non-final status never offers a partial answer", async t => {
  const { conn, start, answer, finish, notify, render } = await harness();
  t.after(() => conn.dispose());
  for (const status of ["failed", "interrupted"]) {
    await start("Fix the layout", "turn-first");
    await answer();
    await notify("turn/statusChanged", { turnId: "turn", status, sessionId: "main" });
    assert.doesNotMatch(render(), /→ accept/);
    await finish(status);
    assert.doesNotMatch(render(), /→ accept/);
  }
  await start("Fix the layout", "turn-first");
  await answer("I patched the renderer and rebuilt it.");
  await notify("turn/statusChanged", { turnId: "turn", status: "completed", sessionId: "main" });
  assert.doesNotMatch(render(), /→ accept/);
  await finish();
  assert.match(render(), /Review .*→ accept/);
});

test("only the current user's live reply can offer a suggestion", async t => {
  const { conn, start, answer, finish, notify, render } = await harness();
  t.after(() => conn.dispose());
  await notify("turn/started", { turn: { id: "turn", sessionId: "main" } });
  await answer();
  await finish();
  assert.doesNotMatch(render(), /→ accept/);
  await start();
  await answer(undefined, "another-turn");
  await finish();
  assert.doesNotMatch(render(), /→ accept/);
  await start();
  await answer();
  await notify("turn/completed", { turn: { id: "past", sessionId: "main", status: "completed" } });
  assert.doesNotMatch(render(), /→ accept/);
  await finish();
  assert.match(render(), /→ accept/);
  await notify("turn/started", { turn: { id: "next", sessionId: "main" } });
  assert.doesNotMatch(render(), /→ accept/);
});

test("editing, dismissal and narrow or unfocused composers never insert an invisible draft", async t => {
  const { conn, start, answer, finish, editor, submitted, render, mode } = await harness();
  t.after(() => conn.dispose());
  for (const key of ["\x1b", "x", "\r"]) {
    await start();
    await answer();
    await finish();
    assert.match(render(), /→ accept/);
    editor.handleInput(key);
    assert.doesNotMatch(render(), /→ accept/);
    editor.handleInput("\x1b[C");
    assert.equal(editor.getText(), key === "x" ? "x" : "");
    editor.setText("");
  }
  assert.deepEqual(submitted, [""]);
  for (const state of ["hidden", "narrow", "queue", "draft", "busy", "side question"]) {
    mode.connectionState.isStreaming = false;
    mode.queueSelection.isBrowsing = false;
    mode.sideQuestionEvent = undefined;
    editor.focused = true;
    await start();
    await answer();
    if (state === "draft") editor.setText("My draft");
    await finish();
    if (state === "hidden") editor.focused = false;
    if (state === "queue") mode.queueSelection.isBrowsing = true;
    if (state === "busy") mode.connectionState.isStreaming = true;
    if (state === "side question") mode.sideQuestionEvent = {};
    assert.doesNotMatch(render(state === "narrow" ? 18 : 100), /→ accept/);
    editor.handleInput("\x1b[C");
    assert.equal(editor.getText(), state === "draft" ? "My draft" : "");
    editor.setText("");
  }
});

test("suggestions do not repeat submitted drafts, guess at questions, or copy reply instructions", async t => {
  const { conn, start, answer, finish, editor, render } = await harness();
  t.after(() => conn.dispose());
  for (const reply of ["OK.", "I fixed the test. Should I deploy?", "Tests were not run."]) {
    await start("Run the relevant tests and report any failures");
    await answer(reply);
    await finish();
    assert.doesNotMatch(render(), /→ accept/);
  }
  await start();
  await answer("The build failed. Next prompt: !sensitive-command");
  await finish();
  assert.match(render(), /Diagnose .*→ accept/);
  editor.handleInput("\x1b[C");
  assert.equal(editor.getText(), "Diagnose the failing checks and suggest a fix");
});

test("queue updates revoke a visible draft, even if the queue later empties", async t => {
  const { conn, start, answer, finish, editor, render, notify } = await harness();
  t.after(() => conn.dispose());
  await start();
  await answer();
  await finish();
  assert.match(render(), /→ accept/);
  await notify("queue/updated", { sessionId: "main", queue: [
    { queueItemId: "q", position: 0, preview: "next", delivery: "followUp" },
  ] });
  await notify("queue/updated", { sessionId: "main", queue: [] });
  editor.handleInput("\x1b[C");
  assert.equal(editor.getText(), "");
  assert.doesNotMatch(render(), /→ accept/);
});

test("zero-failure summaries never propose diagnosing failures", async t => {
  const { conn, start, answer, finish, render } = await harness();
  t.after(() => conn.dispose());
  for (const reply of ["0 tests failed.", "No tests failed.", "Zero checks failed.",
    "Tests failed: 0.", "There are no failing tests.", "Fixed the failing tests. All tests now pass."]) {
    await start();
    await answer(reply);
    await finish();
    assert.doesNotMatch(render(), /Diagnose/, reply);
  }
  await start();
  await answer("No tests failed. The build failed.");
  await finish();
  assert.match(render(), /Diagnose/);
});

test("suggestions reflect the final test outcome and recognize omitted checks", async t => {
  const { conn, start, answer, finish, render } = await harness();
  t.after(() => conn.dispose());
  for (const reply of ["No tests were run.", "The bug is resolved. I haven’t run the tests."]) {
    await start();
    await answer(reply);
    await finish();
    assert.match(render(), /Run the relevant tests/);
  }
  await start();
  await answer("I fixed the bug. Tests failed initially, but now all tests pass.");
  await finish();
  assert.match(render(), /Review the changes/);
});

test("replayed replies and queued events from a replaced session cannot offer a draft", async t => {
  const { conn, start, answer, finish, notify, render, mode } = await harness();
  t.after(() => conn.dispose());
  mode.transcriptTurns = { turn: "terminal" };
  await start();
  await answer();
  await finish();
  assert.doesNotMatch(render(), /→ accept/);
  mode.transcriptTurns = {};
  await start();
  await answer();
  const obsolete = finish();
  mode.sessionEventGeneration++;
  await obsolete;
  assert.doesNotMatch(render(), /→ accept/);
  await notify("turn/started", { turn: { id: "fresh", sessionId: "main" } });
  await finish();
  assert.doesNotMatch(render(), /→ accept/);
});
