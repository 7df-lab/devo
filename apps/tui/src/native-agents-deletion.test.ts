import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { KeybindingsManager } from "../lib/coding-agent/src/core/keybindings.js";
import { AgentsViewMode } from "../lib/coding-agent/src/modes/agents-view/agents-view-mode.js";
import { NativeAgentConnection } from "./native-agent-connection.js";
import { createNativeAgentsViewBackend } from "./native-agents-view-backend.js";

const ctrlX = "\x18";
const enter = "\r";
const right = "\x1b[C";

function agentsView(kind: "live" | "saved", deleteSession: () => Promise<void>) {
  const summary = {
    sessionId: "target",
    activeSessionId: kind === "live" ? "target" : undefined,
    sessionFile: kind === "saved" ? "target" : undefined,
    lifecycle: kind === "live" ? "live" : "archived",
  };
  const persistentState = { backSession: summary };
  const opened: string[] = [];
  const view: AgentsViewMode = Object.create(AgentsViewMode.prototype);
  // Exercise the real key handling without starting a terminal or a daemon.
  Object.assign(view, {
    rows: [{ kind: "agent", section: "idle", selectable: true, summary }],
    selectedIndex: 0,
    keybindings: new KeybindingsManager(),
    ui: { requestRender() {} },
    editor: {
      getText: () => "",
      setPlaceholder() {},
      handleInput(key: string) {
        if (key === enter) void view["submit"]("");
      },
    },
    options: { nativeBackend: { deleteSession } },
    persistentState,
    unifiedRecords: [],
    savedSessions: [],
    lastListedSummaries: [summary],
    applySessionList() {},
    inactiveAgentIdentities: new Set(),
    rebuildRows() {},
    finish(result: { summary: { sessionId: string } }) { opened.push(result.summary.sessionId); },
  });
  return { view, opened, persistentState };
}

for (const kind of ["live", "saved"] as const) {
  test(`double Ctrl+X holds the ${kind} selection until deletion settles`, async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let deletes = 0;
    const { view, opened, persistentState } = agentsView(kind, async () => {
      deletes++;
      await pending;
    });
    view.handleInput(ctrlX);
    assert.equal(deletes, 0);
    view.handleInput(ctrlX);
    view.handleInput(enter);
    view.handleInput(right);
    view.handleInput(ctrlX);
    view.handleInput(ctrlX);
    await setImmediate();
    assert.deepEqual(opened, []);
    assert.equal(deletes, 1);
    release();
    await setImmediate();
    assert.equal(persistentState.backSession, undefined);
  });
}

test("a failed deletion leaves the session accessible and requires fresh confirmation", async () => {
  let attempts = 0;
  const { view, opened, persistentState } = agentsView("live", async () => {
    attempts++;
    throw new Error("busy");
  });
  view.handleInput(ctrlX);
  view.handleInput(ctrlX);
  await setImmediate();
  view.handleInput(ctrlX);
  await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(persistentState.backSession.sessionId, "target");
  view.handleInput(enter);
  assert.deepEqual(opened, ["target"]);
});

test("two fast presses on a running agent wait for the original interrupt", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const { view, opened } = agentsView("live", async () => { calls.push("delete"); });
  Object.assign(view["rows"][0], { section: "running" });
  view["options"].nativeBackend.killSession = async () => {
    calls.push("interrupt");
    await pending;
  };
  view.handleInput(ctrlX);
  view.handleInput(ctrlX);
  view.handleInput(enter);
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, ["interrupt"]);
  release();
  await setImmediate();
  assert.deepEqual(calls, ["interrupt", "delete"]);
});

test("deleting the attached session returns to an unbound view without creating another session", async t => {
  const requests: string[] = [];
  const connection = NativeAgentConnection.create({ writeLine(line) {
    const { method, id } = JSON.parse(line);
    requests.push(method);
    const result = method === "session/new"
      ? { session: { id: "target", cwd: process.cwd() } }
      : method === "subscription/create"
        ? { subscriptionId: "sub", cursors: [], snapshots: [] }
        : { data: [], agents: [] };
    connection.pushChunk(JSON.stringify({ id, result }) + "\n");
  } });
  t.after(() => connection.dispose());
  const backend = createNativeAgentsViewBackend({ connection, cwd: process.cwd() });
  const { summary } = await backend.createSession!();
  await backend.deleteSession!({ ...summary, sessionId: "other" });
  assert.equal((await connection.getState()).sessionId, "target");
  await backend.deleteSession!(summary);
  assert.deepEqual(requests.filter(m => m === "session/new" || m === "session/delete"),
    ["session/new", "session/delete", "session/delete"]);
  const state = await connection.getState();
  assert.deepEqual([state.sessionId, state.activeSessionId, state.messageCount], ["", undefined, 0]);
});
