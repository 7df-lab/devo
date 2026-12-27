import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelCatalogRefresh } from "./model-catalog-refresh.js";
import { NativeAgentConnection } from "./native-agent-connection.js";

test("background checks coalesce, respect cooldown and retry when due", async () => {
  let now = 0;
  const calls: unknown[] = [];
  let complete!: (result: unknown) => void;
  const refresh = new ModelCatalogRefresh({ request: async (method, params) => {
    calls.push({ method, params });
    return new Promise((resolve) => { complete = resolve; });
  } }, () => now);
  const first = refresh.refresh();
  assert.equal(refresh.refresh(), first);
  complete({ status: "offline" });
  await first;
  await refresh.refresh();
  assert.deepEqual(calls, [{ method: "model/catalog/refresh", params: { policy: "ifStale" } }]);
  now = 60_000;
  const second = refresh.refresh();
  complete({ status: "offline" });
  await second;
  assert.equal(calls.length, 2);
});

test("a catalog check delegates source discovery to the server in one request", async () => {
  const calls: unknown[] = [];
  const refresh = new ModelCatalogRefresh({ request: async (method, params) => {
    calls.push({ method, params });
    return method === "provider/list" ? { connectedProviderIds: ["openai-codex", "custom"] } : { status: "cached" };
  } });
  await refresh.refresh();
  assert.deepEqual(calls, [
    { method: "model/catalog/refresh", params: { policy: "ifStale" } },
  ]);
});

test("failed requests are silent, back off and can recover", async () => {
  let now = 1;
  let attempts = 0;
  const refresh = new ModelCatalogRefresh({ request: async () => {
    attempts++;
    if (attempts === 1) throw new Error("offline");
    return { status: "offline" };
  } }, () => now);
  await refresh.refresh();
  await refresh.refresh();
  assert.equal(attempts, 1);
  now += 60_000;
  await refresh.refresh();
  assert.equal(attempts, 2);
});

test("a failed catalog refresh can be explicitly retried without leaking its error", async () => {
  const attempts: Array<{ method: string; policy?: string }> = [];
  let connection: NativeAgentConnection;
  connection = NativeAgentConnection.create({ writeLine: (line) => {
    const { id, method, params } = JSON.parse(line);
    const respond = (result: unknown) => connection.pushChunk(JSON.stringify({ id, result }) + "\n");
    if (method === "model/catalog/refresh" || method === "provider/discover") {
      attempts.push({ method, ...(params?.policy ? { policy: params.policy } : {}) });
      respond({ status: "failed", message: "Sensitive upstream URL" });
    } else if (method === "provider/list") {
      respond({ providers: [{ id: "openai-codex", baseUrl: "https://pinned.example" }], connectedProviderIds: ["openai-codex"] });
    } else if (method === "credential/list") {
      respond({ credentials: [{ id: "openai-codex", kind: "oauth" }] });
    } else respond({ models: [] });
  } });
  const first = await connection.refreshModelCatalog();
  const second = await connection.refreshModelCatalog();
  const retry = await connection.refreshModelCatalog({ force: true });
  assert.deepEqual(attempts, [
    { method: "model/catalog/refresh", policy: "ifStale" },
    { method: "model/catalog/refresh", policy: "force" },
  ]);
  assert.deepEqual(first, { models: [], configuredProviders: ["openai-codex"], refreshFailed: true });
  assert.deepEqual(second, first);
  assert.deepEqual(retry, first);
  await connection.dispose();
});

test("Native cached reads stay immediate while a remote update is pending", async () => {
  let release!: () => void;
  let currentModel = "cached-model";
  let connection: NativeAgentConnection;
  const respond = (id: number, result: unknown) => connection.pushChunk(JSON.stringify({ id, result }) + "\n");
  connection = NativeAgentConnection.create({ writeLine: (line) => {
    const { id, method } = JSON.parse(line);
    if (method === "model/catalog/refresh") {
      release = () => { currentModel = "fresh-model"; respond(id, { status: "updated" }); };
    } else if (method === "model/list") {
      respond(id, { models: [{ provider: "openai", id: currentModel, name: currentModel }] });
    } else if (method === "provider/list") {
      respond(id, { providers: [], connectedProviderIds: ["openai"] });
    } else if (method === "credential/list") {
      respond(id, { credentials: [] });
    } else {
      throw new Error(`Unexpected request: ${method}`);
    }
  } });
  const cached = await connection.getModelCatalog();
  const updating = connection.refreshModelCatalog();
  assert.deepEqual(await connection.getModelCatalog(), cached);
  release();
  const fresh = await updating;
  assert.deepEqual(fresh.models.map(({ provider, id }) => ({ provider, id })), [{ provider: "openai", id: "fresh-model" }]);
  assert.deepEqual(fresh.configuredProviders, ["openai"]);
});


test("transport failure is visible and explicit retries bypass the cooldown", async () => {
  let attempts = 0;
  const policies: unknown[] = [];
  const refresh = new ModelCatalogRefresh({ request: async (_method, params) => {
    attempts++;
    policies.push(params.policy);
    if (attempts === 1) throw new Error("offline");
    return { status: "updated" };
  } });
  await refresh.refresh();
  assert.equal(refresh.refreshFailed, true);
  await refresh.refresh();
  assert.equal(attempts, 1);
  await refresh.refresh(true);
  assert.equal(attempts, 2);
  assert.deepEqual(policies, ["ifStale", "force"]);
  assert.equal(refresh.refreshFailed, false);
});
