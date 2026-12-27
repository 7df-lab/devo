import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeAgentConnection } from "./native-agent-connection.js";
import { createStreamState, nativeNotificationToPiEvents } from "./native-to-pi/events.js";

const entry = (id: string, delivery = "followUp") => ({ queueItemId: id, position: 0, preview: id, delivery, input: [{ type: "text", text: id }] });

async function harness() {
  let conn: NativeAgentConnection;
  const state = {
    entries: [entry("first"), { ...entry("second", "steer"), position: 1 }] as Array<Record<string, unknown>>,
    updates: [] as Record<string, unknown>[],
    failList: false,
    ignoreDeliveryUpdate: false,
    removalErrors: new Map<string, string>(),
    removals: [] as string[],
    retries: [] as Record<string, unknown>[],
    prompts: [] as string[],
  };
  conn = NativeAgentConnection.create({ writeLine: line => {
    const request = JSON.parse(line);
    if (request.id == null) return;
    const reply = (result: unknown) => conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
    const reject = (code: string) => conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message: code } }) + "\n");
    if (request.method === "session/queue/list") {
      if (state.failList) reject("InternalError"); else reply({ entries: state.entries });
      return;
    }
    if (request.method === "session/queue/update") {
      state.updates.push(request.params);
      const { queueItemId, delivery } = request.params;
      if (delivery && !state.ignoreDeliveryUpdate) {
        state.entries = state.entries.map(item => item.queueItemId === queueItemId ? { ...item, delivery } : item);
      }
      reply({ entry: state.entries.find(item => item.queueItemId === queueItemId) });
      return;
    }
    if (["session/queue/push", "turn/start", "turn/steer"].includes(request.method)) state.prompts.push(request.method);
    if (request.method === "session/queue/retry") {
      state.retries.push(request.params);
      reject("Unsupported");
      return;
    }
    if (request.method === "session/queue/remove") {
      const id = request.params.queueItemId;
      state.removals.push(id);
      const error = state.removalErrors.get(id);
      if (!error || error === "QueueItemNotFound") state.entries = state.entries.filter(item => item.queueItemId !== id);
      if (error) reject(error); else reply({});
      return;
    }
    reply(request.method === "session/new" ? { session: { id: "root", title: "Root" } }
      : request.method === "subscription/create" ? { subscriptionId: "sub", snapshots: [], replay: [] }
      : request.method === "session/items/list" ? { data: [], nextCursor: null }
      : request.method === "turn/steer" || request.method === "session/queue/push"
        ? { outcome: "alreadyAccepted", queueItemId: "accepted", turnId: "prior-turn" } : {});
  } });
  await conn.newSession();
  return { conn, state };
}

test("clearQueue does not pretend durable messages disappeared when listing fails", async () => {
  const { conn, state } = await harness();
  try {
    const before = await conn.getQueue();
    state.failList = true;
    await assert.rejects(conn.clearQueue(), /InternalError/);
    assert.deepEqual(await conn.getQueue(), before);
    assert.deepEqual(state.removals, []);
  } finally { await conn.dispose(); }
});

test("clearQueue continues after already-consumed entries and confirms the remainder", async () => {
  const { conn, state } = await harness();
  try {
    state.removalErrors.set("first", "QueueItemNotFound");
    assert.deepEqual(await conn.clearQueue(), { steering: [], followUp: [], ordered: [] });
    assert.deepEqual(state.removals, ["first", "second"]);
  } finally { await conn.dispose(); }
});

test("partial remove failure surfaces the error and keeps remaining durable input visible", async () => {
  const { conn, state } = await harness();
  try {
    state.removalErrors.set("first", "InternalError");
    await assert.rejects(conn.clearQueue(), /InternalError/);
    assert.deepEqual(state.removals, ["first", "second"]);
    assert.deepEqual(await conn.getQueue(), {
      steering: [], followUp: ["first"],
      ordered: [{ id: "first", text: "first", delivery: "followUp", blocked: false }],
    });
  } finally { await conn.dispose(); }
});

test("alreadyAccepted receipts refresh the queue without adding another message", async () => {
  const { conn, state } = await harness();
  try {
    state.entries = [];
    await conn.followUp("already consumed");
    conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn", sessionId: "root" } } }) + "\n");
    await conn.steer("already consumed");
    assert.deepEqual(await conn.getQueue(), { steering: [], followUp: [], ordered: [] });
  } finally { await conn.dispose(); }
});

test("legacy uncertainty leaves an entry read-only and preserves the FIFO barrier", () => {
  assert.deepEqual(nativeNotificationToPiEvents("queue/updated", { queue: [
    { ...entry("held", "steer"), recoveryRequired: true },
    { ...entry("next", "steer"), position: 1 },
  ] }, createStreamState()), [{
    type: "session_action_update", actions: {
      queuedCount: 2, steering: ["held", "next"], followUps: [], ordered: [
        { id: "held", text: "held", delivery: "steer", blocked: false, waitingReadOnly: true, editable: false },
        { id: "next", text: "next", delivery: "steer", blocked: true },
      ],
    },
  }]);
});

test("editing long multiline input uses the complete payload, not the truncated preview", async () => {
  const { conn, state } = await harness();
  try {
    const full = "a".repeat(140) + "\nSecond line must not disappear.\nThird line.";
    state.entries = [{ ...entry("long"), preview: full.slice(0, 80), input: [{ type: "text", text: full }] }];
    await conn.followUp("refresh");
    const queue = await conn.getQueue();
    assert.equal(queue.followUp[0], full);
    assert.equal(queue.ordered?.[0].preview, full.slice(0, 80));
    assert.equal(await conn.mutateQueuedMessage("followUp", 0, full, { type: "replace", lane: "followUp", queueItemId: "long", text: full + "\nEdited" }), "applied");
    assert.deepEqual(state.updates, [{ sessionId: "root", queueItemId: "long", input: [{ type: "text", text: full + "\nEdited" }] }]);
  } finally { await conn.dispose(); }
});

test("image-and-text payload cannot be silently replaced by a text-only queue edit", async () => {
  const { conn, state } = await harness();
  try {
    state.entries = [{ ...entry("image"), preview: "Inspect attached image", input: [
      { type: "text", text: "Inspect attached image\nKeep the second line" },
      { type: "localImage", path: "/tmp/fixture.png" },
    ] }];
    const original = structuredClone(state.entries);
    await conn.followUp("refresh");
    const queue = await conn.getQueue();
    assert.equal(queue.ordered?.[0].editable, false);
    assert.equal(await conn.mutateQueuedMessage("followUp", 0, queue.followUp[0], { type: "replace", lane: "followUp", queueItemId: "image", text: "Changed" }), "rejected");
    assert.deepEqual(state.updates, []);
    assert.deepEqual(state.entries, original);
  } finally { await conn.dispose(); }
});

test("delivery switches update only the selected ID and preserve FIFO order and attachments", async () => {
  const { conn, state } = await harness();
  try {
    const image = { ...entry("image"), position: 1, input: [
      { type: "text", text: "image" }, { type: "localImage", path: "fixture.png" },
    ] };
    state.entries = [entry("head"), image, { ...entry("tail", "steer"), position: 2 }];
    assert.equal(await conn.mutateQueuedMessage("followUp", 1, "image", { type: "delivery", delivery: "steer", queueItemId: "image" }), "applied");
    assert.deepEqual((await conn.getQueue()).ordered, [
      { id: "head", text: "head", delivery: "followUp", blocked: false },
      { id: "image", text: "image", delivery: "steer", blocked: true, editable: false, deliveryEditable: true },
      { id: "tail", text: "tail", delivery: "steer", blocked: true },
    ]);
    assert.deepEqual(state.entries, [entry("head"), { ...image, delivery: "steer" }, { ...entry("tail", "steer"), position: 2 }]);
    assert.equal(await conn.mutateQueuedMessage("steering", 0, "image", { type: "delivery", delivery: "followUp", queueItemId: "image" }), "applied");
    assert.deepEqual(state.entries, [entry("head"), image, { ...entry("tail", "steer"), position: 2 }]);
    assert.deepEqual(state.updates, [
      { sessionId: "root", queueItemId: "image", delivery: "steer" },
      { sessionId: "root", queueItemId: "image", delivery: "followUp" },
    ]);
    assert.deepEqual(state.prompts, []);
  } finally { await conn.dispose(); }
});

test("delivery switches reject stale, legacy read-only, host, and unconfirmed updates", async () => {
  const { conn, state } = await harness();
  try {
    state.entries = [entry("first"), { ...entry("held"), recoveryRequired: true, position: 1 },
      { ...entry("host"), origin: { source: "agent", sender: "peer" }, position: 2 },
      { ...entry("command"), deliveryLocked: true, position: 3 }];
    for (const [id, text, index] of [["gone", "first", 0], ["held", "held", 1], ["host", "peer: host", 2], ["command", "command", 3]] as const) {
      assert.equal(await conn.mutateQueuedMessage("followUp", index, text, { type: "delivery", delivery: "steer", queueItemId: id }), "rejected");
    }
    assert.deepEqual(state.updates, []);
    state.ignoreDeliveryUpdate = true;
    assert.equal(await conn.mutateQueuedMessage("followUp", 0, "first", { type: "delivery", delivery: "steer", queueItemId: "first" }), "unsupported");
    assert.equal((await conn.getQueue()).ordered?.[0].delivery, "followUp");
    assert.deepEqual(state.prompts, []);
  } finally { await conn.dispose(); }
});

test("server revisions prevent late live events from resurrecting consumed input", async () => {
  const { conn } = await harness();
  try {
    const push = (revision: number, queue: unknown[]) => conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", method: "queue/updated", params: { sessionId: "root", revision, queue } }) + "\n");
    push(8, []);
    push(7, [entry("stale")]);
    assert.deepEqual(await conn.getQueue(), { steering: [], followUp: [], ordered: [] });
    push(9, [entry("current")]);
    assert.deepEqual((await conn.getQueue()).followUp, ["current"]);
  } finally { await conn.dispose(); }
});

test("legacy waiting entries show no review actions in the queue preview", async () => {
  const { InteractiveMode } = await import("../lib/coding-agent/src/modes/interactive/interactive-mode.js");
  const { Container } = await import("../lib/tui/src/tui.js");
  const { initTheme } = await import("@earendil-works/pi-coding-agent/theme");
  initTheme("dark", true);
  const mode = Object.create(InteractiveMode.prototype) as any;
  mode.connectionState = { sessionActions: {
    steering: ["held"], followUps: [], ordered: [
      { id: "held-id", text: "held", delivery: "steer", blocked: false, waitingReadOnly: true, editable: false },
    ],
  } };
  mode.pendingMessagesContainer = new Container();
  mode.pendingBashComponents = [];
  mode.queuedMessagesContainer = new Container();
  mode.ui = { terminal: { rows: 25 } };
  mode.getAppKeyDisplay = () => "Alt+Up";
  mode.isRecognizedSlashCommand = () => false;
  mode.updatePendingMessagesDisplay();
  const output = mode.queuedMessagesContainer.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(output, /1\. steer · waiting: held/);
  assert.match(output, /Alt\+Up to browse/);
  assert.doesNotMatch(output, /paused|retry|review/i);
});

test("legacy read-only input is not retried, resent, or removed by any queue interaction", async () => {
  const { conn, state } = await harness();
  try {
    state.entries = [
      { ...entry("held", "steer"), recoveryRequired: true },
      { ...entry("ordinary"), position: 1 },
    ];
    assert.equal(await conn.mutateQueuedMessage("steering", 0, "held", { type: "delete", queueItemId: "held" }), "rejected");
    assert.equal(await conn.mutateQueuedMessage("steering", 0, "held", { type: "replace", queueItemId: "held", lane: "steering", text: "edit" }), "rejected");
    assert.deepEqual(await conn.clearQueue(), {
      steering: ["held"], followUp: [], ordered: [
        { id: "held", text: "held", delivery: "steer", blocked: false, waitingReadOnly: true, editable: false },
      ],
    });
    assert.deepEqual({ removals: state.removals, updates: state.updates, retries: state.retries, prompts: state.prompts }, {
      removals: ["ordinary"], updates: [], retries: [], prompts: [],
    });
  } finally { await conn.dispose(); }
});

test("composer keeps legacy input read-only and switches ordinary delivery without submitting", async () => {
  const { InteractiveMode } = await import("../lib/coding-agent/src/modes/interactive/interactive-mode.js");
  const { CustomEditor } = await import("../lib/coding-agent/src/modes/interactive/components/custom-editor.js");
  const { QueueSelection } = await import("../lib/coding-agent/src/modes/interactive/queue-selection.js");
  const { KeybindingsManager } = await import("../lib/coding-agent/src/core/keybindings.js");
  const { Container, setKeybindings } = await import("@earendil-works/pi-tui");
  const { initTheme, getEditorTheme } = await import("@earendil-works/pi-coding-agent/theme");
  const { stripAnsi } = await import("../lib/tui/src/utils.js");
  initTheme("dark", true);
  const mode = Object.create(InteractiveMode.prototype) as any;
  const statuses: string[] = [];
  const held = { id: "held", text: "  possibly already ran  ", delivery: "followUp", blocked: false, waitingReadOnly: true, editable: false };
  const later = { id: "later", text: "later", delivery: "steer", blocked: true };
  mode.connectionState = { sessionActions: { steering: ["later"], followUps: [held.text], ordered: [held, later] } };
  mode.ui = { terminal: { rows: 25 }, hasOverlay: () => false, requestRender() {} };
  mode.getAppKeyDisplay = (key: string) => appKeys[key] ?? (key.endsWith("Older") ? "Alt+Up" : "Alt+Down");
  const appKeys: Record<string, string> = { "app.input.clear": "Esc", "app.message.followUp": "Option+Enter" };
  mode.getEditorKeyDisplay = () => "Enter";
  mode.showStatus = (status: string) => statuses.push(status);
  mode.showError = (error: string) => assert.fail(error);
  mode.queueSelection = new QueueSelection();
  mode.queueMutationChain = Promise.resolve();
  mode.ctrlCExitHintExpiresAt = 0;
  mode.sessionEventGeneration = 1;
  mode.editorContainer = new Container();
  const keybindings = new KeybindingsManager();
  setKeybindings(keybindings);
  const editor = new CustomEditor(mode.ui, getEditorTheme(), keybindings);
  mode.editor = mode.defaultEditor = editor;
  mode.editorContainer.addChild(editor);
  mode.setupEditorSubmitHandler();
  editor.onAction("app.message.navigateOlder", () => mode.browseQueueSelection(-1));
  editor.onAction("app.message.navigateNewer", () => mode.browseQueueSelection(1));
  editor.onAction("app.message.followUp", () => void mode.handleFollowUp());
  editor.onEscape = () => mode.handleEscape();
  mode.agentConnection = {
    abort() { assert.fail("Esc in queue browse interrupted the turn"); },
    prompt() { assert.fail("Browsing the queue must not submit new input"); },
    mutateQueuedMessage() { assert.fail("A legacy waiting entry must not be changed"); },
  };
  editor.setText("keep my draft");
  const key = (data: string) => editor.handleInput(data);
  key("\x1b[1;3A"); // Alt+Up starts at the newest entry.
  assert.equal(editor.getText(), later.text);
  key("\x1b[1;3A");
  assert.equal(editor.getText(), held.text);
  assert.equal(stripAnsi(mode.getQueueSelectionHeader()), "Queue: follow 1 · waiting · read-only · Esc back");
  key("\x1b[13;3u");
  assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), "Queued input is read-only; nothing changed");
  key("\r");
  assert.equal(editor.getText(), held.text);
  editor.setText("");
  key("\r");
  assert.deepEqual(mode.editorContainer.children, [editor]);
  key("\x1b"); // Leaving queue browse restores the draft, not interrupting the turn.
  assert.equal(editor.getText(), "keep my draft");
  assert.equal(mode.getQueueSelectionHeader(), undefined);
  assert.deepEqual(statuses, []);
  mode.connectionState.sessionActions = { steering: ["later"], followUps: [], ordered: [later] };

  const mutations: unknown[][] = [];
  let finishSwitch: ((status: "applied" | "rejected") => void) | undefined;
  mode.agentConnection.prompt = () => assert.fail("A queue switch must not submit new input");
  mode.agentConnection.mutateQueuedMessage = (...args: unknown[]) => {
    mutations.push(args);
    return (args[3] as { type: string }).type === "delivery"
      ? new Promise(resolve => { finishSwitch = resolve; }) : Promise.resolve("applied");
  };
  mode.updatePendingMessagesDisplay = () => {};
  mode.pastedImages = new Map();
  mode.inputSubmissionGeneration = 0;
  editor.getHeaderLine = () => mode.getQueueSelectionHeader();
  editor.setPlaceholder("New-message placeholder");
  key("\x1b[1;3A");
  assert.match(stripAnsi(editor.render(88).join("\n")), /Queue: steer 1 · Option\+Enter to follow · Enter saves · Esc back/);
  editor.setText("unsaved queued edit");
  const originalText = later.text;
  for (const [lane, delivery, label, nextLabel] of [
    ["steering", "followUp", "follow", "steer"], ["followUp", "steer", "steer", "follow"],
  ] as const) {
    key("\x1b[13;3u");
    assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), `Switching to ${label}…`);
    key("\x1b[13;3u"); // A quick repeated key does not send a second update.
    key("\r"); // Enter during the switch must not clear or submit the edit.
    await Promise.resolve();
    assert.ok(finishSwitch);
    assert.deepEqual(mutations.splice(0), [[lane, 0, originalText, { type: "delivery", delivery, queueItemId: later.id }]]);
    mode.connectionState.sessionActions = {
      steering: delivery === "steer" ? [originalText] : [], followUps: delivery === "followUp" ? [originalText] : [],
      ordered: [{ ...later, delivery }],
    };
    mode.refreshQueueSelectionFromState(); // Queue events can beat the RPC reply.
    finishSwitch("applied");
    finishSwitch = undefined;
    await mode.queueMutationChain;
    assert.match(stripAnsi(editor.render(88).join("\n")), new RegExp(`Queue: ${label} 1 · Option\\+Enter to ${nextLabel}`));
    assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), `Delivery switched to ${label}`);
    assert.equal(editor.getText(), "unsaved queued edit");
  }
  key("\x1b[13;3u");
  await Promise.resolve();
  assert.ok(finishSwitch);
  assert.deepEqual(mutations.splice(0), [["steering", 0, originalText, { type: "delivery", delivery: "followUp", queueItemId: later.id }]]);
  finishSwitch("rejected");
  await mode.queueMutationChain;
  assert.match(mode.getQueueSelectionHeader(), /Queue: steer 1/);
  assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), "Could not switch queued delivery");
  assert.equal(editor.getText(), "unsaved queued edit");

  key("\x1b");
  assert.equal(editor.getText(), "keep my draft");
  const host = { ...later, id: "host", text: "peer: notification", editable: false };
  mode.connectionState.sessionActions = { steering: [host.text], followUps: [], ordered: [host] };
  key("\x1b[1;3A");
  assert.doesNotMatch(mode.getQueueSelectionHeader(), /Option\+Enter/);
  key("\x1b[13;3u");
  assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), "Delivery mode cannot be changed for this queued input");
  assert.deepEqual(mutations, []);
  key("\x1b");
  mode.connectionState.sessionActions = { steering: [later.text], followUps: [], ordered: [later] };
  key("\x1b[1;3A");
  key("\r");
  assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), "Queued input unchanged");
  assert.equal(editor.getText(), "keep my draft");
  assert.deepEqual(mutations, []);

  key("\x1b[1;3A");
  editor.setText("");
  assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /New-message placeholder/);
  editor.setText("edited");
  key("\r");
  assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), "Saving queued edit…");
  await mode.queueMutationChain;
  assert.deepEqual(mutations, [["steering", 0, "later", { type: "replace", text: "edited", images: [], lane: "steering", queueItemId: "later" }]]);
  assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), "Queued edit saved");
  assert.equal(editor.getText(), "keep my draft");

  mutations.length = 0;
  key("\x1b[1;3A");
  editor.setText("");
  key("\r");
  await mode.queueMutationChain;
  assert.deepEqual(mutations, [["steering", 0, "later", { type: "delete", queueItemId: "later" }]]);
  assert.equal(mode.getTrayOverrideLabel({ includeQueueFeedback: true }), "Queued input removed");
  assert.equal(editor.getText(), "keep my draft");
});

test("queue input never becomes a new submission when it leaves the queue in the editor", async () => {
  const { InteractiveMode } = await import("../lib/coding-agent/src/modes/interactive/interactive-mode.js");
  const { CustomEditor } = await import("../lib/coding-agent/src/modes/interactive/components/custom-editor.js");
  const { QueueSelection } = await import("../lib/coding-agent/src/modes/interactive/queue-selection.js");
  const { KeybindingsManager } = await import("../lib/coding-agent/src/core/keybindings.js");
  const { setKeybindings } = await import("@earendil-works/pi-tui");
  const { initTheme, getEditorTheme } = await import("@earendil-works/pi-coding-agent/theme");
  initTheme("dark", true);
  const keybindings = new KeybindingsManager();
  setKeybindings(keybindings);
  const mode = Object.create(InteractiveMode.prototype) as any;
  mode.ui = { terminal: { rows: 25 }, requestRender() {} };
  mode.queueSelection = new QueueSelection();
  mode.ctrlCExitHintExpiresAt = 0;
  mode.getAppKeyDisplay = () => "Esc";
  mode.getEditorKeyDisplay = () => "Enter";
  mode.clearShortcutGuide = () => {};
  mode.clearSideQuestion = () => {};
  mode.flushPendingBashComponents = () => {};
  mode.getCurrentModel = () => undefined;
  mode.updatePendingMessagesDisplay = () => {};
  mode.pastedImages = new Map();
  mode.promptStashState = {};
  mode.pendingPromptStashReleases = [];
  mode.inputSubmissionsPending = 0;
  mode.inputSubmissionGeneration = 0;
  const submissions: [string, string][] = [];
  mode.agentConnection = {
    async prompt(text: string, options: { streamingBehavior: string }) { submissions.push([text, options.streamingBehavior]); },
    mutateQueuedMessage() { assert.fail("The successor must not be mutated"); },
    abort() { assert.fail("Leaving queue browse must not interrupt the turn"); },
  };
  const editor = new CustomEditor(mode.ui, getEditorTheme(), keybindings);
  mode.editor = mode.defaultEditor = editor;
  mode.setupEditorSubmitHandler();
  editor.onAction("app.message.navigateOlder", () => mode.browseQueueSelection(-1));
  editor.onAction("app.message.followUp", () => void mode.handleFollowUp());
  editor.onEscape = () => mode.handleEscape();
  const setQueue = (id: string, text: string) => {
    mode.connectionState = { sessionActions: { steering: [text], followUps: [], ordered: [{ id, text, delivery: "steer", blocked: false }] } };
    mode.refreshQueueSelectionFromState();
  };

  // Enter while the original item is still queued does not submit it again.
  setQueue("original", "unchanged");
  editor.handleInput("\x1b[1;3A");
  editor.handleInput("\r");
  editor.handleInput("\x1b[13;3u");
  assert.deepEqual(submissions, []);

  for (const { queued, displayed, edit, keys } of [
    { queued: "a\tb\r\nc", displayed: "a    b\nc", keys: ["\r", "\x1b[13;3u"] },
    { queued: "already queued", displayed: "already queued", edit: "edited while waiting", keys: ["\x1b[13;3u", "\r"] },
    { queued: "already queued", displayed: "already queued", keys: ["\r", "\x1b[13;3u"] },
  ]) {
    editor.setText("unsent draft");
    setQueue("original", queued);
    editor.handleInput("\x1b[1;3A");
    assert.equal(editor.getText(), displayed);
    if (edit) editor.setText(edit);
    setQueue("successor", queued); // Same text, different queue ID.
    for (const key of keys) editor.handleInput(key);
    await Promise.resolve();
    assert.deepEqual(submissions, []);
    assert.equal(editor.getText(), edit ?? displayed);
    assert.match(mode.getQueueSelectionHeader(), /Queue changed · Esc back/);
    editor.handleInput("\x1b");
    assert.equal(mode.getQueueSelectionHeader(), undefined);
    assert.equal(editor.getText(), "unsent draft");
  }
  editor.handleInput("\x1b[13;3u");
  await Promise.resolve();
  assert.deepEqual(submissions, [["unsent draft", "followUp"]]);
});

test("queue previews summarize bursts and adapt to resize without changing the queue", async () => {
  const { QueuedMessagesPreview } = await import("../lib/coding-agent/src/modes/interactive/queued-preview.js");
  const { initTheme } = await import("@earendil-works/pi-coding-agent/theme");
  initTheme("dark", true);
  let rows = 18;
  const entries = Array.from({ length: 8 }, (_, index) => ({
    id: `queue-${index}`, text: `output-${index}`, delivery: "steer" as const, blocked: false,
    editable: false,
  }));
  const preview = new QueuedMessagesPreview(entries, {
    numbered: true, browseKey: "Alt+Up", getRows: () => rows, isRecognizedSlashCommand: () => false,
  });
  const render = (width: number) => preview.render(width).map(line => line.replace(/\x1b\[[0-9;]*m/g, "").trim());
  assert.deepEqual(render(62), [
    "1. steer: output-0", "2. steer: output-1", "╰─ +6 more · Alt+Up to browse",
  ]);
  rows = 9;
  assert.deepEqual(render(52), ["╰─ 8 queued · Alt+Up to browse"]);
  rows = 30;
  assert.match(render(120).join("\n"), /4\. steer: output-3[\s\S]*\+4 more/);
  assert.deepEqual(entries.map(item => item.id), Array.from({ length: 8 }, (_, index) => `queue-${index}`));
});

test("a 9–10 row fullscreen dock keeps the queue above the composer", async () => {
  const { InteractiveMode } = await import("../lib/coding-agent/src/modes/interactive/interactive-mode.js");
  const { CustomEditor } = await import("../lib/coding-agent/src/modes/interactive/components/custom-editor.js");
  const { SubagentSummaryLine } = await import("../lib/coding-agent/src/modes/interactive/components/subagent-summary-line.js");
  const { KeybindingsManager } = await import("../lib/coding-agent/src/core/keybindings.js");
  const { FullscreenViewport, CURSOR_MARKER, Container } = await import("@earendil-works/pi-tui");
  const { stripAnsi } = await import("../lib/tui/src/utils.js");
  const { initTheme, getEditorTheme } = await import("@earendil-works/pi-coding-agent/theme");
  initTheme("dark", true);
  const mode = Object.create(InteractiveMode.prototype) as any;
  let fullscreen = true;
  mode.ui = { terminal: { rows: 9 }, isFullscreen: () => fullscreen, requestRender() {} };
  mode.getAppKeyDisplay = (key: string) => key.endsWith("Older") ? "Alt+Up" : "Alt+Down";
  mode.getEditorKeyDisplay = () => "Enter";
  mode.isRecognizedSlashCommand = () => false;
  mode.pendingMessagesContainer = new Container();
  mode.pendingBashComponents = [];
  mode.recapContainer = new Container();
  mode.recapContainer.addChild({ render: () => ["Conversation details"], invalidate() {} });
  mode.queuedMessagesContainer = new Container();
  mode.footerSlot = new Container();
  mode.editorContainer = new Container();
  const editor = new CustomEditor(mode.ui, getEditorTheme(), new KeybindingsManager());
  mode.defaultEditor = editor;
  editor.focused = true;
  editor.getCompactRows = () => mode.getCompactQueueEditorRows();
  editor.getHeaderLine = () => mode.getQueueSelectionHeader();
  mode.editorContainer.addChild(editor);
  mode.subagentSummaryLine = new SubagentSummaryLine(() => "manage", () => "model");
  mode.subagentSummaryLine.getCompactLayout = () => mode.getCompactQueueEditorRows() !== undefined;
  mode.subagentSummaryLine.setScheduledCounts({ total: 0, active: 0, paused: 0 });
  mode.subagentSummaryLine.setShellCounts({ total: 1, running: 0 });
  mode.queueSelection = {};
  mode.connectionState = { sessionActions: {
    steering: [], followUps: [], ordered: Array.from({ length: 8 }, (_, index) => ({
      id: `queue-${index}`, text: `output-${index}`, delivery: "steer", blocked: false, editable: false,
    })),
  } };
  mode.updatePendingMessagesDisplay();
  const viewport = new FullscreenViewport();
  const transcript = ["Transcript one", "Transcript two", "Executing"];
  const dock = new Container();
  for (const component of mode.getPromptDockComponents()) dock.addChild(component);
  const frame = () => viewport.composeFrame(transcript, dock.render(52), mode.ui.terminal.rows);
  for (const rows of [9, 10]) {
    mode.ui.terminal.rows = rows;
    mode.queueSelection.selected = undefined;
    editor.setText("");
    for (const draft of ["", "draft\n".repeat(7) + "draft cursor"]) {
      editor.setText(draft);
      const lines = frame();
      assert.deepEqual(lines.slice(0, 3), transcript);
      const summary = lines.findIndex(line => line.includes("8 queued · Alt+Up to browse"));
      const cursor = lines.findIndex(line => line.includes(CURSOR_MARKER));
      assert.ok(summary >= 3 && cursor > summary, `queue and cursor at ${rows} rows`);
      assert.match(stripAnsi(lines.at(-1)!), /subagents 0 · scheduled 0 · shells 0/);
      assert.equal(editor.getText(), draft);
    }
    mode.queueSelection.selected = { id: "queue-7", lane: "steering", index: 7 };
    editor.setText("Shell output\noutput-7");
    assert.match(stripAnsi(frame().join("\n")), /8 queued[^\n]*\n[^\n]*read-only[^\n]*\n[^\n]*Shell output[^\n]*\n[^\n]*output-7/);
  }
  mode.ui.terminal.rows = 11;
  assert.equal(mode.getCompactQueueEditorRows(), undefined);
  mode.ui.terminal.rows = 9;
  fullscreen = false;
  assert.equal(mode.getCompactQueueEditorRows(), undefined);
});
