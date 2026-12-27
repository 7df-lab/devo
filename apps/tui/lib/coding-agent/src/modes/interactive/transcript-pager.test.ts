import assert from "node:assert/strict";
import { test } from "node:test";
import { FullscreenViewport, Text, TUI } from "@earendil-works/pi-tui";
import { ConversationContainer } from "./components/conversation-container.js";
import { initTheme } from "./theme/theme.js";
import { attachTranscriptPager } from "./transcript-pager.js";

initTheme();

function setup() {
	const chat = new ConversationContainer();
	const width = 40;
	const rows = Array.from({ length: 24 }, (_, index) => `recent ${index}`).join("\n");
	const recent = new Text(rows, 0, 0);
	chat.addChild(recent);
	const viewport = new FullscreenViewport();
	const ui = Object.create(TUI.prototype) as TUI;
	Object.assign(ui, { fullscreen: { viewport }, terminal: { columns: width }, requestRender() {} });
	const frame = () => viewport.composeFrame(chat.render(width), ["draft"], 8);
	return { chat, ui, recent, frame };
}

test("page-up anchors wrapped rows while preserving a live append and the draft", async () => {
	const { chat, ui, recent, frame } = setup();
	let calls = 0;
	let release!: () => void;
	const response = new Promise<void>(resolve => { release = resolve; });
	let finish!: () => void;
	const applied = new Promise<void>(resolve => { finish = resolve; });
	attachTranscriptPager(ui, chat, async () => {
		calls++;
		await response;
		return { messages: [] };
	}, async (_, target) => {
		target.addChild(new Text("earlier ".repeat(40), 0, 0));
		target.addChild(recent);
	}, finish);

	frame();
	ui.scrollBy(-2);
	assert.equal(calls, 0);
	ui.scrollBy(-13);
	ui.scrollBy(-1);
	assert.equal(calls, 1);
	const before = frame();
	const live = new Text("live", 0, 0);
	chat.addChild(live);
	release();
	await applied;
	assert.deepEqual(frame(), before);
	assert.equal(chat.children.at(-1), live);
	assert.equal(ui.onScrollNearTop, undefined);
	ui.scrollToTop();
	assert.match(frame()[0]!, /earlier/);
	ui.scrollToBottom();
	assert.match(frame().at(-2)!, /live/);
});

test("a replaced transcript discards a page even if the old render is in progress", async () => {
	const { chat, ui } = setup();
	let release!: () => void;
	const delayed = new Promise<void>(resolve => { release = resolve; });
	attachTranscriptPager(ui, chat, async () => ({ messages: [] }), async (_, target) => {
		await delayed;
		target.addChild(new Text("stale"));
	}, () => assert.fail("old page was installed"));
	const loading = ui.onScrollNearTop!();
	await Promise.resolve();
	const current = new Text("current");
	chat.clear();
	chat.addChild(current);
	release();
	await loading;
	assert.deepEqual(chat.children, [current]);
});
