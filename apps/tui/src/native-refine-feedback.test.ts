import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { InteractiveMode } from "@earendil-works/pi-coding-agent/interactive";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent/theme";
import { Container } from "@earendil-works/pi-tui";
import { NativeAgentConnection } from "./native-agent-connection.js";
import { nativeItemsToAgentMessages } from "./native-to-pi/messages.js";
import { createStreamState, nativeNotificationToPiEvents } from "./native-to-pi/events.js";

for (const item of [
  { type: "refinement", refinementId: "r1", summary: "Consolidated guidance", changes: ["Update Memory:m1"] },
  { type: "refinement", refinementId: "r2", summary: "Harness is already clean", changes: [] },
  { type: "warning", code: "refinement_not_applied", message: "Refinement r3 was not applied: provider failed" },
]) {
  test(`refinement outcome stays visible live and on restore: ${item.type}/${item.refinementId}`, () => {
    const envelope = { id: "result", createdAt: "2026-01-01T00:00:00Z", item };
    const state = createStreamState();
    state.imAssistantStreamOpen = true;
    state.openAssistantItem = "ongoing";
    const events = nativeNotificationToPiEvents("item/completed", { item: envelope }, state);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "message_start");
    const restored = nativeItemsToAgentMessages([envelope]);
    assert.deepEqual(events[0].message, restored[0]);
    assert.equal(restored[0].customType, "Refinement");
    assert.equal(restored[0].content, item.type === "warning" ? item.message : item.summary);
    assert.deepEqual(restored[0].details, { hostCell: {
      kind: "refine",
      outcome: item.type === "warning" ? "not-applied" : "applied",
      changes: item.changes ?? [],
      refinementId: item.refinementId,
    } });
    assert.equal(state.imAssistantStreamOpen, true);
    assert.equal(state.openAssistantItem, "ongoing");
  });
}

test("refine admission does not emit a false completion", async () => {
  const events: any[] = [];
  const conn = NativeAgentConnection.create({ writeLine(line) {
    const q = JSON.parse(line);
    if (q.id == null) return;
    const result = q.method === "session/resume" ? { session: { id: "A" } }
      : q.method === "session/refine/run" ? { scheduled: true, refinementId: "r1", note: "Refinement queued" }
      : { data: [], agents: [], subscriptionId: "sub", cursors: [] };
    conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }) + "\n");
  } });
  conn.subscribe(event => { if (event.type === "session_event") events.push(event.event); });
  try {
    await conn.switchSession("A", { historyLoadMode: "deferred" });
    await conn.refine();
    assert.equal(events.filter(e => e.type === "refine_complete").length, 0);
    assert.ok(events.some(e => e.message?.content === "Refinement queued"));
  } finally { await conn.dispose(); }
});

test("Native refine results keep a compact heading through the conversation detail cycle", () => {
  initTheme("dark");
  const chat = new Container();
  const mode = Object.assign(Object.create(InteractiveMode.prototype) as {
    addMessageToChat(message: unknown): void;
    toggleToolOutputExpansion(): void;
  }, {
    conversationDetail: "collapsed",
    chatContainer: chat,
    pendingBashComponents: [],
    getMarkdownThemeWithSettings: getMarkdownTheme,
    ui: { isFullscreen: () => true, requestRender() {} },
  });
  Object.defineProperty(mode, "settingsManager", { value: { setConversationDetail() {} } });
  const history = nativeItemsToAgentMessages([
    { item: { type: "userMessage", origin: { source: "agent", senderName: "reviewer" }, content: [{ type: "text", text: "Confirmed" }] } },
    { item: { type: "refinement", refinementId: "r1", summary: "Consolidated guidance.\n\nKept important context.", changes: ["Update Memory:m1"] } },
    { item: { type: "refinement", refinementId: "r2", summary: "Already clean.", changes: [] } },
    { item: { type: "warning", code: "refinement_not_applied", message: "Provider failed." } },
  ]);
  for (const message of history) mode.addMessageToChat(message);
  const render = () => chat.render(72).map((line) => stripVTControlCharacters(line).trimEnd());
  const collapsed = render();
  assert.deepEqual(collapsed, [
    " ◆ agent · reviewer → this agent · Confirmed",
    " ◆ refine · 1 change applied",
    " ◆ refine · No changes needed",
    " ✗ refine · Not applied",
  ]);
  mode.toggleToolOutputExpansion();
  assert.deepEqual(render(), collapsed);
  mode.toggleToolOutputExpansion();
  assert.deepEqual(render(), [
    collapsed[0], "  ╰─ Confirmed",
    collapsed[1], "  ╰─ Consolidated guidance.", "", "     Kept important context.", "     Update Memory:m1", "     Refinement r1",
    collapsed[2], "  ╰─ Already clean.", "     Refinement r2",
    collapsed[3], "  ╰─ Provider failed.",
  ]);
  mode.toggleToolOutputExpansion();
  assert.deepEqual(render(), collapsed);
});
