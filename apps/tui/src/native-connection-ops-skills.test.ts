import { test } from "node:test";
import assert from "node:assert/strict";
import { mapSkillSourceInfo, parseQueueWireEntries, queueEditableText } from "./native-connection-ops.js";
import { nativeItemToAgentMessages } from "./native-to-pi/messages.js";
import { skillPromptInput } from "./native-skills.js";

test("skill edits round-trip Native input and disable editing for mixed attachments", () => {
  const inputs = ["/skill:word", "/skill:delegate-review Read\nthen report"].map(skillPromptInput);
  const entries = parseQueueWireEntries([
    { queueItemId: "skill", input: inputs[0] },
    { queueItemId: "task", input: inputs[1] },
    { queueItemId: "image", input: [...inputs[1]!, { type: "image", uri: "data:image/png," }] },
    { queueItemId: "host", input: inputs[0], origin: { source: "agent" } },
  ]);
  assert.deepEqual(entries.map(queueEditableText), [
    "/skill:word", "/skill:delegate-review Read\nthen report", undefined, undefined,
  ]);
  assert.deepEqual(nativeItemToAgentMessages({
    createdAt: 100, item: { type: "userMessage", content: inputs[1] },
  }), [{
    role: "user", timestamp: 100, content: [
      { type: "text", text: "/skill:delegate-review" },
      { type: "text", text: "Read\nthen report" },
    ],
  }]);
});

test("desktop and terminal planning requests have the same editable text and transcript", () => {
  const terminal = skillPromptInput("/plan Review the change");
  const desktop = [...terminal].reverse();
  const [entry] = parseQueueWireEntries([{ queueItemId: "plan", input: desktop }]);
  const text = queueEditableText(entry!);
  assert.equal(text, "/skill:plan Review the change");
  assert.deepEqual(skillPromptInput(text!), terminal);
  const message = (content: typeof terminal) => nativeItemToAgentMessages({
    createdAt: 100, item: { type: "userMessage", content },
  });
  assert.deepEqual(message(desktop), message(terminal));
});

test("system skills map to builtin autocomplete tag", () => {
  const info = mapSkillSourceInfo({
    name: "goal",
    path: "/skills/goal/SKILL.md",
    scope: "system",
    source: "System",
  });
  assert.equal(info.source, "builtin");
  assert.equal(info.scope, "path");
});

test("user skills keep user scope", () => {
  const info = mapSkillSourceInfo({
    name: "mine",
    path: "/home/.agents/skills/mine/SKILL.md",
    scope: "user",
    source: "User",
  });
  assert.equal(info.scope, "user");
  assert.notEqual(info.source, "builtin");
});

test("repo skills map to project scope", () => {
  const info = mapSkillSourceInfo({
    name: "local",
    path: "/repo/.agents/skills/local/SKILL.md",
    scope: "repo",
    source: "Workspace",
  });
  assert.equal(info.scope, "project");
});
