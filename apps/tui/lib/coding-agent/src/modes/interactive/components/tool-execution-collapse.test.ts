import assert from "node:assert/strict";
import { test } from "node:test";
import type { TUI } from "@earendil-works/pi-tui";
import { initTheme } from "../theme/theme.js";
import { formatCollapsedToolPreview, summarizeToolArgs, ToolExecutionComponent } from "./tool-execution.js";

test("summarizeToolArgs shows web_search query", () => {
	assert.equal(summarizeToolArgs("web_search", { query: "Rust async docs" }), "Rust async docs");
	assert.equal(summarizeToolArgs("websearch", { q: "short" }), "short");
	assert.equal(summarizeToolArgs("web_search", { action: { type: "search", queries: ["Rust docs", "Async Rust"] } }), "Rust docs; Async Rust");
	assert.equal(summarizeToolArgs("web_search", { type: "open_page", url: "https://example.test" }), "https://example.test");
	assert.equal(summarizeToolArgs("web_fetch", { action: { url: "https://example.test" } }), "https://example.test");
});

test("formatCollapsedToolPreview never keeps huge dumps", () => {
	const huge = Array.from({ length: 200 }, (_, i) => `hit ${i}: ${"x".repeat(80)}`).join("\n");
	const preview = formatCollapsedToolPreview(huge);
	assert.ok(preview.length < 320);
	assert.match(preview, /more lines/);
});

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");

for (const toolName of ["web_search", "web_fetch"]) {
	for (const withDefinition of [false, true]) {
		test(`${toolName} displays bounded results and errors with definition=${withDefinition}`, () => {
			initTheme();
			const ui = { requestRender() {} } as unknown as TUI;
			const cell = new ToolExecutionComponent(toolName, "call", {}, {}, withDefinition ? { name: toolName, label: "Web tool", description: "", parameters: {} } : undefined, ui, process.cwd());
			cell.updateResult({ content: [{ type: "text", text: "Search unavailable: rate limit exceeded" }], isError: true });
			const error = cell.render(80).map(stripAnsi).join("\n");
			assert.match(error, /^ ✗ /);
			assert.match(error, /Search unavailable: rate limit exceeded/);
			const fullText = Array.from({ length: 160 }, (_, index) => `Fetched line ${index}: ${"x".repeat(100)}`).join("\n");
			cell.updateResult({ content: [{ type: "text", text: fullText }], isError: false });
			const collapsed = cell.render(80).map(stripAnsi).join("\n");
			assert.match(collapsed, /Fetched line 0/);
			assert.ok(collapsed.length < 600);
			cell.setExpanded(true);
			assert.match(cell.render(80).map(stripAnsi).join("\n"), /truncated/);
			cell.setExpanded(false);
			assert.equal(cell.render(80).map(stripAnsi).join("\n"), collapsed);
		});
	}
}

test("update_plan renders a dedicated checklist cell", () => {
	initTheme();
	const ui = { requestRender() {} } as unknown as TUI;
	const component = new ToolExecutionComponent(
		"update_plan",
		"plan-1",
		{ plan: [{ step: "Inspect the lifecycle", status: "completed" }] },
		{},
		undefined,
		ui,
		"/tmp",
	);
	component.updateResult({
		content: [{ type: "text", text: "Plan (2 steps):\n[x] Inspect the lifecycle\n[~] Add a regression test" }],
		details: {
			plan: [
				{ step: "Inspect the lifecycle", status: "completed" },
				{ step: "Add a regression test", status: "inProgress" },
			],
		},
		isError: false,
	});

	const renderedLines = component.render(80);
	const rendered = renderedLines.join("\n");
	const plainLines = renderedLines.map(stripAnsi);
	assert.match(plainLines[0] ?? "", /^\s✓ Plan · 2 steps · done$/);
	assert.match(plainLines[1] ?? "", /^\s{2}✓ Inspect the lifecycle$/);
	assert.match(plainLines[2] ?? "", /^\s{2}▶ Add a regression test$/);
	const wrappedLines = component.render(20).map(stripAnsi);
	assert.ok(wrappedLines.some((line) => /^ {4}\S/.test(line)), "wrapped checklist text should align under its task");
	assert.doesNotMatch(rendered, /\u001b\[48;(?:2|5);/);
	assert.doesNotMatch(rendered, /"plan"|update_plan/);
});

test("consecutive Python calls render as compact adjacent rows", () => {
	initTheme();
	const ui = { requestRender() {} } as unknown as TUI;
	const cells = [1, 2, 3].map((index) => {
		const cell = new ToolExecutionComponent(
			"ipython",
			`python-${index}`,
			{ code: `print(${index})` },
			{},
			undefined,
			ui,
			"/tmp",
		);
		cell.markExecutionStarted();
		cell.updateResult({
			content: [{ type: "text", text: String(index) }],
			details: { durationMs: 12 },
			isError: false,
		});
		return cell;
	});
	const renderedRows = cells.flatMap((cell) => cell.render(80));
	assert.equal(renderedRows.length, 3);
	assert.equal(renderedRows.some((line) => line.trim() === ""), false);
	assert.ok(renderedRows.every((line) => line.includes("✓")));
});

test("Python agent message receipts show outgoing routes without replacing the Python row", () => {
	initTheme();
	const ui = { requestRender() {} } as unknown as TUI;
	const cell = new ToolExecutionComponent(
		"ipython",
		"python-message",
		{ code: "await send_review()" },
		{ agentLabel: "Implementer" },
		undefined,
		ui,
		process.cwd(),
	);
	cell.markExecutionStarted();
	cell.updateResult({
		content: [{ type: "text", text: "{'id': 'message-1'}" }],
		details: {
			result: "{'id': 'message-1'}",
			sentAgentMessages: [
				{
					id: "message-1",
					message: "Review ready.\nSecond paragraph.",
					deliveryStatus: "queued",
					receiverRole: "child",
					target: { activeSessionId: "active-id", sessionId: "target-id", sessionName: "Reviewer" },
				},
				{
					id: "message-2",
					message: "All done.",
					deliveryStatus: "delivered",
					receiverRole: "parent",
					target: { activeSessionId: "active-parent-id", sessionId: "parent-id" },
				},
			],
		},
		isError: false,
	});
	const collapsed = cell.render(80).map(stripAnsi);
	assert.match(collapsed[0] ?? "", /^ ✓ python · await send_review\(\)/);
	assert.deepEqual(collapsed.slice(1), [
		" ◆ agent · Implementer → Reviewer · queued · Review ready. Second paragraph.",
		" ◆ agent · Implementer → parent agent · All done.",
	]);
	cell.setExpanded(true);
	const expanded = cell.render(80).map(stripAnsi);
	assert.equal(expanded[0], collapsed[0]);
	assert.ok(expanded.includes(" ╰─ Review ready."));
	assert.ok(expanded.every((line) => line.trim()), "expansion inserts no decorative blank rows");
	assert.ok(expanded.includes("    Second paragraph."));
	assert.doesNotMatch(expanded.join("\n"), /'id': 'message-1'/);
});
