import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Component, TUI } from "@earendil-works/pi-tui";

import { initTheme } from "../theme/theme.js";
import { AssistantMessageComponent } from "./assistant-message.js";
import { buildConversationComponents, createConversationSpacing } from "./conversation-components.js";
import { ToolExecutionComponent } from "./tool-execution.js";
import { AgentMessageComponent } from "./agent-message.js";
import { ShellCompletionComponent } from "./shell-completion.js";
import { ASYNC_BASH_COMPLETION_CUSTOM_TYPE, type CustomMessage } from "../../../core/messages.js";

function assistantMessageWithSpacing(content: "visible" | "tool-only", spacing: "spacer" | "none"): AssistantMessageComponent {
	const component = Object.create(AssistantMessageComponent.prototype) as AssistantMessageComponent;
	component.getSpacingContent = () => content;
	component.hasTrailingSpace = () => spacing === "spacer";
	return component;
}

test("tool adds a prose separator only when the assistant has not provided one", () => {
	assert.equal(createConversationSpacing([assistantMessageWithSpacing("visible", "none")]).shouldAddLeadingSpace(), true);
	assert.equal(createConversationSpacing([assistantMessageWithSpacing("visible", "spacer")]).shouldAddLeadingSpace(), false);
});

test("tool-only assistant message does not get a duplicate leading spacer", () => {
	assert.equal(createConversationSpacing([assistantMessageWithSpacing("tool-only", "spacer")]).shouldAddLeadingSpace(), false);
});

test("consecutive tool execution cells have no spacer between them", () => {
	const previousTool = Object.create(ToolExecutionComponent.prototype) as ToolExecutionComponent;
	assert.equal(createConversationSpacing([previousTool]).shouldAddLeadingSpace(), false);
});

test("tool-only assistant messages do not split consecutive tool cells", () => {
	const previousTool = Object.create(ToolExecutionComponent.prototype) as ToolExecutionComponent;
	const interstitialAssistant = assistantMessageWithSpacing("tool-only", "none");
	assert.equal(createConversationSpacing([previousTool, interstitialAssistant]).shouldAddLeadingSpace(), false);
});

test("revealing streaming thinking does not add separators between tool cells", () => {
	initTheme();
	const first: AssistantMessage = {
		role: "assistant",
		content: [{ type: "toolCall", id: "first", name: "ipython", arguments: { code: "print(1)" } }],
		api: "openai-completions",
		provider: "mock",
		model: "test",
		stopReason: "toolUse",
		timestamp: 1,
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const second: AssistantMessage = {
		...first,
		content: [
			{ type: "thinking", thinking: "Thinking between tool calls\n\n\n    indented\nNext thought" },
			{ type: "toolCall", id: "second", name: "ipython", arguments: { code: "print(2)" } },
		],
	};
	const messages: AgentMessage[] = [];
	for (const [message, toolCallId] of [[first, "first"], [second, "second"]] as const) {
		messages.push(message, {
			role: "toolResult",
			toolCallId,
			toolName: "ipython",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: 1,
		});
	}
	const build = (hideThinkingBlock: boolean) => buildConversationComponents(messages, {
		ui: { requestRender() {} } as unknown as TUI,
		cwd: process.cwd(),
		toolOptions: {},
		getToolDefinition: () => undefined,
		hideThinkingBlock,
	});
	const render = (components: Component[]) => components.flatMap((component) => component.render(100))
		.map((line) => stripVTControlCharacters(line).trim());
	const components = build(false);
	const thinking = components.filter((component) => component instanceof AssistantMessageComponent)[1]!;
	thinking.updateContent(second, true);
	const detailsRows = render(components);
	assert.ok(detailsRows.includes("Thinking between tool calls"));

	thinking.setHideThinkingBlock(true);
	const collapsedRows = render(components);
	const thinkingStart = detailsRows.indexOf("Thinking between tool calls");
	assert.deepEqual(detailsRows.slice(thinkingStart, thinkingStart + 5), [
		"Thinking between tool calls", "", "", "indented", "Next thought",
	]);
	assert.deepEqual([...detailsRows.slice(0, thinkingStart), ...detailsRows.slice(thinkingStart + 5)], collapsedRows);
	assert.deepEqual(collapsedRows, render(build(true)));
	assert.match(collapsedRows.at(-2)!, /print\(1\)/);
	assert.match(collapsedRows.at(-1)!, /print\(2\)/);

	thinking.setHideThinkingBlock(false);
	assert.deepEqual(render(components), detailsRows);
});

for (const expanded of [false, true]) {
	test(`mixed transcript uses no activity gaps and one prose boundary (expanded=${expanded})`, () => {
		initTheme();
		const messages: AgentMessage[] = [];
		const addPython = (id: string, text?: string) => {
			messages.push({
				role: "assistant",
				content: [
					...(text ? [{ type: "text" as const, text }] : []),
					{ type: "toolCall", id, name: "ipython", arguments: { code: `print("${id}")` } },
				],
				api: "openai-completions", provider: "mock", model: "test", stopReason: "toolUse", timestamp: 1,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			}, {
				role: "toolResult", toolCallId: id, toolName: "ipython", content: [], isError: false, timestamp: 1,
			});
		};
		addPython("beforeAgent");
		messages.push({ role: "custom", customType: "Agent message", display: true, timestamp: 2,
			content: "Review paragraph one.\n\nReview paragraph two.", details: { hostCell: { kind: "agent", sender: "reviewer" } } });
		addPython("afterAgent");
		messages.push({ role: "custom", customType: "Background shell", display: true, timestamp: 3,
			content: "  literal first\n\n    literal last", details: { hostCell: { kind: "shell", summary: "exit 0 · npm test", outcome: "success" } } });
		addPython("afterShell");
		addPython("afterProse", "Assistant paragraph one.\n\nAssistant paragraph two.");
		const rows = buildConversationComponents(messages, {
			ui: { requestRender() {} } as unknown as TUI, cwd: process.cwd(), toolOptions: { agentLabel: "main" },
			getToolDefinition: () => undefined, hideThinkingBlock: true, toolsExpanded: expanded,
		}).flatMap((component) => component.render(100)).map(stripVTControlCharacters);
		const find = (text: string) => {
			const index = rows.findIndex((line) => line.includes(text));
			assert.notEqual(index, -1, rows.join("\n"));
			return index;
		};
		const afterAgent = find('python · print("afterAgent")');
		const afterShell = find('python · print("afterShell")');
		const afterProse = find('python · print("afterProse")');
		assert.match(rows[afterAgent - 1]!, expanded ? /Review paragraph two\./ : /◆ agent · reviewer → main/);
		assert.match(rows[afterShell - 1]!, expanded ? /^ {9}literal last/ : /✓ shell · exit 0/);
		assert.equal(rows[afterProse - 1]!.trim(), "");
		assert.match(rows[afterProse - 2]!, /Assistant paragraph two\./);
		assert.equal(rows[find("Assistant paragraph one.") + 1]!.trim(), "");
		if (expanded) {
			assert.equal(rows[find("Review paragraph one.") + 2]!.trim(), "");
			assert.equal(rows[find("literal first") + 1]!.trim(), "");
		}
	});
}

test("local agent and unattached shell retain their leading spacing when expanded", () => {
	initTheme();
	const tool = Object.create(ToolExecutionComponent.prototype) as ToolExecutionComponent;
	const spacing = createConversationSpacing([tool]);
	const agent = new AgentMessageComponent({ role: "custom", customType: "agent_message", content: "Review.",
		display: true, timestamp: 1, details: { id: "agent", message: "Review." } }, undefined,
		{ shouldAddLeadingSpace: spacing.shouldAddLeadingSpace });
	const shell = new ShellCompletionComponent(shellMessage(), /*attached*/ false,
		{ shouldAddLeadingSpace: spacing.shouldAddLeadingSpace });
	for (const cell of [agent, shell, new ShellCompletionComponent(shellMessage())]) {
		const collapsed = cell.render(90).map(stripVTControlCharacters);
		assert.equal(collapsed.length, 1);
		cell.setExpanded(true);
		const expanded = cell.render(90).map(stripVTControlCharacters);
		assert.equal(expanded[0], collapsed[0]);
		assert.ok(expanded.slice(1).every(line => line.trim()));
		cell.setExpanded(false);
		assert.deepEqual(cell.render(90).map(stripVTControlCharacters), collapsed);
	}
});

function shellMessage(): CustomMessage {
	return { role: "custom", customType: ASYNC_BASH_COMPLETION_CUSTOM_TYPE, content: "Shell output.",
		display: true, timestamp: 1, details: { pid: 1, command: "echo hello", exitCode: 0 } };
}

test("an attached shell detail does not introduce or absorb a prose boundary", () => {
	initTheme();
	const prose = assistantMessageWithSpacing("visible", "none");
	const shell = new ShellCompletionComponent(shellMessage(), /*attached*/ true,
		{ shouldAddLeadingSpace: createConversationSpacing([prose]).shouldAddLeadingSpace });
	const following = createConversationSpacing([prose, shell]);
	assert.deepEqual(shell.render(90), []);
	assert.equal(following.shouldAddLeadingSpace(), true);
	shell.setExpanded(true);
	assert.match(stripVTControlCharacters(shell.render(90)[0]!), /Background shell/);
	assert.equal(following.shouldAddLeadingSpace(), true);
});
