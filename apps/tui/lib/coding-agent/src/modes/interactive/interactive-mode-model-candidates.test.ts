import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentConnection, AgentConnectionModel, AgentConnectionModelCatalog } from "../agent-connection/types.js";
import { InteractiveMode } from "./interactive-mode.js";

type ModelCandidateTestTarget = {
	connectionModelsFetchedAt: number;
	getModelCandidates(): Promise<AgentConnectionModel[]>;
	getScopedModelState(): Array<{ model: AgentConnectionModel }>;
	getAvailableConnectionModels(): AgentConnectionModel[];
	getConnectionAvailableModels(): Promise<AgentConnectionModel[]>;
};

const availableModels = [{ provider: "openai", id: "gpt-4o" }] as unknown as AgentConnectionModel[];

test("switching models shows Native's selected effort before the next footer render", async () => {
	const model = availableModels[0];
	const state = { sessionId: "current", model, thinkingLevel: "high", availableThinkingLevels: ["high"] };
	const rendered: string[] = [];
	const mode = Object.assign(Object.create(InteractiveMode.prototype), {
		connectionState: { sessionId: "current", thinkingLevel: "medium", availableThinkingLevels: ["medium"] },
		agentConnection: { setModel: async () => model, getState: async () => state },
		uiServices: { settingsManager: { setDefaultModelAndProvider() {} } },
		footer: { invalidate() { rendered.push(mode.connectionState.thinkingLevel); } },
		subagentSummaryLine: { invalidate() {} },
		updateWorkingPulse() {},
		updateEditorBorderColor() {},
		setupAutocompleteProvider() {},
	});
	await mode.applySelectedModel(model);
	assert.deepEqual([rendered, mode.connectionState.availableThinkingLevels], [["high"], ["high"]]);
});

test("model candidates reuse a fresh connection catalog without another RPC", async () => {
	const mode = Object.create(InteractiveMode.prototype) as ModelCandidateTestTarget;
	let refreshCount = 0;
	mode.connectionModelsFetchedAt = Date.now();
	mode.getScopedModelState = () => [];
	mode.getAvailableConnectionModels = () => availableModels;
	mode.getConnectionAvailableModels = async () => {
		refreshCount++;
		return availableModels;
	};

	assert.deepEqual(await mode.getModelCandidates(), availableModels);
	assert.equal(refreshCount, 0);
});

test("model candidates refresh a missing connection catalog", async () => {
	const mode = Object.create(InteractiveMode.prototype) as ModelCandidateTestTarget;
	let refreshCount = 0;
	mode.connectionModelsFetchedAt = 0;
	mode.getScopedModelState = () => [];
	mode.getAvailableConnectionModels = () => availableModels;
	mode.getConnectionAvailableModels = async () => {
		refreshCount++;
		return availableModels;
	};

	assert.deepEqual(await mode.getModelCandidates(), availableModels);
	assert.equal(refreshCount, 1);
});

test("picker checks the public catalog even after a recent connected-only read", async () => {
	const mode = Object.create(InteractiveMode.prototype) as {
		agentConnection: AgentConnection;
		connectionModelsRefreshVersion: number;
		connectionModelsFetchedAt: number;
		connectionModelCatalog: AgentConnectionModel[];
		connectionConfiguredProviders: Set<string>;
		getScopedModelState(): Array<{ model: AgentConnectionModel }>;
		getCachedModelCandidates(): AgentConnectionModel[];
		getModelSelectorRefreshPromise(): Promise<AgentConnectionModel[]> | undefined;
	};
	const freshModels = [...availableModels, { provider: "deepseek", id: "deepseek-flash" }] as AgentConnectionModel[];
	let complete!: (catalog: AgentConnectionModelCatalog) => void;
	let remoteChecks = 0;
	mode.agentConnection = {
		refreshModelCatalog: () => {
			remoteChecks++;
			return new Promise((resolve) => { complete = resolve; });
		},
		getModelCatalog: () => { throw new Error("Picker should check remote"); },
	} as unknown as AgentConnection;
	mode.connectionModelsRefreshVersion = 0;
	mode.connectionModelsFetchedAt = Date.now();
	mode.connectionModelCatalog = availableModels;
	mode.connectionConfiguredProviders = new Set(["openai"]);
	mode.getScopedModelState = () => [];
	const first = mode.getModelSelectorRefreshPromise();
	const second = mode.getModelSelectorRefreshPromise();
	assert.equal(remoteChecks, 1);
	assert.deepEqual(mode.getCachedModelCandidates(), availableModels);
	complete({ models: freshModels, configuredProviders: ["openai"] });
	assert.deepEqual(await Promise.all([first, second]), [freshModels, freshModels]);
	assert.equal(mode.getModelSelectorRefreshPromise(), undefined);
});
