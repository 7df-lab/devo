import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeServerArgs, openCliSession } from "./cli-session-overrides.js";
import { NativeAgentConnection } from "./native-agent-connection.js";

for (const failure of ["none", "session/items/list", "session/turns/list"]) {
  test(`CLI resume shares paginated history and retries incomplete reads (failure: ${failure})`, async (t) => {
    const reads: string[] = [];
    let failed = false;
    const conn = NativeAgentConnection.create({
      writeLine(line) {
        const { id, method, params } = JSON.parse(line);
        if (id == null) return;
        const respond = (result: unknown) => conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
        if (method === "session/resume") return respond({ session: { id: params.sessionId } });
        if (method === "subscription/create") return respond({ subscriptionId: "sub", cursors: [] });
        if (!failed && method === failure) {
          failed = true;
          reads.push("error");
          const error = { code: -32603, message: "Transient error" };
          conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id, error }) + "\n");
          return;
        }
        if (method === "session/items/list") {
          const text = params.cursor === "tail" ? "latest" : "earlier";
          reads.push(`${params.cursor}/${params.limit}`);
          return respond({
            data: [{
              id: text, seq: params.cursor === "tail" ? 2 : 1, revision: 1, state: "completed",
              item: { type: "userMessage", content: [{ type: "text", text }] },
            }],
            nextCursor: params.cursor === "tail" ? "before:2" : null,
          });
        }
        if (method === "session/turns/list") {
          reads.push(`turns/${params.cursor}/${params.limit}`);
          return respond({ data: [{ id: "turn", status: "completed" }] });
        }
        respond({ data: [], agents: [] });
      },
    });
    t.after(() => conn.dispose());

    await openCliSession(conn, "  saved  ");
    const [snapshot, concurrent] = await Promise.all([conn.getInitialSnapshot(), conn.getInitialSnapshot()]);
    assert.equal(snapshot.state.sessionId, "saved");
    assert.equal(snapshot.messages.length, 1);
    assert.deepEqual(snapshot.transcriptTurns, { turn: "terminal" });
    assert.deepEqual(concurrent.messages, snapshot.messages);
    const partial = failure === "session/turns/list" ? ["tail/50"] : [];
    const prior = failure === "none" ? [] : [...partial, "error"];
    const initial = [...prior, "tail/50", "turns/tail/50"];
    assert.deepEqual(reads, initial);

    assert.ok(snapshot.loadOlderHistory);
    const [all, repeated] = await Promise.all([snapshot.loadOlderHistory(), snapshot.loadOlderHistory()]);
    assert.equal(all, repeated);
    assert.equal(all?.loadOlderHistory, undefined);
    assert.deepEqual(all?.messages.map(message => "content" in message ? message.content : undefined), [
      [{ type: "text", text: "earlier" }],
      [{ type: "text", text: "latest" }],
    ]);
    assert.deepEqual(reads, [...initial, "before:2/50"]);
  });
}

test("CLI opens a fresh session only when no resume target was provided", async () => {
  const calls: string[] = [];
  const connection = {
    async newSession() { calls.push("new"); return { cancelled: false }; },
    async switchSession(id: string) { calls.push(id); return { cancelled: true }; },
  };
  await openCliSession(connection, undefined);
  await assert.rejects(openCliSession(connection, "missing"), /Failed to resume session missing/);
  assert.deepEqual(calls, ["new", "missing"]);
});

test("CLI log level reaches only the explicit stdio server launch", () => {
  assert.deepEqual(nativeServerArgs("debug"), ["--log-level", "debug", "server", "--transport", "stdio"]);
  assert.deepEqual(nativeServerArgs(undefined), ["server", "--transport", "stdio"]);
  assert.deepEqual(nativeServerArgs("unexpected"), ["server", "--transport", "stdio"]);
});

test("CLI requests a snapshot without durable replay and preserves in-flight text", async (t) => {
  const session = { id: "saved", status: "active" };
  const activeTurn = { id: "live", sessionId: session.id, status: "inProgress" };
  const item = {
    id: "partial", sessionId: session.id, turnId: activeTurn.id, seq: 4, revision: 1, state: "running",
    item: { type: "assistantMessage", text: "live prefix" },
  };
  const calls: unknown[] = [];
  const conn = NativeAgentConnection.create({ writeLine(line) {
    const { id, method, params } = JSON.parse(line);
    if (id == null) return;
    const respond = (result: unknown) => conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    if (method === "session/resume") return respond({ session });
    if (method === "subscription/create") {
      calls.push(params);
      return respond({
        subscriptionId: "sub", cursors: [], snapshots: [{ data: { session, activeTurn } }],
        recoverySnapshots: [{ item }, { item: { ...item, id: "stale", sessionId: "another" } }],
      });
    }
    if (method === "session/items/list") return respond({ data: [{ ...item, item: { ...item.item, text: "" } }] });
    if (method === "session/turns/list") return respond({ data: [activeTurn] });
    respond({ data: [], agents: [] });
  } });
  t.after(() => conn.dispose());
  await openCliSession(conn, session.id);
  assert.deepEqual(calls, [{
    selectors: [{ kind: "session", sessionId: session.id }], includeSnapshot: true, replay: "snapshotOnly", after: [],
  }]);
  const snapshot = await conn.getInitialSnapshot();
  assert.deepEqual(snapshot.messages, []);
  assert.deepEqual(snapshot.streamingItemIds, ["partial"]);
  assert.deepEqual((snapshot.streamingMessage as { content: unknown }).content, [{ type: "text", text: "live prefix" }]);
  const updates: unknown[] = [];
  conn.subscribe(event => {
    if (event.type === "session_event" && event.event.type === "message_update") {
      updates.push((event.event.message as { content: unknown }).content);
    }
  });
  conn.pushChunk(JSON.stringify({
    jsonrpc: "2.0", method: "item/assistantMessage/delta",
    params: { sessionId: session.id, turnId: activeTurn.id, itemId: item.id, delta: " suffix" },
  }) + "\n");
  assert.deepEqual(updates, [[{ type: "text", text: "live prefix suffix" }]]);
});
