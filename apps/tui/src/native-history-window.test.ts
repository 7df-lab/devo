import assert from "node:assert/strict";
import { test } from "node:test";
import { readHistoryWindow } from "./native-history-window.js";

test("scrolling past a split tool row restores its original call and turn exactly once", async () => {
  const requests: string[] = [];
  let fail = true;
  const tail = {
    id: "result", seq: 2, revision: 2, turnId: "t1", state: "completed",
    item: { type: "toolResult", callId: "call", output: { content: [{ type: "text", text: "1" }] } },
  };
  const rpc = {
    async request(method: string, params: unknown) {
      const { cursor } = params as { cursor: string };
      requests.push(cursor);
      if (method === "session/turns/list") {
        if (cursor === "tail") return { data: [{ id: "t2", status: "completed" }], nextCursor: "before:10" };
        if (fail) throw new Error("read failed");
        return { data: [{ id: "t1", status: "completed" }] };
      }
      if (cursor === "tail") return { data: [tail], nextCursor: "before:2" };
      return { data: [{
        id: "input", seq: 1, revision: 1, turnId: "t1", state: "completed",
        item: { type: "toolCall", callId: "call", toolName: "ipython", arguments: { code: "print(1)" } },
      }, { ...tail, revision: 1 }] };
    },
  };
  const page = await readHistoryWindow(rpc, "session", () => true);
  assert.ok(page.loadOlderHistory);
  assert.deepEqual(requests, ["tail", "tail"]);
  await assert.rejects(page.loadOlderHistory(), /read failed/);
  fail = false;
  const all = await page.loadOlderHistory();
  assert.deepEqual(requests, ["tail", "tail", "before:2", "before:10", "before:2", "before:10"]);
  assert.deepEqual(all?.messages.map(message => message.role), ["assistant", "toolResult"]);
  const [call, result] = all!.messages;
  assert.ok(call.role === "assistant" && result.role === "toolResult");
  assert.deepEqual(call.content, [{ type: "toolCall", id: "call", name: "ipython", arguments: { code: "print(1)" } }]);
  assert.equal(result.toolCallId, "call");
  assert.equal(result.toolName, "ipython");
  assert.deepEqual({ ...all?.completedItemRevisions }, { input: 1, result: 2 });
  assert.deepEqual(all?.transcriptTurns, { t1: "terminal", t2: "terminal" });
  assert.equal(all?.loadOlderHistory, undefined);
});

test("an attachment lost while paging cannot publish the old transcript", async () => {
  let attached = true;
  const page = await readHistoryWindow({
    async request(method, params) {
      if (method === "session/turns/list") return { data: [] };
      if ((params as { cursor: string }).cursor === "tail") return { data: [], nextCursor: "before:9" };
      attached = false;
      return { data: [{ id: "old" }] };
    },
  }, "session", () => attached);
  assert.ok(page.loadOlderHistory);
  assert.equal(await page.loadOlderHistory(), undefined);
});
