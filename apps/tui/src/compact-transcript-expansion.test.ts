import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { InteractiveMode } from "@earendil-works/pi-coding-agent/interactive";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent/theme";
import { Container, visibleWidth } from "@earendil-works/pi-tui";
import { createNativeHostNotificationCell } from "../lib/coding-agent/src/modes/interactive/components/compact-transcript-cell.js";
import { nativeItemsToAgentMessages } from "./native-to-pi/messages.js";

test("narrow peer routes keep their arrow and expanded Markdown tables remain selectable", () => {
  initTheme("dark");
  const cell = createNativeHostNotificationCell({
    role: "custom", customType: "Agent message", timestamp: 0, display: true,
    details: { hostCell: { kind: "agent", sender: "reviewer-long-nickname" } },
    content: "| Item | State |\n| --- | --- |\n| Review | Ready |",
  }, undefined, "implementer-long-nickname");
  assert.ok(cell);
  const narrow = cell.render(26)[0]!;
  assert.equal(stripVTControlCharacters(narrow), " ◆ agent · revie… → imple…");
  assert.doesNotMatch(stripVTControlCharacters(narrow), /Item|State/);
  assert.ok(visibleWidth(narrow) <= 26);
  cell.setExpanded(true);
  assert.equal(cell.render(26)[0], narrow);
  const wide = cell.render(100).map(stripVTControlCharacters);
  assert.match(wide[0]!, /reviewer-long-nickname → implementer-long-nickname/);
  assert.equal(wide.slice(1).filter(line => line.includes("╰─")).length, 1);
  const regions = cell.getSelectionRegions();
  assert.ok(regions.length > 0);
  assert.ok(regions.every(region => region.col >= 5 && region.line > 0));
  cell.setExpanded(false);
  assert.deepEqual(cell.render(26), [narrow]);
  assert.deepEqual(cell.getSelectionRegions(), []);
});

test("InteractiveMode cycles compact Native notifications with the rest of the transcript", () => {
  initTheme("dark");
  const history = nativeItemsToAgentMessages([
    { item: { type: "userMessage", origin: { source: "agent", senderName: "reviewer" }, content: [
      { type: "text", text: "Agent preview\n\nExpanded agent detail" },
    ] } },
    { item: { type: "userMessage", origin: { source: "backgroundTask" }, content: [
      { type: "text", text: JSON.stringify({ status: "ok", result: {
        handle_id: "shell-1", command: "npm test", running: false, exit_code: 2, output: "Expanded **literal** detail",
      } }) },
    ] } },
    { state: "completed", item: { type: "contextCompaction", summary: "Expanded Markdown summary",
      before: { totalTokens: 850, measured: true }, after: { totalTokens: 280, measured: true } } },
  ]);
  assert.equal(history.length, 3);

  const chat = new Container();
  const detailChanges: string[] = [];
  const mode = Object.assign(Object.create(InteractiveMode.prototype) as {
    addMessageToChat(message: unknown): void;
    toggleToolOutputExpansion(): void;
  }, {
    conversationDetail: "collapsed",
    connectionState: { agentLabel: "main" },
    chatContainer: chat,
    pendingBashComponents: [],
    getMarkdownThemeWithSettings: getMarkdownTheme,
    ui: { isFullscreen: () => true, requestRender() {} },
  });
  Object.defineProperty(mode, "settingsManager", {
    value: { setConversationDetail: (detail: string) => detailChanges.push(detail) },
  });
  const headers = () => chat.children.map(child => stripVTControlCharacters(child.render(62)[0] ?? ""));
  const body = () => chat.render(62).map(line => stripVTControlCharacters(line).trimEnd());
  for (const message of history) mode.addMessageToChat(message);
  const collapsed = body();
  assert.equal(collapsed.length, 3);
  assert.match(collapsed[0]!, /agent · reviewer → main · Agent preview/);
  assert.match(collapsed[1]!, /✗ shell · exit 2 · npm test/);
  assert.match(collapsed[2]!, /compaction · 850 → 280 tokens/);

  mode.toggleToolOutputExpansion();
  assert.deepEqual(body(), collapsed, "intermediate details mode leaves these cells compact");
  mode.toggleToolOutputExpansion();
  assert.deepEqual(headers(), collapsed);
  assert.ok(body().includes("     Expanded agent detail"));
  assert.ok(body().includes("  ╰─ Expanded **literal** detail"));
  assert.ok(body().includes("  ╰─ Expanded Markdown summary"));

  mode.addMessageToChat(history[1]);
  assert.ok(chat.children.at(-1)!.render(62).length > 1, "notifications arriving expanded use the current mode");
  mode.toggleToolOutputExpansion();
  assert.deepEqual(body(), [...collapsed, collapsed[1]]);
  assert.deepEqual(detailChanges, ["details", "expanded", "collapsed"]);
});

test("expanded agent Markdown keeps source blank lines and code indentation", () => {
  initTheme("dark");
  const cell = createNativeHostNotificationCell({
    role: "custom", customType: "Agent message", timestamp: 0, display: true,
    details: { hostCell: { kind: "agent", sender: "reviewer" } },
    content: "**Start**\n\n\n    indented\nEnd",
  });
  assert.ok(cell);
  cell.setExpanded(true);
  assert.deepEqual(cell.render(80).slice(1).map((line) => stripVTControlCharacters(line).trimEnd()), [
    "  ╰─ Start", "", "", "         indented", "     End",
  ]);
});

for (const { name, content, expected } of [
  {
    name: "leading blanks",
    content: "\n\nStart",
    expected: ["", "", "╰─ Start"],
  },
  {
    name: "loose and tight list items",
    content: "- first\n\n\n- second\n- third\n\nTail",
    expected: ["╰─ - first", "", "", "- second", "- third", "", "Tail"],
  },
  {
    name: "nested list and continuation paragraph",
    content: "- outer\n\n  continuation\n  - nested\n\n\n  - next\n\n- last",
    expected: ["╰─ - outer", "", "continuation", "- nested", "", "", "- next", "", "- last"],
  },
]) {
  test(`expanded agent Markdown preserves ${name}`, () => {
    initTheme("dark");
    const cell = createNativeHostNotificationCell({
      role: "custom", customType: "Agent message", timestamp: 0, display: true,
      details: { hostCell: { kind: "agent", sender: "reviewer" } },
      content,
    });
    assert.ok(cell);
    const collapsed = cell.render(80);
    cell.setExpanded(true);
    assert.deepEqual(cell.render(80).slice(1).map((line) => stripVTControlCharacters(line).trim()), expected);
    cell.setExpanded(false);
    assert.deepEqual(cell.render(80), collapsed);
  });
}
