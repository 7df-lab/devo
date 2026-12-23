import assert from "node:assert/strict";
import { test } from "node:test";
import { ExplicitLoginModels } from "./explicit-login-models.js";
import { ProviderAuthFlows } from "../lib/coding-agent/src/modes/interactive/auth-flows.js";

test("explicit provider authentication awaits connection setup before catalog refresh and success", async () => {
  const calls: unknown[] = [];
  const flows = new ProviderAuthFlows({
    ui: {} as never,
    modelRegistry: { refresh: () => calls.push("registry") } as never,
    getAvailableModels: async () => [],
    showStatus: () => calls.push("success"),
    showError: () => calls.push("error"),
    onProviderAuthenticated: async (...args) => {
      calls.push(args);
      await Promise.resolve();
      calls.push("configured");
    },
    onAuthChanged: async () => { calls.push("catalog"); },
    onLoginCompleted: () => { calls.push("completed"); },
  });
  const complete = flows as unknown as { completeProviderAuthentication(...args: unknown[]): Promise<unknown> };
  await complete.completeProviderAuthentication("openai-codex", "Codex", "oauth", undefined, "provider", "/test/auth");
  assert.deepEqual(calls, ["registry", ["openai-codex", "oauth", "provider"], "configured", "catalog", "success", "completed"]);
});

test("empty discovery surfaces a selection blocker and cannot write configuration", async () => {
  const calls: unknown[] = [];
  const models = new ExplicitLoginModels({ request: async (method, params) => {
    calls.push({ method, params });
    return { models: { hidden: { enabled: false } } };
  } });
  await assert.rejects(models.discover("openai-codex"), /no models were returned/);
  await models.pinSelected("openai-codex", "hidden");
  assert.deepEqual(models.models(), []);
  assert.deepEqual(calls, [
    { method: "provider/discover", params: { providerId: "openai-codex", forceRefresh: true } },
    { method: "provider/list", params: {} },
  ]);
});

test("public catalog picks pin only the selected model on an existing connection", async () => {
  const writes: unknown[] = [];
  const connection = {
    id: "deepseek", name: "DeepSeek", baseUrl: "https://pinned.example",
    wireApis: ["openai_chat_completions"], credential: "deepseek",
    models: {
      chosen: { name: "Remote name", cost: { input: 2 }, baseUrl: "https://untrusted.example" },
      other: { name: "Other model" },
    },
  };
  let connected = false;
  const models = new ExplicitLoginModels({ request: async (method, params) => {
    if (method === "provider/list") return {
      providers: [connection], connectedProviderIds: connected ? [connection.id] : [],
    };
    writes.push({ method, params });
    return {};
  } });
  await models.pinSelected("deepseek", "chosen");
  assert.deepEqual(writes, []);
  connected = true;
  await models.pinSelected("deepseek", "chosen");
  assert.deepEqual(writes, [{ method: "provider/upsert", params: { defaultModel: "deepseek/chosen", provider: {
    ...connection, enabled: true, modelOverrides: {},
    models: { chosen: {
      origin: "remote", baseUrl: "https://pinned.example", wireApi: "openai_chat_completions", requestModel: "chosen",
    } },
  } } }]);
});

test("failed selected model save blocks session-selection caller", async () => {
  const models = new ExplicitLoginModels({ request: async (method) => {
    if (method === "provider/discover") return { models: { chosen: {} } };
    if (method === "provider/list") return { providers: [{ id: "custom", wireApis: ["responses"], baseUrl: "https://user.example" }] };
    throw new Error("save failed");
  } });
  await models.discover("custom");
  await assert.rejects(models.pinSelected("custom", "chosen"), /save failed/);
});

test("pinning drops stale selection suggestions and never overwrites an already saved model", async () => {
  const writes: unknown[] = [];
  let alreadySaved = false;
  const models = new ExplicitLoginModels({ request: async (method, params) => {
    if (method === "provider/discover") return { models: { chosen: { baseUrl: "https://discovered.example" }, other: {} } };
    if (method === "provider/list") return {
      providers: [{ id: "custom", wireApis: ["openai_responses"], baseUrl: "https://pinned.example" }],
      connectionModels: alreadySaved ? { custom: { chosen: { baseUrl: "https://authored.example" } } } : {},
    };
    writes.push(params);
    return {};
  } });
  await models.discover("custom");
  await models.pinSelected("custom", "chosen");
  await models.pinSelected("custom", "chosen");
  assert.equal(writes.length, 1);
  assert.deepEqual(models.models().map(m => m.id), ["other"]);
  alreadySaved = true;
  await models.discover("custom");
  await models.pinSelected("custom", "chosen");
  assert.equal(writes.length, 1);
  assert.deepEqual(models.models().map(m => m.id), ["other"]);
  models.clear("custom");
  assert.deepEqual(models.models(), []);
});

test("reselecting a legacy Codex pin fills in effort without changing its route or the default", async () => {
  const provider = { id: "openai-codex", name: "Codex", baseUrl: "https://pinned.example", wireApis: ["openai_responses"] };
  const route = { origin: "user", baseUrl: "https://saved.example", requestModel: "gpt-6.2-sol", wireApi: "openai_responses" };
  const reasoning = { reasoningCapability: { levels: ["medium", "xhigh"] }, defaultReasoningEffort: "medium" };
  let saved: Record<string, unknown> = { ...route, name: "Keep my label" };
  const writes: unknown[] = [];
  const models = new ExplicitLoginModels({ request: async (method, params) => {
    if (method === "provider/discover") return { models: { "gpt-6.2-sol": { ...route, ...reasoning, baseUrl: "https://different.example" } } };
    if (method === "provider/list") return { providers: [provider], connectionModels: { "openai-codex": { "gpt-6.2-sol": saved } } };
    writes.push(params);
    return {};
  } });
  await models.discover("openai-codex");
  await models.pinSelected("openai-codex", "gpt-6.2-sol");
  saved = { ...saved, reasoning: false };
  await models.discover("openai-codex");
  await models.pinSelected("openai-codex", "gpt-6.2-sol");
  assert.deepEqual(writes, [{ provider: {
    ...provider, enabled: true, modelOverrides: {},
    models: { "gpt-6.2-sol": { ...route, name: "Keep my label", ...reasoning } },
  } }]);
});

test("selecting a legacy Codex route repairs effort from the published account row only", async () => {
  const provider = { id: "openai-codex", name: "Codex", baseUrl: "https://pinned.example", wireApis: ["openai_responses"] };
  const saved = { origin: "user", requestModel: "chosen", baseUrl: "https://saved.example", name: "Keep my label" };
  const effort = { reasoningCapability: { levels: ["high"] }, defaultReasoningEffort: "high" };
  const row = { ...saved, ...effort, baseUrl: "https://other.example", name: "Live", cost: { input: 1 }, contextWindow: 12345 };
  const writes: unknown[] = [];
  let route: Record<string, unknown> = saved;
  let overrides: Record<string, unknown> = {};
  const models = new ExplicitLoginModels({ request: async (method, params) => {
    if (method === "provider/list") return {
      providers: [{ ...provider, models: { chosen: row, other: { origin: "remote" } }, modelOverrides: overrides }],
      connectedProviderIds: [provider.id],
      connectionModels: { [provider.id]: { chosen: route } },
    };
    assert.equal(method, "provider/upsert");
    writes.push(params);
    return {};
  } });
  await models.pinSelected(provider.id, "chosen");
  for (const authored of [{ reasoning: false }, { ...effort }, { requestModel: "alias" }, { variants: { fast: {} } }]) {
    route = { ...saved, ...authored };
    await models.pinSelected(provider.id, "chosen");
  }
  route = saved;
  overrides = { chosen: { defaultReasoningEffort: "low" } };
  await models.pinSelected(provider.id, "chosen");
  assert.deepEqual(writes, [{ provider: {
    ...provider, enabled: true, modelOverrides: {},
    models: { chosen: { ...saved, ...effort } },
  } }]);
});

test("pin preserves provider settings while excluding unrelated models and discovered metadata", async () => {
  const connection = {
    id: "custom", name: "My provider", description: "Private gateway",
    baseUrl: "https://pinned.example", wireApis: ["openai_responses"], enabled: true,
    headers: { "X-Project": "my-project" }, credential: "stored-credential",
    options: { region: "local" }, request: { timeout: 42 }, compat: { responses: true },
    models: { unrelated: { name: "Do not resend", capabilities: { tools: true } } },
    modelOverrides: { unrelated: { name: "Authored label" } },
  };
  const writes: unknown[] = [];
  const models = new ExplicitLoginModels({ request: async (method, params) => {
    if (method === "provider/discover") return { models: {
      chosen: { name: "Live name", cost: { input: 7 }, capabilities: { tools: true }, contextWindow: 1234 },
      other: { name: "Not selected" },
    } };
    if (method === "provider/list") return { providers: [connection] };
    writes.push(params);
    return {};
  } });
  await models.discover("custom");
  await models.pinSelected("custom", "chosen");
  assert.deepEqual(writes, [{ defaultModel: "custom/chosen", provider: {
    ...connection,
    models: { chosen: { origin: "user", baseUrl: "https://pinned.example", wireApi: "openai_responses", requestModel: "chosen" } },
    modelOverrides: {},
  } }]);
});
