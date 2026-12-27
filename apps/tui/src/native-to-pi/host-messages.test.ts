import { test } from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ASYNC_BASH_COMPLETION_CUSTOM_TYPE, type CustomMessage } from "../../lib/coding-agent/src/core/messages.js";
import { createNativeHostNotificationCell } from "../../lib/coding-agent/src/modes/interactive/components/compact-transcript-cell.js";
import { initTheme } from "../../lib/coding-agent/src/modes/interactive/theme/theme.js";
import { hostMessageForkText, queueEditableText, queuePreviewText, queueSelectionText } from "../native-connection-ops.js";
import { nativeItemToAgentMessages } from "./messages.js";
import { createStreamState, nativeNotificationToPiEvents } from "./events.js";

for (const [source, label] of Object.entries({ agent: "Agent message", backgroundTask: "Background notification", schedule: "Scheduled notification" })) {
  for (const delivery of ["followUp", "steer"]) {
    test(`${source}/${delivery} is labeled non-human in live and replay`, () => {
      const origin = { source, delivery, eventId: "event-1", sender: "worker-1" };
      const envelope = { id: "item-1", createdAt: "2026-11-09T00:00:00Z", item: {
        type: "userMessage", content: [{ type: "text", text: "Result ready" }], origin,
      } };
      const expected = {
        role: "custom", customType: label, display: true,
        details: source === "agent" ? { origin, hostCell: { kind: "agent", sender: "worker-1" } } : { origin },
        content: [{ type: "text", text: "Result ready" }],
        timestamp: Date.parse(envelope.createdAt),
      };
      assert.deepEqual(nativeItemToAgentMessages(envelope), [expected]);
      assert.deepEqual(nativeNotificationToPiEvents("item/started", { item: envelope }, createStreamState()), [
        { type: "message_start", message: expected }, { type: "message_end", message: expected },
      ]);
    });
  }
}

test("missing origin preserves human messages including legacy text prefixes", () => {
  const envelope = { createdAt: "2026-11-09T00:00:00Z", item: { type: "userMessage", content: [{ type: "text", text: "[Agent message] still human" }] } };
  const expected = { role: "user", content: envelope.item.content, timestamp: Date.parse(envelope.createdAt) };
  assert.deepEqual(nativeItemToAgentMessages(envelope), [expected]);
  assert.deepEqual(nativeNotificationToPiEvents("item/started", { item: envelope }, createStreamState()), [
    { type: "message_start", message: expected }, { type: "message_end", message: expected },
  ]);
});

for (const [source, label] of Object.entries({ agent: "worker-1", backgroundTask: "Background", schedule: "Scheduled" })) {
  test(`${source} pending notification has a compact label`, () => {
    const origin = { source, sender: "worker-1", eventId: "event-1", delivery: "followUp" };
    const text = `${label}: Result ready`;
    assert.deepEqual(nativeNotificationToPiEvents("queue/updated", { queue: [{ preview: "Result ready", origin }] }, createStreamState()), [{
      type: "session_action_update", actions: { queuedCount: 1, steering: [], followUps: [text], ordered: [{ id: "", text, delivery: "followUp", blocked: false, editable: false }] },
    }]);
  });
}

const owner = "ses_0123456789abcdef0123456789abcdef";
const scheduleOrigin = { source: "schedule", sender: owner, eventId: "schedule:job:123", delivery: "steer" };
const shellOrigin = { source: "backgroundTask", sender: `${owner}:bash:handle-1`, eventId: `background:${owner}:bash:handle-1:completed`, delivery: "steer" };

function plainLine(line: string): string {
  return stripVTControlCharacters(line).trimEnd();
}

function hostItem(origin: Record<string, unknown>, text: string) {
  return { createdAt: "2026-11-09T00:00:00Z", item: { type: "userMessage", origin, content: [{ type: "text", text }] } };
}

function hostQueueEntry(origin: Record<string, unknown>, text: string, preview = text.slice(0, 80)) {
  return { origin, queueItemId: "opaque-queue-id", position: 1, delivery: "steer" as const, preview, input: [{ type: "text", text }] };
}

test("scheduled notification uses the full instruction without the opaque sender", () => {
  const instruction = "Check the current build and summarize the errors.\nSkip network checks.";
  const entry = hostQueueEntry(scheduleOrigin, instruction, "Check the current…");
  const preview = "Scheduled: Check the current build and summarize the errors.";
  const text = `${preview}\nSkip network checks.`;
  assert.deepEqual(nativeNotificationToPiEvents("queue/updated", { queue: [entry] }, createStreamState()), [{
    type: "session_action_update", actions: {
      queuedCount: 1, steering: [text], followUps: [], ordered: [{
        id: entry.queueItemId, text, preview, delivery: "steer", blocked: false, editable: false,
      }],
    },
  }]);
  assert.equal(hostMessageForkText(scheduleOrigin, instruction), `[Scheduled notification] ${instruction}`);
  const [message] = nativeItemToAgentMessages(hostItem(scheduleOrigin, instruction));
  assert.deepEqual(message.content, [{ type: "text", text: instruction }]);
  assert.deepEqual(message.details, { origin: scheduleOrigin });
  assert.equal(createNativeHostNotificationCell(message as unknown as CustomMessage), undefined);
  const named = { ...scheduleOrigin, senderName: "Build check" };
  assert.equal(queuePreviewText({ ...entry, origin: named }), "Scheduled · Build check: Check the current build and summarize the errors.");
});

test("shell result has a compact preview and literal output in live and replay", () => {
  initTheme("dark");
  const raw = JSON.stringify({ status: "ok", result: {
    handle_id: "handle-1", running: false, command: "npm test", exit_code: 0,
    output: "\u001b[2J**literal**\r\n  second line\n", error: null,
  } });
  const envelope = hostItem(shellOrigin, raw);
  const entry = hostQueueEntry(shellOrigin, raw);
  const summary = "exit 0 · npm test";
  const output = "**literal**\n  second line";
  assert.equal(queuePreviewText(entry), `Shell: ${summary}`);
  assert.equal(queueSelectionText(entry), `Shell: ${summary}\n${output}`);
  assert.equal(queueEditableText(entry), undefined);
  assert.equal(queuePreviewText({ ...entry, input: undefined }), "Background");
  assert.equal(hostMessageForkText(shellOrigin, raw), `Shell: ${summary}`);

  const message = {
    role: "custom", customType: "Background shell", display: true,
    details: { origin: shellOrigin, hostCell: { kind: "shell", summary, outcome: "success" } },
    content: output, timestamp: Date.parse(envelope.createdAt),
  } satisfies CustomMessage;
  assert.deepEqual(nativeItemToAgentMessages(envelope), [message]);
  assert.deepEqual(nativeNotificationToPiEvents("item/started", { item: envelope }, createStreamState()), [
    { type: "message_start", message }, { type: "message_end", message },
  ]);
  assert.equal(envelope.item.content[0].text, raw);
  assert.equal(entry.input[0].text, raw);
  const cell = createNativeHostNotificationCell(message);
  assert.ok(cell);
  const collapsed = cell.render(60);
  assert.deepEqual(collapsed.map(plainLine), [" ✓ shell · exit 0 · npm test"]);
  cell.setExpanded(true);
  const expanded = cell.render(60);
  assert.equal(expanded[0], collapsed[0]);
  const details = expanded.slice(1).map(plainLine).filter(Boolean);
  assert.equal(details.length, 2);
  assert.match(details[0], /^  ╰─ \*\*literal\*\*$/);
  assert.equal(details[1], "       second line");
  cell.setExpanded(false);
  assert.deepEqual(cell.render(60), collapsed);

  // A human or another host source can quote the identical JSON without being recast as a shell result.
  assert.deepEqual(nativeItemToAgentMessages({ ...envelope, item: { ...envelope.item, origin: undefined } }), [{
    role: "user", content: envelope.item.content, timestamp: Date.parse(envelope.createdAt),
  }]);
  assert.deepEqual(nativeItemToAgentMessages(hostItem(scheduleOrigin, raw))[0].content, envelope.item.content);
});

test("background shell display keeps failures and ignores unrelated JSON", () => {
  initTheme("dark");
  const command = "run check " + "with another argument ".repeat(8) + "COMMAND_TAIL";
  const failed = JSON.stringify({ status: "ok", result: { handle_id: "handle-1", running: false,
    command, exit_code: 7, output: "diagnostic", error: "diagnostic" } });
  const entry = hostQueueEntry(shellOrigin, failed);
  const summary = `failed · exit 7 · ${command}`;
  assert.equal(queueSelectionText(entry), `Shell: ${summary}\ndiagnostic`);
  const [failure] = nativeItemToAgentMessages(hostItem(shellOrigin, failed));
  assert.deepEqual(failure.details, { origin: shellOrigin, hostCell: { kind: "shell", summary, outcome: "error" } });
  const cell = createNativeHostNotificationCell(failure as unknown as CustomMessage);
  assert.ok(cell);
  const width = 46;
  const collapsed = cell.render(width);
  assert.equal(collapsed.length, 1);
  assert.match(plainLine(collapsed[0]), /^ ✗ shell · failed · exit 7 · .*…$/);
  assert.ok(visibleWidth(collapsed[0]) <= width);
  cell.setExpanded(true);
  const expanded = cell.render(width);
  assert.equal(expanded[0], collapsed[0]);
  for (const columns of [width, 24]) {
    const lines = cell.render(columns);
    const details = lines.slice(1).map(plainLine);
    const reconstructed = details.slice(0, -1).map(line => line.replace(/^\s*╰─ /, "").trim()).join(" ");
    assert.equal(reconstructed, summary, "expanded details restore the entire status and command");
    assert.match(details.at(-1) ?? "", /^ {2,}diagnostic$/);
    assert.ok(lines.every(line => visibleWidth(line) <= columns));
  }
  cell.setExpanded(false);
  assert.deepEqual(cell.render(width), collapsed);
  const canceled = JSON.stringify({ outcome: "terminal", task: { kind: "command", state: "canceled",
    command: { command: "long check" } }, output: "Command canceled" });
  assert.equal(queueSelectionText(hostQueueEntry(shellOrigin, canceled)), "Shell: canceled · long check\nCommand canceled");
  const [warning] = nativeItemToAgentMessages(hostItem(shellOrigin, canceled));
  assert.deepEqual(warning.details, { origin: shellOrigin, hostCell: { kind: "shell", summary: "canceled · long check", outcome: "warning" } });
  const warningCell = createNativeHostNotificationCell(warning as unknown as CustomMessage);
  assert.ok(warningCell);
  assert.deepEqual(warningCell.render(60).map(plainLine), [" ! shell · canceled · long check"]);
  const exec = JSON.stringify({ outcome: "terminal", task: { kind: "command", state: "completed",
    command: { command: "printf done", exit_code: 0 } }, output: "Process exited with code 0\ndone" });
  assert.equal(queueSelectionText(hostQueueEntry(shellOrigin, exec)), "Shell: exit 0 · printf done\ndone");
  const other = '{"status":"ok","result":{"command":"not a shell result"}}';
  assert.equal(queueSelectionText(hostQueueEntry(shellOrigin, other)), `Background: ${other}`);
  const [unrelated] = nativeItemToAgentMessages(hostItem(shellOrigin, other));
  assert.deepEqual(unrelated.content, [{ type: "text", text: other }]);
  assert.equal(createNativeHostNotificationCell(unrelated as unknown as CustomMessage), undefined);
});

test("agent cell keeps the sender and preview stable and expands the full Markdown body", () => {
  initTheme("dark");
  const rawSender = "\u001b[31mreviewer\u001b[0m";
  const origin = { source: "agent", sender: "ses_child", senderName: rawSender, eventId: "explicit-message" };
  const body = "## Found two missing tests and kept enough evidence to verify the fix.\n\n- Verify the **router**\n- Re-run before release";
  const raw = `\u001b[2J${body.replaceAll("\n", "\r\n")}`;
  const envelope = hostItem(origin, raw);
  const [message] = nativeItemToAgentMessages(envelope);
  assert.deepEqual(message, {
    role: "custom", customType: "Agent message", display: true,
    details: { origin, hostCell: { kind: "agent", sender: "reviewer" } },
    content: [{ type: "text", text: body }], timestamp: Date.parse(envelope.createdAt),
  });
  const entry = hostQueueEntry(origin, raw);
  assert.equal(queuePreviewText(entry), `reviewer: ${body.split("\n", 1)[0]}`);
  assert.equal(hostMessageForkText(origin, raw), `[Agent message · reviewer] ${body}`);
  assert.equal(origin.senderName, rawSender);
  assert.equal(envelope.item.content[0].text, raw);

  const cell = createNativeHostNotificationCell(message as CustomMessage, undefined, "main");
  assert.ok(cell);
  for (const width of [100, 46]) {
    const collapsed = cell.render(width);
    assert.equal(collapsed.length, 1);
    const header = plainLine(collapsed[0]);
    assert.match(header, /^ ◆ agent · reviewer → main · Found two/);
    if (width === 46) assert.match(header, /…$/);
    assert.ok(visibleWidth(collapsed[0]) <= width);
    cell.setExpanded(true);
    const expanded = cell.render(width);
    assert.equal(expanded[0], collapsed[0]);
    const details = expanded.slice(1).map(plainLine).join("\n");
    assert.match(details, /^ {2,}.*Verify the router$/m);
    assert.match(details, /^ {2,}.*Re-run before release$/m);
    assert.doesNotMatch(details, /From: reviewer|\*\*router\*\*/);
    cell.setExpanded(false);
    assert.deepEqual(cell.render(width), collapsed);
  }
});

test("local background completion is not treated as a Native host notification", () => {
  const message: CustomMessage = {
    role: "custom", customType: ASYNC_BASH_COMPLETION_CUSTOM_TYPE, display: true,
    content: "Process exited with code 0", timestamp: 0,
  };
  assert.equal(createNativeHostNotificationCell(message), undefined);
});

for (const status of ["waiting_for_input", "completed", "failed", "interrupted", "canceled", "closed"]) {
  test(`automatic child ${status} completion is omitted from live and replay transcript projection`, () => {
    const origin = { source: "agent", sender: "ses_child", senderName: "Reviewer", eventId: `child:ses_child:turn_1:${status}`, delivery: "followUp" };
    const text = `[system] Child agent /root/reviewer (ses_child) ${status}.\nUseful result`;
    const envelope = { createdAt: "2026-11-09T00:00:00Z", item: { type: "userMessage", origin, content: [{ type: "text", text }] } };
    assert.deepEqual(nativeItemToAgentMessages(envelope), []);
    assert.deepEqual(nativeNotificationToPiEvents("item/started", { item: envelope }, createStreamState()), []);
    assert.equal(envelope.item.content[0].text, text, "projection must not mutate durable/model text");
  });
}

test("system-looking user and explicit agent messages are never stripped", () => {
  const text = "[system] Child agent /root/reviewer (ses_child) completed.\nActual quoted message";
  for (const origin of [undefined, { source: "agent", sender: "ses_child", eventId: "explicit-message" }, { source: "agent", sender: "other", eventId: "child:ses_child:turn_1:completed" }, { source: "backgroundTask", sender: "ses_child", eventId: "child:ses_child:turn_1:completed" }]) {
    const result = nativeItemToAgentMessages({ item: { type: "userMessage", content: [{ type: "text", text }], ...(origin ? { origin } : {}) } });
    assert.ok(JSON.stringify(result).includes(JSON.stringify(text).slice(1, -1)));
  }
});

test("explicit inter-agent messages remain visible even when they resemble child completion text", () => {
  const origin = { source: "agent", sender: "ses_child", eventId: "explicit-message" };
  const text = "[system] Child agent /root/reviewer (ses_child) failed.\nAdditional diagnostic";
  const [result] = nativeItemToAgentMessages({ item: { type: "userMessage", origin, content: [{ type: "text", text }] } });
  assert.deepEqual(result.content, [{ type: "text", text }]);
  assert.deepEqual(result.details, { origin, hostCell: { kind: "agent", sender: "ses_child" } });
});
