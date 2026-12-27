import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Spacer, Text } from "@earendil-works/pi-tui";
import { initTheme } from "../theme/theme.js";
import { AssistantMessageComponent } from "./assistant-message.js";
import { ConversationContainer } from "./conversation-container.js";
import { UserMessageComponent } from "./user-message.js";

initTheme();

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "mock",
		model: "test",
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function render(chat: ConversationContainer): string[] {
	return chat.render(60).map((row) => stripVTControlCharacters(row).trim());
}

test("ends a message with one separator without changing Markdown paragraph spacing", () => {
	const chat = new ConversationContainer();
	chat.addChild(new AssistantMessageComponent(reply("First paragraph.\n\nSecond paragraph.\n\n")));
	assert.deepEqual(render(chat), ["", "First paragraph.", "", "Second paragraph.", ""]);
});

test("reuses the next visible message's leading separator across empty streaming cells", () => {
	const chat = new ConversationContainer();
	chat.addChild(new AssistantMessageComponent(reply("First reply")));
	chat.addChild(new AssistantMessageComponent({ ...reply(""), content: [] }));
	chat.addChild(new AssistantMessageComponent(reply("Second reply")));
	assert.deepEqual(render(chat), ["", "First reply", "", "Second reply", ""]);
});

test("reuses an explicit separator after a message", () => {
	const chat = new ConversationContainer();
	chat.addChild(new AssistantMessageComponent(reply("Reply")));
	chat.addChild(new Spacer(1));
	chat.addChild(new Text("Status", 1, 0));
	assert.deepEqual(render(chat), ["", "Reply", "", "Status"]);
});

test("adds a separator outside a user bubble only when none follows it", () => {
	const chat = new ConversationContainer();
	const prompt = new UserMessageComponent("Prompt");
	chat.addChild(prompt);
	assert.deepEqual(chat.render(60), [...prompt.render(60), ""]);
	chat.addChild(new AssistantMessageComponent(reply("Reply")));
	assert.deepEqual(render(chat), ["", "Prompt", "", "", "Reply", ""]);
});

test("keeps streaming and completed rows stable and reuses the tool separator", () => {
	const chat = new ConversationContainer();
	const streaming = new AssistantMessageComponent();
	chat.addChild(streaming);
	assert.deepEqual(render(chat), []);
	streaming.updateContent(reply("Partial"), true);
	assert.deepEqual(render(chat), ["", "Partial", ""]);
	const completed = reply("Completed");
	streaming.updateContent(completed, false);
	assert.deepEqual(render(chat), ["", "Completed", ""]);
	streaming.updateContent({
		...completed,
		stopReason: "toolUse",
		content: [...completed.content, { type: "toolCall", id: "tool", name: "ipython", arguments: {} }],
	}, false);
	chat.addChild(new Text("First tool", 1, 0));
	chat.addChild(new Text("Second tool", 1, 0));
	assert.deepEqual(render(chat), ["", "Completed", "", "First tool", "Second tool"]);
});

test("leaves consecutive rows compact when an intervening assistant only shows thinking", () => {
	const chat = new ConversationContainer();
	chat.addChild(new Text("First tool", 1, 0));
	chat.addChild(new AssistantMessageComponent({ ...reply(""), content: [{ type: "thinking", thinking: "Thought" }] }));
	chat.addChild(new Text("Second tool", 1, 0));
	assert.deepEqual(render(chat), ["First tool", "Thought", "Second tool"]);
});

test("moves Markdown table selection regions with an inserted spacer", () => {
	const chat = new ConversationContainer();
	const preceding = new AssistantMessageComponent(reply("Reply"));
	const table = new UserMessageComponent("| Field |\n| --- |\n| Value |");
	chat.addChild(preceding);
	chat.addChild(table);
	const rows = chat.render(60);
	const offset = preceding.render(60).length + 1;
	const regions = table.getSelectionRegions();
	assert.ok(regions.length > 0);
	assert.deepEqual(chat.getSelectionRegions(), regions.map((region) => ({
		...region,
		line: region.line + offset,
		tableTop: region.tableTop + offset,
		tableBottom: region.tableBottom + offset,
	})));
	assert.equal(rows[offset - 1], "");
	chat.clear();
	assert.deepEqual(chat.getSelectionRegions(), []);
});
