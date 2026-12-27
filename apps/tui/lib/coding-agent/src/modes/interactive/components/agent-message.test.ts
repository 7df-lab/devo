import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { AgentSessionMessage } from "../../../core/agent-messages.js";
import { initTheme } from "../theme/theme.js";
import { AgentMessageComponent } from "./agent-message.js";

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");

test("local received message shows the sender and receiver in route order", () => {
	initTheme();
	const message: AgentSessionMessage = {
		role: "custom",
		customType: "agent_message",
		content: "Review ready.\nSecond paragraph.",
		display: true,
		timestamp: 0,
		details: {
			id: "message-1",
			from: { sessionName: "Reviewer", sessionId: "sender-id" },
			fromRelationship: "child",
			message: "Review ready.\nSecond paragraph.",
		},
	};
	const cell = new AgentMessageComponent(message, undefined, {
		agentLabel: "Implementer",
		shouldAddLeadingSpace: () => false,
	});
	const heading = " ◆ agent · Reviewer → Implementer · Review ready. Second paragraph.";
	assert.deepEqual(cell.render(80).map(stripAnsi), [heading]);
	assert.equal(cell.render(30).length, 1);
	assert.ok(cell.render(30).every((line) => visibleWidth(line) <= 30));
	cell.setExpanded(true);
	assert.deepEqual(cell.render(80).map(stripAnsi), [heading, " ╰─ Review ready.", "    Second paragraph."]);
});

test("local received message uses a recorded target name and a relationship fallback", () => {
	initTheme();
	const message: AgentSessionMessage = {
		role: "custom",
		customType: "agent_message",
		content: "Review ready.",
		display: true,
		timestamp: 0,
		details: {
			id: "message-1",
			fromRelationship: "parent",
			target: { activeSessionId: "active-id", sessionId: "receiver-id", sessionName: "Target" },
			message: "Review ready.",
		},
	};
	assert.deepEqual(new AgentMessageComponent(message).render(80).map(stripAnsi), [
		" ◆ agent · parent agent → Target · Review ready.",
	]);
});
