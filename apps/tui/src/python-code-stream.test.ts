import assert from "node:assert/strict";
import { test } from "node:test";
import type { TUI } from "@earendil-works/pi-tui";
import { createNativeToPiToolState, projectToolItemStarted, projectToolCallInputDelta } from "./native-to-pi/tools.js";
import { createStreamState, nativeNotificationToPiEvents } from "./native-to-pi/events.js";
import { IPythonCellComponent, getIpythonCodeFromArgs } from "../lib/coding-agent/src/modes/interactive/components/ipython-cell.js";
import { ToolExecutionComponent } from "../lib/coding-agent/src/modes/interactive/components/tool-execution.js";
import { InteractiveMode } from "../lib/coding-agent/src/modes/interactive/interactive-mode.js";
import { initTheme } from "../lib/coding-agent/src/modes/interactive/theme/theme.js";

test("Native Python JSON fragments render source incrementally without executing or duplicating", () => {
  initTheme();
  const tools = createNativeToPiToolState();
  projectToolItemStarted({ id: "item" }, { type: "toolCall", callId: "call", toolName: "ipython", input: {} }, tools);
  const cell = new IPythonCellComponent({ code: "", isPartial: true, argsComplete: false });
  // Use valid JSON source chunks, split within a string escape too.
  const json = JSON.stringify({ code: 'first = 1\nsecond = "quoted"\nthird = 3' });
  const cut = json.indexOf('\\"');
  const pieces = [json.slice(0, cut + 1), json.slice(cut + 1, -2), json.slice(-2)];
  let latest = "";
  for (const piece of pieces) {
    const events = projectToolCallInputDelta({ itemId: "item", delta: JSON.stringify({ tool_use_id: "call", partial_json: piece }) }, tools);
    assert.ok(events.every(event => event.type === "tool_args_update"));
    latest = getIpythonCodeFromArgs(events.at(-1)?.args);
    cell.update({ code: latest, isPartial: true, argsComplete: false });
    assert.match(cell.render(100).join("\n"), /first = 1/);
  }
  assert.equal(latest, 'first = 1\nsecond = "quoted"\nthird = 3');
  assert.equal(cell.render(100).join("\n").match(/third = 3/g)?.length, 1);
});

test("completing a Native text item leaves pending Python source streaming in compact view", async () => {
  initTheme();
  const state = createStreamState();
  const ui = { requestRender() {} } as unknown as TUI;
  const component = new ToolExecutionComponent("ipython", "call", {}, {}, {
    name: "ipython", label: "Python", description: "", parameters: {}, renderShell: "self",
  }, ui, process.cwd());
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    isInitialized: true,
    pendingTools: new Map([["call", component]]),
    ui,
    footer: { invalidate() {} },
    activityTracker: { handleEvent() {} },
    updateConnectionStateFromEvent() {},
    updateWorkingLoaderMessage() {},
    startAssistantStreamingMessage() {},
    ensureAssistantStreamingComponent: () => ({ updateContent() {} }),
  }) as { handleEvent(event: Record<string, unknown>): Promise<void> };

  const tool = { type: "toolCall", callId: "call", toolName: "ipython" };
  const emit = async (method: string, params: unknown) => {
    for (const event of nativeNotificationToPiEvents(method, params, state)) await mode.handleEvent(event);
  };
  const delta = (partial_json: string) => emit("item/toolCall/inputDelta", {
    itemId: "python", delta: JSON.stringify({ tool_use_id: "call", partial_json }),
  });
  const rendered = () => component.render(100).join("\n");

  await emit("item/started", { id: "python", item: { ...tool, input: {} } });
  await emit("item/assistantMessage/delta", { itemId: "text", delta: "Preparing the example." });
  await emit("item/completed", { id: "text", item: { type: "assistantMessage", text: "Preparing the example." } });
  await delta('{"code":"# first streamed comment');
  assert.match(rendered(), /first streamed comment/);
  await delta('\\n# second streamed comment');
  assert.match(rendered(), /second streamed comment/);
  assert.doesNotMatch(rendered(), /waiting for code/);

  await emit("item/started", { id: "python", item: { ...tool, input: { code: "# first streamed comment\n# second streamed comment" } } });
  assert.doesNotMatch(rendered(), /second streamed comment/);
});
