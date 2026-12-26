import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { TUI } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "../../lib/coding-agent/src/modes/interactive/components/tool-execution.js";
import { initTheme } from "../../lib/coding-agent/src/modes/interactive/theme/theme.js";
import { createStreamState, nativeNotificationToPiEvents } from "./events.js";
import { nativeItemsToAgentMessages } from "./messages.js";

test("a Native outbound receipt renders the same directional row live and after replay", () => {
  initTheme("dark");
  const input = { code: "await agent_message.send(...)", title: "Send review" };
  const call = { id: "call-item", state: "completed", item: { type: "toolCall", callId: "call", toolName: "ipython", input } };
  const sent = {
    id: "queue-item", message: "Check the retry path.\n\nKeep the failing case.", deliveryStatus: "queued",
    receiverRole: "sibling", target: { activeSessionId: "reviewer-id", sessionId: "reviewer-id", sessionName: "reviewer" },
  };
  const result = { id: "result-item", item: { type: "toolResult", callId: "call", output: {
    content: [{ type: "text", text: "(status: ok)" }],
    details: { stdout: "", stderr: "", status: "ok", durationMs: 35, sentAgentMessages: [sent] },
  } } };
  const state = createStreamState();
  nativeNotificationToPiEvents("item/completed", call, state);
  const events = nativeNotificationToPiEvents("item/completed", result, state);
  assert.deepEqual(events.filter(event => event.type === "ipython_sent_agent_message"), [
    { type: "ipython_sent_agent_message", toolCallId: "call", message: sent },
  ]);
  const completed = events.find(event => event.type === "tool_execution_end");
  assert.ok(completed);
  const restored = nativeItemsToAgentMessages([call, result]).find(message => message.role === "toolResult");
  assert.ok(restored);
  const ui = { requestRender() {} } as unknown as TUI;
  const makeCell = () => new ToolExecutionComponent("ipython", "call", input, { agentLabel: "implementer" }, undefined, ui, process.cwd());
  const liveCell = makeCell();
  const replayCell = makeCell();
  type Result = Parameters<ToolExecutionComponent["updateResult"]>[0];
  liveCell.updateResult(completed.result as Result);
  replayCell.updateResult(restored as unknown as Result);
  const heading = " ◆ agent · implementer → reviewer · queued · Check the retry path. Keep the failing case.";
  for (const cell of [liveCell, replayCell]) {
    assert.ok(cell.render(100).map(stripVTControlCharacters).includes(heading));
    cell.setExpanded(true);
    const expanded = cell.render(100).map(line => stripVTControlCharacters(line).trimEnd());
    assert.ok(expanded.includes(heading));
    assert.ok(expanded.includes(" ╰─ Check the retry path."));
    assert.ok(expanded.includes("    Keep the failing case."));
  }
});
