import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractiveMode } from "../lib/coding-agent/src/modes/interactive/interactive-mode.js";
import { NativeAgentConnection } from "./native-agent-connection.js";
import { createNativeAgentsViewBackend } from "./native-agents-view-backend.js";

for (const working of [false, true]) {
  test(`Agents View opens a ${working ? "working" : "saved"} session before history returns and pages on demand`, async t => {
    const session = { id: "target", cwd: process.cwd() };
    const turn = { id: "turn", sessionId: session.id, status: "inProgress" };
    const partial = {
      id: "live", sessionId: session.id, turnId: turn.id, seq: 3, revision: 1,
      state: "running", item: { type: "assistantMessage", text: "in flight" },
    };
    const user = (text: string, seq: number) => ({
      id: text, seq, state: "completed", revision: 1,
      item: { type: "userMessage", content: [{ type: "text", text }] },
    });
    const reads: unknown[] = [];
    let subscription: unknown;
    let release!: () => void;
    let acknowledge!: () => void;
    const connection = NativeAgentConnection.create({ writeLine(line) {
      const { method, id, params } = JSON.parse(line);
      const reply = (result: unknown) => connection.pushChunk(JSON.stringify({ id, result }) + "\n");
      if (method === "session/resume") return reply({ session });
      if (method === "subscription/create") {
        subscription = params;
        return reply({
          subscriptionId: "sub", cursors: [{ streamId: "session:target", seq: 2000 }],
          snapshots: [{ data: {
            session, activeTurn: working ? turn : null,
            queue: working ? [{ queueItemId: "q", position: 1, delivery: "followUp", preview: "queued" }] : [],
          } }],
          recoverySnapshots: working ? [{ item: partial }] : [],
        });
      }
      if (method === "subscription/ack") {
        acknowledge = () => reply({});
        return;
      }
      if (method === "session/queue/list") {
        connection.pushChunk(JSON.stringify({ id, error: { code: -32000, message: "unavailable" } }) + "\n");
        return;
      }
      if (method === "session/items/list" || method === "session/turns/list") {
        reads.push([method, params]);
        if (method === "session/turns/list") return reply({ data: working ? [turn] : [] });
        if (params.cursor?.startsWith("before:")) return reply({ data: [user("older", 1)] });
        release = () => reply({ data: [user("recent", 2)], nextCursor: "before:2" });
        return;
      }
      reply({ agents: [], data: [] });
    } });
    t.after(() => connection.dispose());
    const backend = createNativeAgentsViewBackend({ connection, cwd: session.cwd });
    const { connection: opened } = await backend.openSession({
      ...session, sessionId: session.id, isSessionActive: working, lifecycle: "live",
      activity: working ? "working" : "idle", isStreaming: working, isCompacting: false,
      messageCount: 1000, attachedClients: 0, sessionActions: { queuedCount: 0, steering: [], followUps: [] },
    });
    assert.deepEqual(subscription, {
      selectors: [{ kind: "session", sessionId: session.id }], includeSnapshot: true, replay: "snapshotOnly", after: [],
    });
    acknowledge();
    const snapshot = opened.getInitialSnapshot();
    release();
    const page = await snapshot;
    assert.equal(page.state.isStreaming, working);
    assert.deepEqual(page.state.sessionActions.followUps, working ? ["queued"] : []);
    assert.deepEqual(page.streamingItemIds, working ? ["live"] : undefined);
    assert.deepEqual(page.messages.map(message => message.role), ["user"]);
    const tail = { cursor: "tail", limit: 50, sessionId: session.id };
    assert.deepEqual(reads, [["session/items/list", tail], ["session/turns/list", tail]]);
    const older = await page.loadOlderHistory?.();
    assert.deepEqual(older?.messages.map(message => "content" in message && message.content),
      ["older", "recent"].map(text => [{ type: "text", text }]));
    assert.equal(older?.loadOlderHistory, undefined);
    assert.deepEqual(reads.at(-1), ["session/items/list", { ...tail, cursor: "before:2" }]);
  });
}

test("direct /resume waits for the replacement render without rebuilding the transcript twice", async () => {
  const mode = Object.create(InteractiveMode.prototype);
  const events: unknown[] = [];
  Object.assign(mode, {
    sessionEventGeneration: 1,
    stopWorkingLoader() {},
    agentConnection: {
      async switchSession(id: string, options: unknown) {
        events.push([id, options]);
        mode.sessionEventGeneration++;
        mode.sessionEventQueue = new Promise<void>(resolve => setImmediate(() => {
          events.push("replacement");
          resolve();
        }));
        return { cancelled: false };
      },
    },
    async renderCurrentSessionState() { events.push("rebuild"); },
    showStatus(message: string) { events.push(message); },
  });
  await mode.handleResumeSession("target");
  assert.deepEqual(events, [["target", { historyLoadMode: "paged" }], "replacement", "Resumed session"]);
});

for (const channel of ["assistantMessage", "reasoning"]) {
  test(`paged resume reconciles ${channel} chunks on both sides of subscription/create`, async t => {
    const session = { id: "working" };
    const activeTurn = { sessionId: session.id, id: "turn", status: "inProgress" };
    const envelope = {
      sessionId: session.id, turnId: activeTurn.id, id: "stream", seq: 1, revision: 1, state: "running",
      item: { type: channel, text: "" },
    };
    let reads = 0;
    const delta = (index: number) => conn.pushChunk(JSON.stringify({
      method: `item/${channel}/delta`,
      params: { sessionId: session.id, itemId: envelope.id, chunkIndex: index, delta: String(index) },
    }) + "\n");
    const conn = NativeAgentConnection.create({ writeLine(line) {
      const { method, id } = JSON.parse(line);
      const reply = (result: unknown) => conn.pushChunk(JSON.stringify({ id, result }) + "\n");
      if (method === "session/resume") return reply({ session });
      if (method === "subscription/create") {
        delta(2); // Already included in the recovery snapshot.
        delta(3); // Arrived after the server captured the text but before its response.
        return reply({
          subscriptionId: "sub", snapshots: [{ data: { session, activeTurn } }],
          recoverySnapshots: [{
            item: { ...envelope, item: { type: channel, text: "012" } },
            accumulated: [{ channel, text: "012", nextChunkIndex: 3 }],
          }],
        });
      }
      if (method === "session/items/list") {
        reads++;
        return reply({ data: [envelope] });
      }
      if (method === "session/turns/list") return reply({ data: [activeTurn] });
      reply({ agents: [], data: [] });
    } });
    t.after(() => conn.dispose());
    await conn.switchSession(session.id, { historyLoadMode: "paged" });
    delta(4); // During chat setup, before the UI has subscribed.
    const snapshot = await conn.getInitialSnapshot();
    const content = (text: string) => channel === "reasoning"
      ? [{ type: "thinking", thinking: text }] : [{ type: "text", text }];
    assert.deepEqual(snapshot.messages, []);
    assert.deepEqual((snapshot.streamingMessage as { content: unknown }).content, content("01234"));
    assert.equal(reads, 1);
    const updates: unknown[] = [];
    conn.subscribe(event => {
      if (event.type === "session_event" && event.event.type === "message_update") {
        updates.push((event.event.message as { content: unknown }).content);
      }
    });
    delta(2); // A delayed chunk covered by the subscription.
    delta(5);
    // The live assistant projection always includes its text block, even while thinking.
    const expected = content("012345");
    assert.deepEqual(updates, [channel === "reasoning" ? [...expected, { type: "text", text: "" }] : expected]);
  });
}
