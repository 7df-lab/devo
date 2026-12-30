/**
 * Verifies: NativeAgentConnection prompt/abort/snapshot main path over fake stdio.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionImportFileNotFoundError } from "@earendil-works/pi-coding-agent";
import {
  NativeAgentConnection,
  approvalScopeForOptionId,
  nativeImageUserInputs,
  reverseRpcToExtensionUiRequest,
} from "./native-agent-connection.js";
import { parseGoalSlash } from "./native-connection-ops.js";
import type { NativeTrafficLog, NativeTrafficRecord } from "./native-traffic-log.js";
import { resolveDevoHome } from "./host.js";

type RpcHandler = (
  method: string,
  params: Record<string, unknown>,
  respond: (result: unknown) => void,
  respondError: (message: string, code?: string | number) => void,
) => boolean;

function createFakeServer(
  connRef: { current: NativeAgentConnection | null },
  extraHandlers: RpcHandler[] = [],
) {
  const lines: string[] = [];
  const pendingEntries: Record<string, unknown>[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const writeLine = (line: string) => {
    lines.push(line);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg.id as number | undefined;
    const method = String(msg.method ?? "");
    if (id == null) return;
    const params =
      msg.params && typeof msg.params === "object"
        ? (msg.params as Record<string, unknown>)
        : {};
    requests.push({ method, params });

    const respond = (result: unknown) => {
      connRef.current?.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    };
    const respondError = (message: string, code: string | number = -32602) => {
      connRef.current?.pushChunk(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code, message },
        })}\n`,
      );
    };

    for (const handler of extraHandlers) {
      if (handler(method, params, respond, respondError)) return;
    }

    if (method === "initialize") {
      respond({ protocolVersion: 1, serverInfo: { name: "devo", version: "0" } });
      return;
    }
    if (method === "session/new") {
      respond({
        session: {
          id: "sess_test",
          title: "Test",
          cwd: process.cwd(),
          model: { provider: "openai", id: "gpt-test", input: ["text"] },
          version: 1,
        },
      });
      return;
    }
    if (method === "subscription/create") {
      const selectors = params.selectors;
      if (!Array.isArray(selectors) || selectors.length === 0) {
        respondError("subscription/create requires selectors");
        return;
      }
      for (const sel of selectors) {
        const s = sel as Record<string, unknown>;
        if (s.type != null && s.kind == null) {
          respondError("subscription selectors must use kind, not type");
          return;
        }
        if (s.kind !== "session" || !s.sessionId) {
          respondError("expected { kind: \"session\", sessionId }");
          return;
        }
      }
      respond({ subscriptionId: "sub_1", cursors: [] });
      return;
    }
    if (method === "subscription/delete") {
      respondError("use subscription/unsubscribe, not delete");
      return;
    }
    if (method === "subscription/unsubscribe") {
      respond({ ok: true });
      return;
    }
    if (method === "subscription/ack") {
      respond({ ok: true });
      return;
    }
    if (method === "session/items/list") {
      if ("items" in params) {
        respondError("session/items/list result uses Page.data, not items on params");
        return;
      }
      respond({ data: [], nextCursor: null });
      return;
    }
    if (method === "session/list") {
      respond({
        data: [
          {
            id: "sess_test",
            settings: { permissionProfile: "default" },
          },
        ],
        nextCursor: null,
      });
      return;
    }
    if (method === "session/turns/list") {
      respond({ data: [], nextCursor: null });
      return;
    }
    if (method === "session/fork") {
      respond({
        session: {
          id: "sess_forked",
          title: "Forked",
          cwd: process.cwd(),
          model: { provider: "openai", id: "gpt-test", input: ["text"] },
          version: 1,
        },
      });
      return;
    }
    if (method === "session/resume") {
      respond({
        session: {
          id: String(params.sessionId ?? "sess_resumed"),
          title: "Resumed",
          cwd: process.cwd(),
          model: { provider: "openai", id: "gpt-test", input: ["text"] },
          version: 1,
        },
      });
      return;
    }
    if (method === "session/tree/read") {
      respond({ tree: [], leafId: "item_leaf" });
      return;
    }
    if (method === "session/tree/navigate") {
      respond({
        leafId: params.entryId ?? null,
        cancelled: false,
        editorText: "draft from tree",
      });
      return;
    }
    if (method === "session/queue/list") {
      respond({ entries: pendingEntries });
      return;
    }
    if (method === "session/queue/push") {
      const entry = {
        queueItemId: `q_${pendingEntries.length + 1}`,
        position: pendingEntries.length,
        delivery: "followUp",
        preview: String((params.input as Array<{text?: string}>)?.[0]?.text ?? "queued"),
        input: params.input ?? [],
      };
      pendingEntries.push(entry);
      respond({ outcome: "queued", entry });
      return;
    }
    if (method === "turn/steer") {
      if (!params.expectedTurnId || !Array.isArray(params.input)) {
        respondError("turn/steer requires expectedTurnId + input");
        return;
      }
      respond({ outcome: "injected", itemId: "item_steer_1" });
      return;
    }
    if (method === "session/queue/remove") {
      respond({});
      return;
    }
    if (method === "session/queue/update") {
      respond({
        entry: {
          queueItemId: params.queueItemId,
          position: params.position ?? 0,
          preview: "updated",
          input: params.input ?? [],
        },
      });
      return;
    }
    if (method === "context/usage/read") {
      respond({
        occupancy: { tokensUsed: 100, contextWindow: 1000 },
      });
      return;
    }
    if (method === "skill/list") {
      respond({
        skills: [
          {
            id: "s1",
            name: "demo",
            description: "Demo skill",
            path: "/skills/demo",
            enabled: true,
            source: "user",
            scope: "user",
          },
        ],
      });
      return;
    }
    if (method === "tool/list") {
      respond({ tools: [{ name: "ipython", source: "builtin" }] });
      return;
    }
    if (method === "mcp/list") {
      respond({ servers: [{ name: "time", enabled: true }] });
      return;
    }
    if (method === "workspace/changes/read") {
      respond({ views: [{ files: [{ path: "README.md" }] }] });
      return;
    }
    if (method === "provider/list") {
      respond({
        providers: [],
        connectedProviderIds: [],
        connectionModels: {},
      });
      return;
    }
    if (method === "credential/set") {
      respond({
        credential: {
          id: "cred_1",
          provider: params.provider,
          masked: "***",
          kind: params.kind,
        },
      });
      return;
    }
    if (method === "credential/list") {
      respond({ credentials: [] });
      return;
    }
    if (method === "credential/delete") {
      respond({});
      return;
    }
    if (method === "session/goal/read") {
      respond({ goal: null });
      return;
    }
    if (method === "session/goal/set") {
      if (typeof params.objective !== "string" || !params.ifExists || !params.idempotencyKey) {
        respondError("session/goal/set requires objective, ifExists, idempotencyKey");
        return;
      }
      respond({
        goal: {
          id: "goal_1",
          objective: params.objective,
          status: "active",
        },
      });
      return;
    }
    if (
      method === "session/goal/pause" ||
      method === "session/goal/resume" ||
      method === "session/goal/cancel" ||
      method === "session/goal/complete" ||
      method === "session/goal/clear"
    ) {
      if (!params.expectedGoalId) {
        respondError(`${method} requires expectedGoalId`);
        return;
      }
      respond(
        method === "session/goal/clear"
          ? {}
          : {
              goal: {
                id: params.expectedGoalId,
                status:
                  method === "session/goal/pause"
                    ? "paused"
                    : method === "session/goal/complete"
                      ? "completed"
                      : method === "session/goal/cancel"
                        ? "failed"
                        : "active",
              },
            },
      );
      return;
    }
    if (method === "turn/start") {
      respond({ turn: { id: "turn_1" } });
      queueMicrotask(() => {
        const c = connRef.current;
        if (!c) return;
        c.pushChunk(
          `${JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn_1" } } })}\n`,
        );
        c.pushChunk(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "item/assistantMessage/delta",
            params: { itemId: "a1", delta: "Hi" },
          })}\n`,
        );
        c.pushChunk(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              id: "a1",
              item: { type: "assistantMessage", text: "Hi" },
            },
          })}\n`,
        );
        c.pushChunk(
          `${JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn_1" } } })}\n`,
        );
      });
      return;
    }
    if (method === "session/interrupt") {
      const scope = params.scope as Record<string, unknown> | undefined;
      if (!scope || scope.scope !== "session" || !scope.sessionId) {
        respondError('session/interrupt requires { scope: { scope: "session", sessionId } }');
        return;
      }
      respond({ interrupted: true });
      return;
    }
    if (method === "session/metadata/update") {
      if (params.patch != null) {
        respondError("session/metadata/update is flat; do not nest patch");
        return;
      }
      if (!params.sessionId || params.expectedVersion == null) {
        respondError("session/metadata/update requires sessionId and expectedVersion");
        return;
      }
      respond({
        session: {
          id: params.sessionId,
          version: Number(params.expectedVersion) + 1,
          title: params.title,
          model: params.model,
          settings: params.settings,
        },
      });
      return;
    }
    if (method === "model/list") {
      respond({
        models: [
          { provider: "openai", id: "gpt-test", input: ["text", "image"] },
          { provider: "openai", id: "gpt-other", input: ["text"] },
        ],
      });
      return;
    }
    if (method === "task/start") {
      if (params.kind !== "process" || !params.command || !params.sessionId) {
        respondError("task/start requires kind=process, sessionId, command");
        return;
      }
      respond({ itemId: "bash_1" });
      queueMicrotask(() => {
        const c = connRef.current;
        if (!c) return;
        c.pushChunk(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "item/started",
            params: {
              item: { type: "process", id: "bash_1", command: params.command },
            },
          })}\n`,
        );
        c.pushChunk(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              id: "bash_1",
              item: { type: "process", id: "bash_1", status: "completed", exitCode: 0 },
            },
          })}\n`,
        );
      });
      return;
    }
    if (method === "task/read") {
      respond({ outputTail: "ok\n", item: { status: "completed", exitCode: 0 } });
      return;
    }
    if (method === "session/schedule/list") {
      respond({ jobs: [] });
      return;
    }
    if (method === "session/heartbeat/command") {
      const args = String(params.args ?? "").trim();
      if (!params.sessionId) {
        respondError("session/heartbeat/command requires sessionId");
        return;
      }
      if (!args || args === "status") {
        respond({ action: "status", job: null });
        return;
      }
      if (args === "pause" || args === "resume" || args === "clear") {
        respond({
          action: args,
          job: {
            jobId: "job_1",
            kind: "heartbeat",
            status: args === "clear" ? "stopped" : args === "pause" ? "paused" : "active",
            sessionId: params.sessionId,
            schedule: "every 1h",
            instruction: "ping",
            deliveryMode: "steer",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            runCount: 0,
          },
        });
        return;
      }
      // set: optional --follow-up, then schedule + instruction
      const tokens = args.split(/\s+/);
      let deliveryMode = "steer";
      let i = 0;
      if (tokens[0] === "--follow-up") {
        deliveryMode = "followUp";
        i = 1;
      }
      const schedule = tokens[i] ?? "every 1h";
      const instruction = tokens.slice(i + 1).join(" ") || "ping";
      respond({
        action: "set",
        job: {
          jobId: "job_1",
          kind: "heartbeat",
          status: "active",
          sessionId: params.sessionId,
          schedule,
          instruction,
          deliveryMode,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          runCount: 0,
        },
      });
      return;
    }
    if (method === "session/schedule/upsert") {
      if (!params.kind || !params.sessionId) {
        respondError("session/schedule/upsert requires kind and sessionId");
        return;
      }
      respond({
        job: {
          jobId: "job_1",
          kind: params.kind,
          schedule: params.schedule,
          instruction: params.instruction ?? params.prompt,
          prompt: params.prompt ?? params.instruction,
          deliveryMode: params.deliveryMode ?? "steer",
          sessionId: params.sessionId,
          status: "active",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          runCount: 0,
        },
      });
      return;
    }
    if (method === "session/schedule/update" || method === "session/schedule/delete") {
      respond({
        job: {
          jobId: params.jobId,
          kind: "heartbeat",
          status: method === "session/schedule/delete" ? "stopped" : "paused",
          sessionId: "sess_test",
          schedule: "every 1h",
          instruction: "ping",
          deliveryMode: "steer",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          runCount: 0,
        },
      });
      return;
    }
    if (method === "session/export") {
      if (!params.sessionId || (params.format !== "jsonl" && params.format !== "html")) {
        respondError("session/export requires sessionId and format jsonl|html");
        return;
      }
      respond({ path: String(params.path ?? `export.${params.format}`) });
      return;
    }
    if (method === "session/import") {
      respond({ sessionId: "ses_imported" });
      return;
    }
    respond({});
  };

  return { lines, writeLine, requests, pendingEntries };
}

async function bootConnection(
  extraHandlers: RpcHandler[] = [],
  trafficLog?: NativeTrafficLog,
) {
  const connRef: { current: NativeAgentConnection | null } = { current: null };
  const fake = createFakeServer(connRef, extraHandlers);
  const conn = NativeAgentConnection.create({
    writeLine: fake.writeLine,
    cwd: process.cwd(),
    trafficLog,
  });
  connRef.current = conn;
  await conn.initialize({ name: "test", version: "0" });
  await conn.newSession();
  return { conn, fake };
}

test("connect initializes, creates session, and returns InteractiveMode snapshot", async () => {
  const { conn, fake } = await bootConnection();

  const snap = await conn.getInitialSnapshot();
  assert.equal(snap.state.sessionId, "sess_test");
  assert.equal(snap.state.isStreaming, false);
  assert.ok(Array.isArray(snap.messages));

  const models = await conn.getAvailableModels();
  assert.equal(models[0]?.id, "gpt-test");
  assert.deepEqual(models[0]?.input, ["text", "image"]);

  const create = fake.requests.find((r) => r.method === "subscription/create");
  assert.ok(create);
  assert.equal((create!.params.selectors as Array<{ kind: string }>)[0]?.kind, "session");

  const usage = fake.requests.find((r) => r.method === "context/usage/read");
  assert.ok(usage, "subscription/resume path should call context/usage/read");

  await conn.dispose();
  const unsub = fake.requests.filter((r) => r.method === "subscription/unsubscribe");
  assert.ok(unsub.length >= 1);
  assert.equal(
    fake.requests.some((r) => r.method === "subscription/delete"),
    false,
  );
});


test("skills are discovered and toggled through Native without submitting a prompt", async () => {
  const pathToSkill = path.join(process.cwd(), "skills", "word", "SKILL.md");
  const word = { name: "word", path: pathToSkill, source: "System", scope: "system", enabled: true, description: "Write reports" };
  const { conn, fake } = await bootConnection([
    (method, params, respond) => {
      if (method === "skill/list") respond({ skills: [word] });
      else if (method === "skill/set_enabled") {
        word.enabled = Boolean(params.enabled);
        respond({ skills: [word] });
      } else return false;
      return true;
    },
  ]);
  try {
    const messages: string[] = [];
    conn.subscribe((event) => {
      if (event.type === "extension_ui_request") messages.push(String(event.request.payload.message));
    });
    assert.ok((await conn.getCommands()).some(c => c.name === "skills"));
    await conn.prompt("/skills office");
    assert.match(messages.at(-1)!, /\/skill:word.*Word.*\.docx/);
    await conn.prompt("/skills disable word");
    assert.deepEqual(fake.requests.find(r => r.method === "skill/set_enabled")?.params, {
      path: pathToSkill, cwd: process.cwd(), enabled: false,
    });
    assert.equal((await conn.getCommands()).some(c => c.name === "skill:word"), false);
    assert.deepEqual((await conn.getResourceSnapshot()).skills, []);
    await conn.prompt("/skills enable word");
    assert.ok((await conn.getCommands()).some(c => c.name === "skill:word"));
    await assert.rejects(() => conn.prompt("/skills disable unknown"), /No skill/);
    await assert.rejects(() => conn.prompt("/skills disable"), /Usage/);
    assert.equal(fake.requests.some(r => r.method === "turn/start"), false);
  } finally {
    await conn.dispose();
  }
});

test("duplicate skill names include disabled copies and never appear as runnable shortcuts", async () => {
  const base = path.join(process.cwd(), "skills");
  const skills = [
    { name: "word", path: path.join(base, ".system", "word", "SKILL.md"), scope: "system", enabled: true },
    { name: "word", path: path.join(base, "word", "SKILL.md"), scope: "user", enabled: false },
    { name: "excel", path: path.join(base, ".system", "excel", "SKILL.md"), scope: "system", enabled: true },
  ];
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "skill/list") return false;
    respond({ skills });
    return true;
  }]);
  try {
    const messages: string[] = [];
    conn.subscribe(event => {
      if (event.type === "extension_ui_request") messages.push(String(event.request.payload.message));
    });
    await conn.prompt("/skills office");
    const output = messages.at(-1)!;
    assert.match(output, /Disabled copies also count/);
    assert.ok(skills.slice(0, 2).every(skill => output.includes(skill.path)));
    assert.doesNotMatch(output, /\/skill:word/);
    assert.deepEqual((await conn.getCommands()).filter(c => c.source === "skill").map(c => c.name), ["skill:excel"]);
    assert.deepEqual((await conn.getResourceSnapshot()).skills.map(skill => skill.name), ["excel"]);
    await assert.rejects(conn.prompt("/skills enable word"), /Multiple skills/);
    assert.equal(fake.requests.some(r => r.method === "skill/set_enabled" || r.method === "turn/start"), false);
  } finally {
    await conn.dispose();
  }
});

test("explicit skill commands use Native structured input for turns and queued follow-ups", async () => {
  const { conn, fake } = await bootConnection();
  try {
    await assert.rejects(conn.prompt("/skill:"), /Usage/);
    assert.equal((await conn.getState()).isStreaming, false);
    await conn.prompt("/skill:command-check Look here\nthen there");
    await conn.waitForIdle();
    assert.deepEqual(fake.requests.find(r => r.method === "turn/start")?.params.input, [
      { type: "skill", name: "command-check" }, { type: "text", text: "Look here\nthen there" },
    ]);
    await conn.followUp("/skill:delegate-review");
    assert.deepEqual(fake.requests.find(r => r.method === "session/queue/push")?.params.input, [
      { type: "skill", name: "delegate-review" },
    ]);
    await conn.prompt("Explain /skill:word and $excel");
    assert.deepEqual(fake.requests.filter(r => r.method === "turn/start").at(-1)?.params.input, [
      { type: "text", text: "Explain /skill:word and $excel" },
    ]);
  } finally {
    await conn.dispose();
  }
});

test("/plan uses explicit skill input without changing session settings", async () => {
  const plan = { name: "plan", scope: "system", enabled: false };
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "skill/list") return false;
    respond({ skills: [plan] });
    return true;
  }]);
  try {
    assert.ok(!(await conn.getCommands()).some(command => command.name === "plan"));
    plan.enabled = true;
    const commands = (await conn.getCommands()).map(command => command.name);
    assert.ok(commands.includes("plan"));
    assert.ok(commands.includes("skill:plan"));
    assert.ok(!commands.includes("build"));
    const requests = fake.requests.length;
    await assert.rejects(conn.prompt("/plan "), /Usage: \/plan/);
    await assert.rejects(conn.followUp("/plan"), /Usage: \/plan/);
    assert.equal(fake.requests.length, requests);
    assert.equal((await conn.getState()).isStreaming, false);
    await conn.prompt("/plan Inspect this\nthen propose a migration", {
      images: [{ type: "image", data: "AA==", mimeType: "image/png" }],
    });
    await conn.waitForIdle();
    const input = [
      { type: "skill", name: "plan" },
      { type: "text", text: "Inspect this\nthen propose a migration" },
      { type: "image", uri: "data:image/png;base64,AA==", mimeType: "image/png" },
    ];
    assert.deepEqual(fake.requests.find(r => r.method === "turn/start")?.params.input, input);
    await conn.followUp("/plan Revise it");
    assert.deepEqual(fake.requests.find(r => r.method === "session/queue/push")?.params.input, [
      { type: "skill", name: "plan" }, { type: "text", text: "Revise it" },
    ]);
    await conn.prompt("Implement it");
    assert.deepEqual(fake.requests.filter(r => r.method === "turn/start").at(-1)?.params.input, [
      { type: "text", text: "Implement it" },
    ]);
    assert.ok(!fake.requests.slice(requests).some(r => r.method === "session/metadata/update"));
  } finally {
    await conn.dispose();
  }
});

test("getWebStatus reads session-scoped Native web status", async () => {
  const { conn, fake } = await bootConnection([
    (method, params, respond) => {
      if (method !== "session/web/status/read") return false;
      assert.deepEqual(params, { sessionId: "sess_test" });
      respond({
        search: { backend: "exa" },
        fetch: { backend: "native", note: "Some pages may be unavailable." },
        searchChoice: { kind: "inherit" },
        searchChoices: [{ label: "Follow defaults", choice: { kind: "inherit" } }],
      });
      return true;
    },
  ]);

  assert.deepEqual(await conn.getWebStatus(), {
    search: { backend: "exa" },
    fetch: { backend: "native", note: "Some pages may be unavailable." },
    searchChoice: { kind: "inherit" },
    searchChoices: [{ label: "Follow defaults", choice: { kind: "inherit" } }],
  });
  assert.equal(fake.requests.filter((request) => request.method === "session/web/status/read").length, 1);
  await conn.dispose();
});

test("setWebSearchChoice writes the choice through session settings with the live version", async () => {
  const { conn, fake } = await bootConnection([
    (method, params, respond) => {
      if (method !== "session/read") return false;
      assert.deepEqual(params, { sessionId: "sess_test" });
      respond({ session: { id: "sess_test", version: 7, settings: {} } });
      return true;
    },
  ]);

  await conn.setWebSearchChoice({ kind: "mcp", serverId: "custom-search", toolName: "search" });
  const update = fake.requests.find((request) => request.method === "session/metadata/update");
  assert.deepEqual(update?.params, {
    sessionId: "sess_test",
    expectedVersion: 7,
    settings: { webSearch: { kind: "mcp", serverId: "custom-search", toolName: "search" } },
  });
  await conn.dispose();
});

test("getModelCatalog marks connected and credentialed providers as configured", async () => {
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method === "provider/list") {
        respond({
          providers: [
            {
              id: "deepseek",
              name: "DeepSeek",
              models: {
                "deepseek-v4-flash": {
                  id: "deepseek-v4-flash",
                  name: "DeepSeek V4 Flash",
                  provider: "deepseek",
                  input: ["text"],
                },
              },
            },
            {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-test": {
                  id: "gpt-test",
                  name: "GPT Test",
                  provider: "openai",
                  input: ["text"],
                },
              },
            },
          ],
          connectedProviderIds: ["deepseek"],
          connectionModels: {
            deepseek: {
              "deepseek-v4-flash": {
                id: "deepseek-v4-flash",
                name: "DeepSeek V4 Flash",
              },
            },
          },
        });
        return true;
      }
      if (method === "credential/list") {
        respond({
          credentials: [
            {
              id: "deepseek_api_key",
              provider: "deepseek",
              masked: "sk-…",
              kind: "api_key",
            },
          ],
        });
        return true;
      }
      return false;
    },
  ]);

  const catalog = await conn.getModelCatalog();
  assert.ok(catalog.configuredProviders.includes("deepseek"));
  assert.equal(catalog.configuredProviders.includes("openai"), false);
  assert.ok(catalog.models.some((model) => model.provider === "deepseek"));

  await conn.dispose();
});

test("nativeImageUserInputs maps ImageContent data to Native data-URI", () => {
  assert.deepEqual(
    nativeImageUserInputs([
      { type: "image", data: "abc123", mimeType: "image/png" },
      { type: "image", uri: "data:image/jpeg;base64,zzz", mimeType: "image/jpeg" },
      { path: "C:\\tmp\\x.png" },
      { type: "image" },
    ]),
    [
      {
        type: "image",
        uri: "data:image/png;base64,abc123",
        mimeType: "image/png",
      },
      {
        type: "image",
        uri: "data:image/jpeg;base64,zzz",
        mimeType: "image/jpeg",
      },
      {
        type: "localImage",
        path: "C:\\tmp\\x.png",
      },
    ],
  );
});

test("prompt with local image path sends Native localImage (no client encode)", async () => {
  const { conn, fake } = await bootConnection();
  await conn.prompt("describe this", {
    images: [{ path: "C:\\Users\\lenovo\\Desktop\\test_image.png" }] as never,
  });
  const start = fake.requests.find((r) => r.method === "turn/start");
  assert.ok(start, "expected turn/start");
  assert.deepEqual(start.params.input, [
    { type: "text", text: "describe this" },
    {
      type: "localImage",
      path: "C:\\Users\\lenovo\\Desktop\\test_image.png",
    },
  ]);
  await conn.dispose();
});

test("prompt with pasted ImageContent sends Native image uri on turn/start", async () => {
  const { conn, fake } = await bootConnection();
  await conn.prompt("describe this", {
    images: [{ type: "image", data: "qqq", mimeType: "image/png" }],
  });
  const start = fake.requests.find((r) => r.method === "turn/start");
  assert.ok(start, "expected turn/start");
  assert.deepEqual(start.params.input, [
    { type: "text", text: "describe this" },
    {
      type: "image",
      uri: "data:image/png;base64,qqq",
      mimeType: "image/png",
    },
  ]);
  await conn.dispose();
});

test("prompt emits InteractiveMode session_events then idle", async () => {
  const { conn, fake } = await bootConnection();

  const events: string[] = [];
  conn.subscribe((ev) => {
    if (ev.type === "session_event") {
      events.push(String((ev.event as { type?: string }).type));
    }
  });

  await conn.prompt("hello");
  await conn.waitForIdle();

  assert.ok(events.includes("agent_start"));
  assert.ok(events.includes("message_start") || events.includes("message_update"));
  assert.ok(events.includes("agent_end"));

  await conn.abort();
  const interrupt = fake.requests.find((r) => r.method === "session/interrupt");
  assert.deepEqual(interrupt?.params, {
    scope: { scope: "session", sessionId: "sess_test" },
  });

  await conn.dispose();
});

test("abort emits agent_end so InteractiveMode clears isStreaming", async () => {
  const { conn, fake } = await bootConnection();
  const events: string[] = [];
  conn.subscribe((ev) => {
    if (ev.type === "session_event") {
      events.push(String((ev.event as { type?: string }).type));
    }
  });

  // A server-started turn can be active without a local prompt.
  conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "active" } } })}\n`);
  events.length = 0;
  await conn.abort();
  const interrupt = fake.requests.find((r) => r.method === "session/interrupt");
  assert.deepEqual(interrupt?.params, {
    scope: { scope: "session", sessionId: "sess_test" },
  });
  assert.ok(events.includes("agent_end"), `events=${events.join(",")}`);
  assert.ok(events.includes("message_end"), `events=${events.join(",")}`);
  assert.equal((await conn.getState()).isStreaming, false);

  await conn.dispose();
});

test("parseGoalSlash covers slash forms", () => {
  assert.deepEqual(parseGoalSlash("/goal"), { kind: "read" });
  assert.deepEqual(parseGoalSlash("/goal pause"), {
    kind: "transition",
    method: "session/goal/pause",
  });
  assert.deepEqual(parseGoalSlash("/goal Ship it"), {
    kind: "set",
    objective: "Ship it",
  });
  assert.equal(parseGoalSlash("not a goal"), null);
});

test("/goal intercept uses session/goal RPCs and emits goal_update", async () => {
  let goalId: string | null = null;
  const { conn, fake } = await bootConnection([
    (method, params, respond) => {
      if (method === "session/goal/read") {
        respond({
          goal: goalId
            ? { id: goalId, objective: "Ship it", status: "active" }
            : null,
        });
        return true;
      }
      if (method === "session/goal/set") {
        goalId = "goal_1";
        respond({
          goal: { id: goalId, objective: params.objective, status: "active" },
        });
        return true;
      }
      if (method === "session/goal/pause") {
        respond({ goal: { id: params.expectedGoalId, status: "paused" } });
        return true;
      }
      return false;
    },
  ]);

  const goals: unknown[] = [];
  conn.subscribe((ev) => {
    if (ev.type === "session_event" && (ev.event as { type?: string }).type === "goal_update") {
      goals.push((ev.event as { goal?: unknown }).goal);
    }
  });

  await conn.prompt("/goal");
  assert.ok(goals.length >= 1);

  await conn.prompt("/goal Ship it");
  assert.ok(
    fake.requests.some(
      (r) => r.method === "session/goal/set" && r.params.objective === "Ship it",
    ),
  );
  assert.equal(
    fake.requests.some((r) => r.method === "turn/start"),
    false,
    "/goal must not call turn/start",
  );

  await conn.prompt("/goal pause");
  assert.ok(
    fake.requests.some(
      (r) =>
        r.method === "session/goal/pause" && r.params.expectedGoalId === "goal_1",
    ),
  );

  await conn.dispose();
});

test("maintenance slash commands use the Native FIFO and keep their submit mode", async () => {
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "turn/start") return false;
    respond({ turn: { id: "active-turn" } });
    return true;
  }]);
  try {
    // A busy or queued session must not receive the immediate maintenance RPCs.
    await conn.prompt("earlier task", { streamingBehavior: "followUp" });
    await conn.prompt("/compact Keep the decisions", { streamingBehavior: "steer", queueIfBusy: true });
    await conn.prompt("/refine --global Keep the conventions", { streamingBehavior: "followUp", queueIfBusy: true });
    await conn.prompt("ordinary follow-up", { streamingBehavior: "followUp" });

    assert.deepEqual(fake.requests.filter(({ method }) => [
      "turn/start", "turn/steer", "session/queue/push", "session/compact/start", "session/refine/run",
    ].includes(method)).map(({ method, params }) => ({
      method, input: params.input, sessionCommand: params.sessionCommand,
    })), [
      { method: "turn/start", input: [{ type: "text", text: "earlier task" }], sessionCommand: undefined },
      { method: "turn/steer", input: [{ type: "text", text: "/compact Keep the decisions" }], sessionCommand: true },
      { method: "session/queue/push", input: [{ type: "text", text: "/refine --global Keep the conventions" }], sessionCommand: true },
      { method: "session/queue/push", input: [{ type: "text", text: "ordinary follow-up" }], sessionCommand: undefined },
    ]);
  } finally {
    await conn.dispose();
  }
});

test("maintenance slash commands use queue admission even when the TUI looks idle", async () => {
  const { conn, fake } = await bootConnection();
  try {
    await conn.prompt(" /COMPACT ", { streamingBehavior: "steer", queueIfBusy: true });
    assert.deepEqual(fake.requests.filter(({ method }) => [
      "turn/start", "turn/steer", "session/queue/push", "session/compact/start",
    ].includes(method)).map(({ method, params }) => [method, params.input, params.sessionCommand]), [
      ["session/queue/push", [{ type: "text", text: "/COMPACT" }], true],
    ]);
  } finally {
    await conn.dispose();
  }
});

test("idle prompt with streamingBehavior steer uses turn/start (resumeIfIdle)", async () => {
  const { conn, fake } = await bootConnection();
  await conn.prompt("hello", { streamingBehavior: "steer" });
  assert.ok(
    fake.requests.some((r) => r.method === "turn/start"),
    "idle steer must turn/start",
  );
  assert.equal(
    fake.requests.some((r) => r.method === "turn/steer"),
    false,
    "idle must not call turn/steer",
  );
  await conn.dispose();
});

test("ordinary sends enqueue rather than recover, even when recovery is discovered during start", async () => {
  const recovery = { turnId: "paused", revision: 3, attempt: 1, reason: "Provider unavailable" };
  const { conn, fake } = await bootConnection([(method, _params, _respond, respondError) => {
    if (method !== "turn/start") return false;
    respondError("previous turn is paused", "TurnRecoveryRequired");
    return true;
  }]);
  try {
    await conn.prompt("Fresh request", { streamingBehavior: "steer" });
    conn.pushChunk(JSON.stringify({
      jsonrpc: "2.0", method: "turn/recoveryUpdated", params: { sessionId: "sess_test", recovery },
    }) + "\n");
    await conn.prompt("Fresh request 2");
    assert.deepEqual(fake.requests.filter(({ method }) =>
      ["turn/start", "turn/resume", "session/recover", "session/queue/push"].includes(method)
    ).map(({ method, params }) => [method, params.input]), [
      ["turn/start", [{ type: "text", text: "Fresh request" }]],
      ["session/queue/push", [{ type: "text", text: "Fresh request" }]],
      ["session/queue/push", [{ type: "text", text: "Fresh request 2" }]],
    ]);
    assert.equal((await conn.getState()).turnRecovery, undefined);
  } finally {
    await conn.dispose();
  }
});

test("/recover rejects a quoted file argument even on text-only models", async () => {
  const { InteractiveMode } = await import("../lib/coding-agent/src/modes/interactive/interactive-mode.js");
  const mode = Object.create(InteractiveMode.prototype) as {
    extractLocalImagePathsFromText(text: string): { text: string };
  };
  const command = `/recover "${path.resolve("example.png")}"`;
  const { text } = mode.extractLocalImagePathsFromText(command);
  const { conn, fake } = await bootConnection();
  try {
    await assert.rejects(conn.prompt(text), /does not accept arguments/);
    assert.equal(fake.requests.some(({ method }) => method === "session/recover"), false);
  } finally {
    await conn.dispose();
  }
});

test("/recover rejects arguments and attachments without submitting or abandoning recovery", async () => {
  const recovery = { turnId: "paused", revision: 3, attempt: 1, reason: "Provider unavailable" };
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "session/recover") return false;
    respond({ disposition: "nothing" });
    return true;
  }]);
  try {
    conn.pushChunk(JSON.stringify({
      jsonrpc: "2.0", method: "turn/recoveryUpdated", params: { sessionId: "sess_test", recovery },
    }) + "\n");
    for (const message of ["/recover inspect", "/RECOVER\n/plan verify"]) {
      await assert.rejects(conn.prompt(message), /does not accept arguments/);
    }
    await assert.rejects(conn.prompt("/recover", {
      images: [{ type: "image", mimeType: "image/png", data: "AA==" }],
    }), /does not accept arguments/);
    assert.deepEqual(fake.requests.filter(({ method }) =>
      ["session/recover", "turn/resume", "turn/start", "turn/steer", "session/queue/push"].includes(method)
    ), []);
    assert.deepEqual((await conn.getState()).turnRecovery, recovery);
  } finally {
    await conn.dispose();
  }
});

test("/recover supports saved turns, queue-only continuation and empty sessions", async () => {
  const recovery = { turnId: "paused", revision: 3, attempt: 1, reason: "Provider unavailable" };
  const outcomes = ["resumed", "queued", "nothing"];
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "session/recover") return false;
    respond({ disposition: outcomes.shift() });
    return true;
  }]);
  try {
    const messages: string[] = [];
    conn.subscribe(event => {
      if (event.type === "extension_ui_request") messages.push(String(event.request.payload.message));
    });
    conn.pushChunk(JSON.stringify({
      jsonrpc: "2.0", method: "turn/recoveryUpdated", params: { sessionId: "sess_test", recovery },
    }) + "\n");
    await conn.prompt("/recover");
    assert.equal((await conn.getState()).turnRecovery, undefined);
    await conn.prompt(" /RECOVER ");
    await conn.prompt("/recover");
    const calls = fake.requests.filter(({ method }) =>
      ["turn/start", "turn/resume", "session/recover", "session/queue/push"].includes(method)
    );
    assert.deepEqual(calls.map(({ method, params }) => [method, params.sessionId, Object.keys(params).sort()]),
      Array(3).fill(["session/recover", "sess_test", ["idempotencyKey", "sessionId"]]));
    assert.equal(new Set(calls.map(({ params }) => params.idempotencyKey)).size, 3);
    assert.deepEqual(messages.filter(m => m.includes("Nothing to recover")), ["Nothing to recover"]);
  } finally {
    await conn.dispose();
  }
});

test("/recover retries a lost response with the same identity and never submits a second prompt", async () => {
  const { conn, fake } = await bootConnection([(method, _params, _respond, respondError) => {
    if (method !== "session/recover") return false;
    respondError("lost response");
    return true;
  }]);
  try {
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(conn.prompt("/recover"), /lost response/);
    const calls = fake.requests.filter(({ method }) => method === "session/recover");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].params, calls[1].params);
    assert.equal(fake.requests.some(({ method }) => method === "session/queue/push"), false);
  } finally {
    await conn.dispose();
  }
});

test("a busy code with queue-only wording still accepts the draft", async () => {
  const { conn, fake } = await bootConnection([(method, _params, _respond, respondError) => {
    if (method !== "turn/start") return false;
    respondError("session already has active or queued input", "TurnAlreadyRunning");
    return true;
  }]);
  try {
    await conn.prompt("queue this text");
    assert.deepEqual(fake.requests.find(({ method }) => method === "session/queue/push")?.params.input,
      [{ type: "text", text: "queue this text" }]);
    assert.equal((await conn.getState()).isStreaming, false);
  } finally {
    await conn.dispose();
  }
});

test("busy steer uses turn/steer with raw input", async () => {
  const { conn, fake } = await bootConnection();
  conn.pushChunk(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { turn: { id: "turn_busy" } },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 10));
  await conn.prompt("nudge", { streamingBehavior: "steer" });
  const methods = fake.requests.map((r) => r.method);
  assert.ok(methods.includes("turn/steer"), "busy steer must call turn/steer");
  assert.equal(
    methods.includes("session/queue/steer"),
    false,
    "session/queue/steer is removed",
  );
  const steer = fake.requests.find((r) => r.method === "turn/steer");
  assert.equal(steer?.params.expectedTurnId, "turn_busy");
  assert.ok(Array.isArray(steer?.params.input));
  const queue = await conn.getQueue();
  assert.deepEqual(queue.steering, []);
  await conn.dispose();
});

test("a lost agent steering reply never resubmits the message as a separate follow-up", async () => {
  const { conn, fake } = await bootConnection([(method, _params, _respond, respondError) => {
    if (method !== "turn/steer") return false;
    respondError("lost response");
    return true;
  }]);
  try {
    conn.pushChunk(JSON.stringify({
      jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn_busy" } },
    }) + "\n");
    await assert.rejects(conn.sendAgentMessage("sess_test", "Inspect"), /lost response/);
    assert.deepEqual(fake.requests.filter(({ method }) =>
      ["turn/steer", "session/queue/push"].includes(method)
    ).map(({ method }) => method), ["turn/steer"]);
  } finally {
    await conn.dispose();
  }
});

test("steer rejected by non-regular turn degrades to follow-up queue", async () => {
  // Manual compaction (and other non-regular turns) reject turn/steer by
  // design; the message must queue as a follow-up instead of erroring out
  // and stranding the draft.
  const notSteerable: RpcHandler = (method, _params, _respond, respondError) => {
    if (method !== "turn/steer") return false;
    respondError("cannot steer a non-regular turn", "ActiveTurnNotSteerable");
    return true;
  };
  const { conn, fake } = await bootConnection([notSteerable]);
  conn.pushChunk(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { turn: { id: "turn_compact" } },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 10));
  await conn.prompt("run after compaction", { streamingBehavior: "steer" });
  const methods = fake.requests.map((r) => r.method);
  assert.ok(methods.includes("turn/steer"), "busy steer attempts turn/steer");
  assert.ok(
    methods.includes("session/queue/push"),
    "ActiveTurnNotSteerable must degrade to session/queue/push",
  );
  const queue = await conn.getQueue();
  assert.deepEqual(queue.steering, []);
  assert.deepEqual(queue.followUp, ["run after compaction"]);
  await conn.dispose();
});

test("followUp rolls back the optimistic queue entry when queue/push fails", async () => {
  // Regression: the queue row was added locally BEFORE the queue/push RPC,
  // so a rejected push left a phantom entry the server never accepted
  // (lingering until the next queue/updated event).
  const queuePushFails: RpcHandler = (method, _params, _respond, respondError) => {
    if (method !== "session/queue/push") return false;
    respondError("queue push rejected", "InternalError");
    return true;
  };
  const { conn } = await bootConnection([queuePushFails]);
  await assert.rejects(() => conn.followUp("phantom queue row"), /queue push rejected/);
  assert.deepEqual(
    (await conn.getQueue()).followUp,
    [],
    "rejected queue/push must not leave a local phantom entry",
  );
  await conn.dispose();
});

test("turn/completed refreshes follow-up queue from session/queue/list", async () => {
  const { conn, fake } = await bootConnection();
  conn.pushChunk(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { turn: { id: "turn_q" } },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 10));
  await conn.followUp("stay queued");
  assert.deepEqual((await conn.getQueue()).followUp, ["stay queued"]);

  // Server queue is empty after drain — turn/completed must clear the banner.
  fake.pendingEntries.length = 0;
  conn.pushChunk(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { id: "turn_q", status: "completed" } },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    fake.requests.some((r) => r.method === "session/queue/list"),
    "must re-list queue after turn/completed",
  );
  assert.deepEqual((await conn.getQueue()).followUp, []);
  await conn.dispose();
});

test("executeBash uses task/start process kind", async () => {
  const { conn, fake } = await bootConnection();
  await conn.executeBash("echo hi");
  const start = fake.requests.find((r) => r.method === "task/start");
  assert.ok(start);
  assert.equal(start!.params.kind, "process");
  assert.equal(start!.params.command, "echo hi");
  assert.equal(start!.params.sessionId, "sess_test");
  await conn.dispose();
});

test("executeBashAndWait reads completed task after bash_end clears active id", async () => {
  const { conn, fake } = await bootConnection();
  const waiting = conn.executeBashAndWait("echo hi");
  await new Promise<void>((resolve) => setImmediate(resolve));
  conn.pushChunk(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "command/exec/exited",
    params: { processId: "bash_1", exitCode: 0 },
  })}\n`);
  const result = await waiting;
  assert.deepEqual(result, {
    output: "ok\n",
    exitCode: 0,
    cancelled: false,
    truncated: false,
  });
  assert.equal(fake.requests.find((r) => r.method === "task/read")?.params.itemId, "bash_1");
  await conn.dispose();
});

test("executeBashAndWait reads a task that exits before task/start resolves", async () => {
  let fastConn: NativeAgentConnection | undefined;
  const { conn, fake } = await bootConnection([
    (method, _params, respond) => {
      if (method !== "task/start") return false;
      respond({ itemId: "bash_1" });
      fastConn?.pushChunk(`${JSON.stringify({
        jsonrpc: "2.0",
        method: "command/exec/exited",
        params: { sessionId: "sess_test", processId: "bash_1", exitCode: 0 },
      })}\n`);
      return true;
    },
  ]);
  fastConn = conn;
  const result = await conn.executeBashAndWait("echo hi");
  assert.equal(result.output, "ok\n");
  assert.equal(result.exitCode, 0);
  assert.equal(fake.requests.find((r) => r.method === "task/read")?.params.itemId, "bash_1");
  await conn.dispose();
});

test("getSessionContext includes current model and effort", async () => {
  const { conn } = await bootConnection();
  const context = await conn.getSessionContext();
  assert.deepEqual(context.model, { provider: "openai", modelId: "gpt-test" });
  assert.equal(context.thinkingLevel, "medium");
  assert.equal(context.serviceTier, "default");
  await conn.dispose();
});

test("getResourceSnapshot maps skill/list + mcp/list", async () => {
  const { conn } = await bootConnection();
  const snap = await conn.getResourceSnapshot();
  assert.equal(snap.skills[0]?.name, "demo");
  assert.equal(snap.extensions[0]?.path, "time");
  assert.ok(snap.contextFiles.some((f) => f.path === "README.md"));
  await conn.dispose();
});

test("clearQueue lists then removes entries", async () => {
  const { conn, fake } = await bootConnection([
    (method, _params, respond) => {
      if (method === "session/queue/list") {
        respond({
          entries: [
            {
              queueItemId: "q1",
              position: 0,
              preview: "one",
              input: [{ type: "text", text: "one" }],
            },
          ],
        });
        return true;
      }
      return false;
    },
  ]);
  await conn.clearQueue();
  assert.ok(fake.requests.some((r) => r.method === "session/queue/list"));
  assert.ok(
    fake.requests.some(
      (r) => r.method === "session/queue/remove" && r.params.queueItemId === "q1",
    ),
  );
  await conn.dispose();
});


test("native autonomous controls use the persistent goal and never submit unsupported commands", async () => {
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "session/goal/read") return false;
    respond({ goal: { id: "active", objective: "Review", status: "active" } });
    return true;
  }]);
  try {
    const commands = await conn.getCommands();
    assert.ok(commands.some(c => c.name === "autonomous" && c.description?.includes("goal")));
    await conn.prompt("/autonomous status");
    await conn.prompt("/autonomous off");
    await conn.prompt("/autonomous on");
    await assert.rejects(conn.prompt("/autonomous on --max-turns 1"), /Usage/);
    await conn.prompt("/rlm-max-depth");
    await conn.prompt("/fast");
    assert.deepEqual(fake.requests.filter(r => ["session/goal/pause", "session/goal/resume"].includes(r.method)),
      ["session/goal/pause", "session/goal/resume"].map(method => ({
        method, params: { sessionId: "sess_test", expectedGoalId: "active" },
      })));
    assert.equal(fake.requests.some(r => r.method === "turn/start"), false);
  } finally {
    await conn.dispose();
  }
});

test("failed effort and rename writes retain the previous state without a false success", async () => {
  const { conn } = await bootConnection([(method, _params, _respond, reject) => {
    if (method !== "session/metadata/update") return false;
    reject("Unable to save metadata");
    return true;
  }]);
  try {
    const { thinkingLevel: previous, sessionName } = await conn.getState();
    const events: string[] = [];
    conn.subscribe(event => {
      if (event.type === "session_event") events.push(event.event.type);
    });
    await assert.rejects(conn.setThinkingLevel(previous === "high" ? "medium" : "high"), /save metadata/);
    await assert.rejects(conn.setSessionName("Unsaved"), /save metadata/);
    assert.equal((await conn.getState()).sessionName, sessionName);
    assert.equal(events.includes("session_info_changed"), false);
    assert.equal((await conn.getState()).thinkingLevel, previous);
    assert.equal(events.includes("thinking_level_changed"), false);
  } finally {
    await conn.dispose();
  }
});

test("tree labels survive refresh without leaking into a new session", async () => {
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method !== "session/tree/read") return false;
    respond({ tree: [{ entry: { id: "root" }, children: [{ entry: { id: "child" }, children: [] }] }] });
    return true;
  }]);
  try {
    await conn.setSessionEntryLabel("child", "Revisit");
    const label = async () => (await conn.getSessionTree()).tree[0]!.children[0]!.label;
    assert.equal(await label(), "Revisit");
    await conn.setSessionEntryLabel("child", undefined);
    assert.equal(await label(), undefined);
    await conn.setSessionEntryLabel("child", "Revisit");
    await conn.switchSession("sess_other");
    assert.equal(await label(), undefined);
  } finally {
    await conn.dispose();
  }
});

test("cycleModel advances through catalog and metadata/update", async () => {
  const { conn, fake } = await bootConnection();
  const result = await conn.cycleModel("forward");
  assert.ok(result?.model);
  const meta = fake.requests.find((r) => r.method === "session/metadata/update");
  assert.ok(meta);
  assert.equal(meta!.params.patch, undefined);
  assert.ok(meta!.params.model);
  await conn.dispose();
});

test("getSessionStats uses context/usage/read", async () => {
  const { conn } = await bootConnection();
  const stats = await conn.getSessionStats();
  assert.equal(stats.sessionId, "sess_test");
  assert.equal(stats.tokens.input, null);
  assert.equal(stats.contextUsage?.tokens, 100);
  assert.ok(stats.contextUsage);
  assert.equal(
    stats.sessionFile,
    path.join(resolveDevoHome(), "sessions", "sess_test.jsonl"),
  );
  assert.equal((await conn.getState()).sessionFile, stats.sessionFile);
  await conn.dispose();
});

test("getContextTree does not invent spend from context occupancy", async () => {
  const { conn } = await bootConnection();
  await conn.getSessionStats(); // warm occupancy → contextUsage
  const tree = await conn.getContextTree();
  assert.equal(tree.id, "root");
  assert.equal(tree.status, "active");
  assert.equal(tree.ownUsage, null);
  assert.equal(tree.totalUsage, null);
  assert.ok(Array.isArray(tree.children));
  assert.equal(tree.cumulativeUsage.tokens.input, null);
  assert.equal(tree.contextUsage?.tokens, 100);
  await conn.dispose();
});

test("exports preserve explicit paths inside a temporary session workspace", async () => {
  const cwd = path.join(os.tmpdir(), "devo-export-workspace");
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "session/new") return false;
    respond({ session: { id: "sess_test", title: "Test", cwd,
      model: { provider: "openai", id: "gpt-test", input: ["text"] }, version: 1 } });
    return true;
  }]);
  try {
    for (const output of ["out.jsonl", path.join(cwd, "nested", "out.jsonl")]) {
      const expected = path.resolve(cwd, output);
      assert.equal(await conn.exportToJsonl(output), expected);
      assert.equal(fake.requests.at(-1)?.params.path, expected);
    }
    const shared = await conn.exportToHtml(path.join(os.tmpdir(), "session.html"));
    assert.equal(shared, "export.html");
    assert.equal(fake.requests.at(-1)?.params.path, undefined);
    const sibling = await conn.exportToHtml(path.join(`${cwd}-other`, "share.html"));
    assert.equal(sibling, "export.html");
    assert.equal(fake.requests.at(-1)?.params.path, undefined);
  } finally {
    await conn.dispose();
  }
});

test("schedule heartbeat and export use Native session/heartbeat/command + session/export", async () => {
  const { conn, fake } = await bootConnection();
  const hb = await conn.setScheduledTask("every 1h", "ping status", "steer");
  assert.equal(hb.id, "job_1");
  assert.ok(
    fake.requests.some(
      (r) =>
        r.method === "session/heartbeat/command" &&
        r.params.sessionId === "sess_test" &&
        String(r.params.args).includes("every 1h") &&
        String(r.params.args).includes("ping status"),
    ),
  );

  const exported = await conn.exportToJsonl("out.jsonl");
  assert.equal(exported, path.resolve("out.jsonl"));
  const exportReq = fake.requests.find((r) => r.method === "session/export");
  assert.ok(exportReq);
  assert.equal(exportReq?.params.format, "jsonl");
  assert.equal(exportReq?.params.sessionId, "sess_test");
  assert.equal(exportReq?.params.path, path.resolve("out.jsonl"));

  const tempHtml = path.join(os.tmpdir(), "session.html");
  const shared = await conn.exportToHtml(tempHtml);
  assert.equal(shared, "export.html");
  const shareReq = fake.requests.filter((r) => r.method === "session/export").at(-1);
  assert.ok(shareReq);
  assert.equal(shareReq?.params.format, "html");
  assert.equal(shareReq?.params.path, undefined);
  await conn.dispose();
});

test("importFromJsonl resolves relative path and switches to imported session", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devo-import-"));
  const relName = "import-fixture.jsonl";
  const absPath = path.join(tmp, relName);
  fs.writeFileSync(absPath, '{"type":"sessionMeta","id":"old"}\n{"type":"userMessage"}\n');
  const prevCwd = process.cwd();
  try {
    process.chdir(tmp);
    const { conn, fake } = await bootConnection();
    const result = await conn.importFromJsonl(relName);
    assert.equal(result.cancelled, false);
    const importReq = fake.requests.find((r) => r.method === "session/import");
    assert.ok(importReq);
    assert.equal(importReq?.params.path, fs.realpathSync(absPath));
    assert.equal(importReq?.params.format, "jsonl");
    assert.equal((await conn.getState()).sessionId, "ses_imported");
    await conn.dispose();
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("importFromJsonl throws SessionImportFileNotFoundError for missing file", async () => {
  const { conn } = await bootConnection();
  await assert.rejects(
    () => conn.importFromJsonl(path.join(os.tmpdir(), "missing-devo-import.jsonl")),
    (error: unknown) => error instanceof SessionImportFileNotFoundError,
  );
  await conn.dispose();
});

test("compact on short session emits warning without calling session/compact/start", async () => {
  const { conn, fake } = await bootConnection();
  const events: Array<Record<string, unknown>> = [];
  conn.subscribe((ev) => {
    if (ev.type === "session_event") {
      events.push(ev.event as Record<string, unknown>);
    }
  });

  await assert.rejects(
    () => conn.compact(),
    /too short to compact/i,
  );

  assert.equal(
    fake.requests.some((r) => r.method === "session/compact/start"),
    false,
  );
  const start = events.find((e) => e.type === "compaction_start");
  const end = events.find((e) => e.type === "compaction_end");
  assert.ok(start);
  assert.equal(start?.reason, "manual");
  assert.equal(end?.errorSeverity, "warning");
  assert.match(String(end?.errorMessage ?? ""), /too short to compact/i);

  await conn.dispose();
});

test("/compact rejected mid-turn paints one error outcome and does not rethrow", async () => {
  // Long enough to clear the too-short preflight; the server rejects because a
  // turn is active. compact() paints compaction_end with the error — the
  // slash dispatcher must swallow the rethrow so the submit path's showError
  // does not render the same message a second time.
  const longHistoryAndBusy: RpcHandler = (method, _params, respond, respondError) => {
    if (method === "session/items/list") {
      respond({
        data: [1, 2, 3, 4].map((i) => ({
          id: `item_${i}`,
          item: {
            type: "userMessage",
            content: [{ type: "text", text: `message ${i}` }],
          },
        })),
        nextCursor: null,
      });
      return true;
    }
    if (method === "session/compact/start") {
      respondError("cannot compact while a turn is active or queued");
      return true;
    }
    return false;
  };
  const { conn, fake } = await bootConnection([longHistoryAndBusy]);
  const events: Array<Record<string, unknown>> = [];
  conn.subscribe((ev) => {
    if (ev.type === "session_event") {
      events.push(ev.event as Record<string, unknown>);
    }
  });

  await conn.prompt("/compact");

  assert.ok(fake.requests.some((r) => r.method === "session/compact/start"));
  const ends = events.filter((e) => e.type === "compaction_end");
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.errorSeverity, "error");
  assert.match(String(ends[0]?.errorMessage ?? ""), /cannot compact while a turn is active/i);

  await conn.dispose();
});

test("fork at tree leaf omits atTurnId (tip fork) and switches session", async () => {
  const { conn, fake } = await bootConnection();
  const result = await conn.fork("item_leaf", { position: "at" });
  assert.equal(result.cancelled, false);
  const forkReq = fake.requests.find((r) => r.method === "session/fork");
  assert.ok(forkReq);
  assert.equal("atTurnId" in forkReq!.params, false);
  assert.equal(forkReq!.params.cut, "through");
  assert.equal((await conn.getState()).sessionId, "sess_forked");
  await conn.dispose();
});

test("fork with turn_ id passes atTurnId through", async () => {
  const { conn, fake } = await bootConnection();
  await conn.fork("turn_abc", { position: "at" });
  const forkReq = fake.requests.find((r) => r.method === "session/fork");
  assert.equal(forkReq?.params.atTurnId, "turn_abc");
  await conn.dispose();
});

/** Captures recorded traffic and serves canned `/traces` state. */
function createCaptureTrafficLog() {
  const records: NativeTrafficRecord[] = [];
  const log: NativeTrafficLog = {
    getState: () => ({ enabled: true, path: "/tmp/traces/protocol-1.ndjsonl" }),
    record: (entry) => {
      records.push(entry);
    },
    enable: () => ({ enabled: true, path: "/tmp/traces/protocol-1.ndjsonl" }),
    disable: () => {},
    list: () => [{ path: "/tmp/traces/protocol-1.ndjsonl", bytes: 128, modifiedAtMs: 1 }],
    preview: () => [
      { direction: "tui-to-server", kind: "request", id: 1, method: "initialize", payload: {} },
    ],
  };
  return { log, records };
}

function collectNotices(conn: NativeAgentConnection): string[] {
  const notices: string[] = [];
  conn.subscribe((ev) => {
    if (ev.type !== "extension_ui_request") return;
    const message = (ev.request as { payload?: { message?: string } }).payload?.message;
    if (message) notices.push(message);
  });
  return notices;
}

test("/traces records protocol traffic and reports status without turn/start", async () => {
  const capture = createCaptureTrafficLog();
  const { conn, fake } = await bootConnection([], capture.log);
  const notices = collectNotices(conn);

  await conn.prompt("/traces status");
  assert.ok(notices.some((message) => message.includes("Traces: on")));
  assert.ok(notices.some((message) => message.includes("Trace files: 1")));
  assert.equal(
    fake.requests.some((request) => request.method === "turn/start"),
    false,
    "/traces must not call turn/start",
  );

  notices.length = 0;
  await conn.prompt("/traces preview 5");
  assert.ok(notices.some((message) => message.includes("Traces preview (1 records)")));

  notices.length = 0;
  await conn.prompt("/traces off");
  assert.ok(notices.some((message) => message.includes("Traces disabled")));

  await assert.rejects(() => conn.prompt("/traces bounce"), /Usage: \/traces/);

  assert.ok(
    capture.records.some((record) => record.direction === "tui-to-server"),
    "outbound frames must be traced",
  );
  assert.ok(
    capture.records.some((record) => record.direction === "server-to-tui"),
    "inbound frames must be traced",
  );

  await conn.dispose();
});

test("/traces reports unavailable when the host attaches no traffic log", async () => {
  const { conn } = await bootConnection();
  await assert.rejects(() => conn.prompt("/traces"), /tracing is unavailable/);
  await conn.dispose();
});

test("subscription replay of turn/started without snapshot activeTurn leaves idle", async () => {
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method !== "subscription/create") return false;
      respond({
        subscriptionId: "sub_orphan",
        cursors: [],
        snapshots: [
          {
            data: {
              session: {
                id: "sess_test",
                title: "Test",
                cwd: process.cwd(),
                status: "idle",
                activeTurnId: null,
                model: { provider: "openai", id: "gpt-test", input: ["text"] },
                version: 1,
              },
              activeTurn: null,
              queue: [],
            },
          },
        ],
        replay: [
          {
            notification: {
              method: "turn/started",
              params: {
                turn: {
                  id: "turn_orphan",
                  sessionId: "sess_test",
                  status: "inProgress",
                },
              },
            },
          },
        ],
      });
      return true;
    },
  ]);

  assert.equal((await conn.getState()).isStreaming, false);
  await conn.dispose();
});

test("switchSession with recovery keeps isStreaming false after subscribe", async () => {
  let resumeCalls = 0;
  const { conn } = await bootConnection([
    (method, params, respond) => {
      if (method === "session/resume") {
        resumeCalls += 1;
        respond({
          session: {
            id: String(params.sessionId ?? "sess_resumed"),
            title: "Resumed",
            cwd: process.cwd(),
            status: "idle",
            activeTurnId: null,
            model: { provider: "openai", id: "gpt-test", input: ["text"] },
            version: 1,
          },
          recovery: {
            turnId: "turn_orphan",
            revision: 1,
            attempt: 0,
            reason: "Execution ended unexpectedly.",
          },
        });
        return true;
      }
      if (method === "subscription/create") {
        const sessionId = String(
          (Array.isArray(params.selectors) &&
            (params.selectors[0] as { sessionId?: string } | undefined)?.sessionId) ||
            "sess_resumed",
        );
        respond({
          subscriptionId: "sub_resume",
          cursors: [],
          snapshots: [
            {
              data: {
                session: {
                  id: sessionId,
                  title: "Resumed",
                  cwd: process.cwd(),
                  status: "idle",
                  activeTurnId: null,
                  model: { provider: "openai", id: "gpt-test", input: ["text"] },
                  version: 1,
                },
                activeTurn: null,
                queue: [],
              },
            },
          ],
          replay: [
            {
              notification: {
                method: "turn/started",
                params: {
                  turn: { id: "turn_orphan", sessionId, status: "inProgress" },
                },
              },
            },
          ],
        });
        return true;
      }
      return false;
    },
  ]);

  const events: Array<Record<string, unknown>> = [];
  conn.subscribe((event) => {
    if (event.type === "session_event") {
      events.push(event.event as Record<string, unknown>);
    }
  });

  const result = await conn.switchSession("sess_resumed");
  assert.equal(result.cancelled, false);
  assert.ok(resumeCalls >= 1);
  assert.equal((await conn.getState()).isStreaming, false);
  assert.ok(
    events.some(
      (event) =>
        event.type === "session_lifecycle" &&
        event.action === "turn_recovery" &&
        (event.recovery as { turnId?: string } | undefined)?.turnId === "turn_orphan",
    ),
    "resume recovery should emit turn_recovery lifecycle",
  );
  await conn.dispose();
});

test("deferred session switch returns before history and shares concurrent initial snapshots", async () => {
  let itemListCalls = 0;
  let finishItems: (() => void) | undefined;
  const { conn, fake } = await bootConnection([
    (method, _params, respond) => {
      if (method !== "session/items/list") return false;
      itemListCalls += 1;
      finishItems = () => respond({ data: [], nextCursor: null });
      return true;
    },
  ]);

  const result = await conn.switchSession("sess_deferred", { historyLoadMode: "deferred" });
  assert.deepEqual(result, { cancelled: false });
  assert.equal(itemListCalls, 1, "deferred history starts after the session attaches");
  assert.ok(finishItems, "the initial history request remains in flight");

  const firstSnapshotPromise = conn.getInitialSnapshot();
  const secondSnapshotPromise = conn.getInitialSnapshot();
  assert.equal(itemListCalls, 1, "concurrent initial snapshots share the pending history request");
  finishItems();
  const [firstSnapshot, secondSnapshot] = await Promise.all([
    firstSnapshotPromise,
    secondSnapshotPromise,
  ]);

  assert.deepEqual(firstSnapshot.messages, []);
  assert.deepEqual(secondSnapshot.messages, []);
  assert.equal(itemListCalls, 1);
  assert.equal(fake.requests.filter((request) => request.method === "session/turns/list").length, 1);
  await conn.dispose();
});

test("newer session switch prevents a late resume response from replacing it", async () => {
  let finishSlowResume: (() => void) | undefined;
  const { conn } = await bootConnection([
    (method, params, respond) => {
      if (method !== "session/resume" || params.sessionId !== "sess_slow") return false;
      finishSlowResume = () => respond({
        session: { id: "sess_slow", title: "Slow session", cwd: "/tmp" },
      });
      return true;
    },
  ]);

  const slowSwitch = conn.switchSession("sess_slow", { historyLoadMode: "deferred" });
  assert.ok(finishSlowResume, "slow resume request is pending");
  assert.deepEqual(await conn.switchSession("sess_fast", { historyLoadMode: "deferred" }), {
    cancelled: false,
  });

  finishSlowResume();
  assert.deepEqual(await slowSwitch, { cancelled: true });
  assert.equal((await conn.getState()).sessionId, "sess_fast");
  await conn.dispose();
});

test("late queue refresh from a prior deferred switch cannot overwrite the active session", async () => {
  let finishSessionA: (() => void) | undefined;
  let finishSessionB: (() => void) | undefined;
  const { conn } = await bootConnection([
    (method, params, respond) => {
      if (method !== "session/queue/list") return false;
      const sessionId = String(params.sessionId ?? "");
      if (sessionId === "sess_queue_a") {
        finishSessionA = () => respond({ entries: [{ queueItemId: "a", preview: "stale session A", position: 0 }] });
        return true;
      }
      if (sessionId === "sess_queue_b") {
        finishSessionB = () => respond({ entries: [{ queueItemId: "b", preview: "current session B", position: 0 }] });
        return true;
      }
      return false;
    },
  ]);

  await conn.switchSession("sess_queue_a", { historyLoadMode: "deferred" });
  assert.ok(finishSessionA, "session A queue refresh is pending");
  await conn.switchSession("sess_queue_b", { historyLoadMode: "deferred" });
  assert.ok(finishSessionB, "session B queue refresh is pending");

  finishSessionB();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(await conn.getQueue(), { steering: [], followUp: ["current session B"], ordered: [{ id: "b", text: "current session B", delivery: "followUp", blocked: false, editable: false }] });

  finishSessionA();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(await conn.getQueue(), { steering: [], followUp: ["current session B"], ordered: [{ id: "b", text: "current session B", delivery: "followUp", blocked: false, editable: false }] });
  await conn.dispose();
});

test("late notifications from a replaced session reach only its explicit watcher", async () => {
  const { conn } = await bootConnection();
  const activeEvents: Array<Record<string, unknown>> = [];
  conn.subscribe((event) => {
    if (event.type === "session_event") activeEvents.push(event.event as Record<string, unknown>);
  });

  await conn.switchSession("sess_old", { historyLoadMode: "deferred" });
  const watched = await conn.watchSession("sess_old");
  assert.ok(watched, "the old session watcher should attach");
  const watchedEvents: Array<Record<string, unknown>> = [];
  watched.subscribe((event) => {
    if (event.type === "session_event") watchedEvents.push(event.event as Record<string, unknown>);
  });
  await conn.switchSession("sess_new", { historyLoadMode: "deferred" });
  activeEvents.length = 0;
  watchedEvents.length = 0;

  conn.pushChunk(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { turn: { id: "late_old_turn", sessionId: "sess_old", status: "inProgress" } },
    })}\n`,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(activeEvents.some((event) => event.type === "agent_start"), false);
  assert.equal(watchedEvents.some((event) => event.type === "agent_start"), true);
  await watched.close();
  await conn.dispose();
});

test("subscription replay batches queue hydration instead of reloading per turn", async () => {
  let subscriptionCreateCalls = 0;
  const { conn, fake } = await bootConnection([
    (method, params, respond) => {
      if (method !== "subscription/create") return false;
      subscriptionCreateCalls += 1;
      if (subscriptionCreateCalls === 1) return false;
      const sessionId = String(
        (Array.isArray(params.selectors) &&
          (params.selectors[0] as { sessionId?: string } | undefined)?.sessionId) ||
          "sess_replay",
      );
      const replay = Array.from({ length: 4 }, (_, index) => [
        {
          notification: {
            method: "turn/started",
            params: { turn: { id: `turn_${index}`, sessionId, status: "inProgress" } },
          },
        },
        {
          notification: {
            method: "turn/completed",
            params: { turn: { id: `turn_${index}`, sessionId, status: "completed" } },
          },
        },
      ]).flat();
      respond({ subscriptionId: "sub_replay", cursors: [], replay });
      return true;
    },
  ]);
  const queueCallsBefore = fake.requests.filter((request) => request.method === "session/queue/list").length;

  await conn.switchSession("sess_replay", { historyLoadMode: "deferred" });

  const queueCallsAfter = fake.requests.filter((request) => request.method === "session/queue/list").length;
  assert.equal(queueCallsAfter - queueCallsBefore, 1);
  await conn.dispose();
});

test("approval reverse-rpc with options renders a scope selector", () => {
  const request = reverseRpcToExtensionUiRequest("r1", "approval/fileChange/request", {
    summary: "Write file C:/Temp/x.txt",
    options: [
      { option_id: "allow_once", name: "Yes, proceed" },
      { option_id: "allow_path_prefix", name: "Yes, and don't ask again for files under `C:/Temp`" },
      { option_id: "reject_once", name: "No, continue without running it" },
    ],
  });
  assert.equal(request.method, "select");
  const payload = request.payload as { title: string; options: string[] };
  assert.match(payload.title, /Approve fileChange/);
  assert.deepEqual(payload.options, [
    "Yes, proceed",
    "Yes, and don't ask again for files under `C:/Temp`",
    "No, continue without running it",
  ]);
});

test("approval reverse-rpc without options falls back to binary confirm", () => {
  const request = reverseRpcToExtensionUiRequest("r2", "approval/command/request", {
    command: "npm install",
  });
  assert.equal(request.method, "confirm");
});

test("native approval item renders its actionSummary in the dialog", () => {
  // Regression: native reverse requests carry the flat Approval item whose
  // summary field is `actionSummary` — the dialog used to show no detail at
  // all, asking the user to approve blind.
  const request = reverseRpcToExtensionUiRequest("r3", "approval/command/request", {
    type: "approval",
    approvalId: "call-1",
    actionSummary: "for i in $(seq 1 45); do echo beat $i …",
    justification: "",
  });
  assert.equal(request.method, "confirm");
  const payload = request.payload as { title: string; message: string };
  assert.match(payload.message, /for i in \$\(seq 1 45\)/);
});

test("approval scope option ids map to native wire scopes", () => {
  assert.equal(approvalScopeForOptionId("allow_once"), "once");
  assert.equal(approvalScopeForOptionId("allow_session"), "session");
  assert.equal(approvalScopeForOptionId("allow_prefix_rule"), "commandPrefixPersist");
  assert.equal(approvalScopeForOptionId("allow_path_prefix"), "pathPrefix");
  assert.equal(approvalScopeForOptionId("allow_host"), "host");
  assert.equal(approvalScopeForOptionId("reject_once"), "once");
  assert.equal(approvalScopeForOptionId("unknown"), "once");
});

test("fork message picker lists only active-path user messages", async () => {
  // After a rewind, items/list is linear and still carries the abandoned
  // branch; the picker must scope to the tree's active root→leaf path so
  // dead-branch turns are never offered (the server rejects such cuts).
  const { conn } = await bootConnection([
    (method, params, respond) => {
      if (method === "session/tree/read") {
        respond({
          tree: [
            {
              entry: { type: "user", id: "item_u1", parentId: null },
              children: [
                {
                  entry: { type: "assistant", id: "item_a1", parentId: "item_u1" },
                  children: [
                    {
                      entry: { type: "user", id: "item_u2_dead", parentId: "item_a1" },
                      children: [],
                    },
                  ],
                },
                {
                  entry: { type: "user", id: "item_u2_live", parentId: "item_u1" },
                  children: [
                    {
                      entry: { type: "assistant", id: "item_a2_live", parentId: "item_u2_live" },
                      children: [],
                    },
                  ],
                },
              ],
            },
          ],
          leafId: "item_a2_live",
        });
        return true;
      }
      if (method === "session/items/list") {
        assert.equal(params.sessionId, "sess_test");
        respond({
          data: [
            {
              id: "item_u1",
              turnId: "turn_1",
              item: {
                type: "userMessage",
                content: [{ type: "text", text: "first branch user" }],
              },
            },
            {
              id: "item_u2_dead",
              turnId: "turn_2",
              item: {
                type: "userMessage",
                content: [{ type: "text", text: "dead branch user" }],
              },
            },
            {
              id: "item_u2_live",
              turnId: "turn_3",
              item: {
                type: "userMessage",
                content: [{ type: "text", text: "live branch user" }],
              },
            },
          ],
          nextCursor: null,
        });
        return true;
      }
      return false;
    },
  ]);
  const messages = await conn.getUserMessagesForForking();
  assert.deepEqual(
    messages.map((m) => [m.entryId, m.text]),
    [
      ["turn_1", "first branch user"],
      ["turn_3", "live branch user"],
    ],
  );
  await conn.dispose();
});

test("listSavedSessions maps native sessions with the merge key and preview", async () => {
  // `id` is the reconcile merge key (`session:<id>` alias); a mapping without
  // it aliased every saved record to "session:undefined" so saved data never
  // enriched its daemon roster twin. Preview must land on firstMessage so
  // inactive sessions stay searchable by their opening message.
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method !== "session/list") return false;
      respond({
        data: [
          {
            id: "sess_test",
            title: "Sleeper spawn",
            preview: "Spawning sleeper subagent",
            cwd: "/tmp/r25",
            createdAt: "2026-09-21T10:00:00Z",
            updatedAt: "2026-09-21T11:00:00Z",
            messageCount: 12,
          },
        ],
        nextCursor: null,
      });
      return true;
    },
  ]);
  const saved = await conn.listSavedSessions();
  assert.equal(saved.length, 1);
  assert.deepEqual(
    { ...saved[0] },
    {
      id: "sess_test",
      path: "sess_test",
      sessionId: "sess_test",
      name: "Sleeper spawn",
      firstMessage: "Spawning sleeper subagent",
      allMessagesText: "Spawning sleeper subagent",
      cwd: "/tmp/r25",
      modified: new Date("2026-09-21T11:00:00Z"),
      created: new Date("2026-09-21T10:00:00Z"),
      messageCount: 12,
      state: { status: "active" },
    },
  );
  const seen: string[] = [];
  await conn.listSavedSessions("current", {
    onSession: (session) => seen.push(session.id),
  });
  assert.deepEqual(seen, ["sess_test"]);
  await conn.dispose();
});

test("session state uses the matching agent nickname, never a child title or role", async () => {
  const { conn, fake } = await bootConnection([
    (method, params, respond) => {
      if (method === "session/resume") {
        const id = params.sessionId;
        respond({ session: {
          id,
          createdAt: "2026-01-01T00:00:00Z",
          ephemeral: false,
          title: "A mutable session title",
          ...(id === "sess_root" ? {} : { parent: { kind: "agent", sessionId: "sess_parent", role: "worker" } }),
        } });
        return true;
      }
      if (method === "agent/list" && params.sessionId === "sess_parent") {
        respond({ agents: [
          { item: { type: "subAgent", agentSessionId: "sess_alice", agentNickname: "Alice" } },
          { item: { type: "subAgent", agentSessionId: "sess_bob", agentNickname: "Bob" } },
        ] });
        return true;
      }
      return false;
    },
  ]);
  const labels = [(await conn.getState()).agentLabel];
  for (const id of ["sess_alice", "sess_bob", "sess_unknown", "sess_root"]) {
    assert.deepEqual(await conn.switchSession(id), { cancelled: false });
    labels.push((await conn.getState()).agentLabel);
  }
  assert.deepEqual(labels, ["main", "Alice", "Bob", undefined, "main"]);
  assert.deepEqual(fake.requests.filter(({ method }) => method === "agent/list"), [
    { method: "agent/list", params: { sessionId: "sess_parent" } },
    { method: "agent/list", params: { sessionId: "sess_parent" } },
  ]);
  await conn.dispose();
});

test("agent/list subAgent state maps terminal statuses, not running", async () => {
  // Native subAgent items carry lifecycle in `state` (the server never sends
  // `status`); a mapping miss used to default terminal agents to "running",
  // leaving the subagents panel counting cancelled children forever.
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method === "agent/list") {
        respond({
          agents: [
            {
              id: "item_done",
              state: "completed",
              item: {
                type: "subAgent",
                agentSessionId: "ses_done",
                parentSessionId: "sess_test",
                task: "finished child",
                state: "completed",
              },
            },
            {
              id: "item_cancelled",
              state: "interrupted",
              item: {
                type: "subAgent",
                agentSessionId: "ses_cancelled",
                parentSessionId: "sess_test",
                task: "cancelled child",
                state: "cancelled",
              },
            },
          ],
        });
        return true;
      }
      return false;
    },
  ]);
  const children = (await conn.getRlmChildSnapshots()) as Array<{
    id: string;
    status: string;
  }>;
  assert.deepEqual(
    children.map((child) => [child.id, child.status]),
    [
      ["item_done", "done"],
      ["item_cancelled", "cancelled"],
    ],
  );
  await conn.dispose();
});

test("reverse approval request arriving before any listener is deferred, not lost", async () => {
  const { conn, fake } = await bootConnection();
  // Boot race: the server reissues a pending approval during
  // switchSession -> createSubscription, before the interactive mode has
  // attached its listener. Emitting immediately would lose the request
  // forever (nothing could ever answer it), so it must be deferred and
  // flushed when the first listener subscribes.
  conn.pushChunk(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 77,
      method: "approval/command/request",
      params: { approvalId: "call_boot_race", actionSummary: "echo hi" },
    }) + "\n",
  );
  await new Promise((resolve) => setImmediate(resolve));

  const seen: Array<{ id?: unknown; method?: unknown }> = [];
  conn.subscribe((ev) => {
    if (ev.type === "extension_ui_request") {
      seen.push(ev.request as { id?: unknown; method?: unknown });
    }
  });

  assert.equal(seen.length, 1, "deferred request must flush on first subscribe");
  assert.equal(String(seen[0]?.id), "77");
  assert.equal(String(seen[0]?.method), "confirm");

  // A second subscriber must not re-trigger the deferred emit.
  conn.subscribe(() => {});
  assert.equal(seen.length, 1);

  // The stored reverse request still routes the response on the wire.
  await conn.respondToExtensionUiRequest("77", { confirmed: true });
  // The decision rides in a JSON-RPC response frame's result.
  const respondedLine = fake.lines.find((line) => line.includes("call_boot_race"));
  assert.ok(respondedLine, "approval decision must be sent with the wire requestId");
  assert.match(String(respondedLine), /"decision":"approved"/);
  await conn.dispose();
});

test("decided approval item emits approval_resolved and request carries approvalId", async () => {
  const { conn } = await bootConnection();
  const events: Array<{ type?: string; approvalId?: string; request?: { approvalId?: string } }> = [];
  conn.subscribe((ev) => {
    if (ev.type === "extension_ui_request" || ev.type === "approval_resolved") {
      events.push(ev as { type?: string; approvalId?: string; request?: { approvalId?: string } });
    }
  });
  conn.pushChunk(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 88,
      method: "approval/command/request",
      params: { approvalId: "call_zombie", actionSummary: "rm -rf /tmp/x" },
    }) + "\n",
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 1, "approval request must surface as a UI request");
  assert.equal(events[0]?.request?.approvalId, "call_zombie");

  // Another client answers the same approval: the server broadcasts the
  // decided Approval item; this client must learn the request is moot.
  // Wire shape: { item: ItemEnvelope { id, item: Item } }.
  conn.pushChunk(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          id: "item_approval",
          item: {
            type: "approval",
            approvalId: "call_zombie",
            decision: { decision: "approved", decisionSource: "user" },
          },
        },
      },
    }) + "\n",
  );
  await new Promise((resolve) => setImmediate(resolve));
  const resolved = events.filter((ev) => ev.type === "approval_resolved");
  assert.equal(resolved.length, 1, "decided approval item must emit approval_resolved");
  assert.equal(resolved[0]?.approvalId, "call_zombie");
  await conn.dispose();
});

test("interrupted controls dismiss dialogs and can no longer answer on their original RPC", async () => {
  const { conn, fake } = await bootConnection();
  const closed: string[] = [];
  conn.subscribe(event => {
    if (event.type === "approval_resolved") closed.push(event.approvalId);
    if (event.type === "server_request_resolved") closed.push(event.requestId);
  });
  try {
    for (const [id, method, item] of [
      [77, "approval/command/request", { type: "approval", approvalId: "permission" }],
      [78, "userInput/request", { type: "userInputRequest", requestId: "question", questions: [] }],
    ] as const) {
      conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id, method, params: item }) + "\n");
      conn.pushChunk(JSON.stringify({
        jsonrpc: "2.0", method: "item/completed", params: { item: { id: "item_" + id, state: "interrupted", item } },
      }) + "\n");
      const sent = fake.lines.length;
      await conn.respondToExtensionUiRequest(String(id), { confirmed: true });
      assert.equal(fake.lines.length, sent);
    }
    assert.deepEqual(closed, ["permission", "question"]);
  } finally {
    await conn.dispose();
  }
});

test("session switches detach dialogs without cancelling their live server execution", async () => {
  const { conn, fake } = await bootConnection();
  const wireResponses = () => fake.lines.map(line => JSON.parse(line)).filter(frame => frame.method == null);
  const seen: string[] = [];
  conn.subscribe(event => {
    if (event.type === "extension_ui_request") seen.push(event.request.id);
  });
  conn.onBeforeSessionInvalidate(() => {
    for (const id of seen) void conn.respondToExtensionUiRequest(id, { cancelled: true });
  });
  const approval = (id: number) => conn.pushChunk(JSON.stringify({
    jsonrpc: "2.0", id, method: "approval/command/request", params: { approvalId: "live-approval" },
  }) + "\n");
  try {
    approval(71);
    await conn.switchSession("other");
    await conn.respondToExtensionUiRequest("71", { confirmed: true });
    assert.deepEqual(wireResponses(), []);
    await conn.switchSession("sess_test");
    approval(72);
    assert.deepEqual(seen, ["71", "72"]);
    await conn.respondToExtensionUiRequest("72", { confirmed: true });
    assert.deepEqual(wireResponses().map(frame => [frame.id, frame.result.requestId]), [[72, "live-approval"]]);
  } finally {
    await conn.dispose();
  }
});

test("a generic resolution also closes the matching live approval", async () => {
  const { conn, fake } = await bootConnection();
  const closed: string[] = [];
  conn.subscribe(event => {
    if (event.type === "approval_resolved") closed.push(event.approvalId);
  });
  try {
    conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id: 73, method: "approval/command/request", params: { approvalId: "approval" } }) + "\n");
    conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", method: "serverRequest/resolved", params: { requestId: "approval" } }) + "\n");
    const sent = fake.lines.length;
    await conn.respondToExtensionUiRequest("73", { confirmed: true });
    assert.deepEqual([closed, fake.lines.length], [["approval"], sent]);
  } finally {
    await conn.dispose();
  }
});

test("approval item without decision does not emit approval_resolved", async () => {
  const { conn } = await bootConnection();
  const events: string[] = [];
  conn.subscribe((ev) => {
    if (ev.type === "approval_resolved") events.push(ev.approvalId);
  });
  // The waiting-state approval item (no decision yet) is not a resolution.
  conn.pushChunk(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: {
          id: "item_approval",
          item: { type: "approval", approvalId: "call_waiting" },
        },
      },
    }) + "\n",
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 0);
  await conn.dispose();
});

test("userInput request carries requestId and serverRequest/resolved emits event", async () => {
  const { conn } = await bootConnection();
  const events: Array<
    { type?: string; requestId?: string; request?: { userInputRequestId?: string } }
  > = [];
  conn.subscribe((ev) => {
    if (
      ev.type === "extension_ui_request" ||
      ev.type === "server_request_resolved" ||
      ev.type === "approval_resolved"
    ) {
      events.push(ev as { type?: string; requestId?: string; request?: { userInputRequestId?: string } });
    }
  });
  conn.pushChunk(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 91,
      method: "userInput/request",
      params: {
        requestId: "q_ask_flavor",
        questions: [{ question: "What flavor?", options: [{ label: "vanilla", description: "Classic" }, { label: "chocolate", description: "Rich" }] }],
      },
    }) + "\n",
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 1, "userInput request must surface as a UI request");
  assert.equal(events[0]?.request?.userInputRequestId, "q_ask_flavor");

  // Another client answers the question; the server broadcasts the
  // resolution — this client's dialog must be dismissible, not zombie.
  conn.pushChunk(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "serverRequest/resolved",
      params: { requestId: "q_ask_flavor" },
    }) + "\n",
  );
  await new Promise((resolve) => setImmediate(resolve));
  const resolved = events.filter((ev) => ev.type === "server_request_resolved");
  assert.equal(resolved.length, 1, "serverRequest/resolved must emit the event");
  assert.equal(resolved[0]?.requestId, "q_ask_flavor");
  await conn.dispose();
});

test("applyAutoRefineDefaults seeds unset session fields via settings patch", async () => {
  const { conn, fake } = await bootConnection([
    (method, _params, respond) => {
      if (method === "session/read") {
        respond({ session: { id: "sess_test", version: 3, settings: {} } });
        return true;
      }
      return false;
    },
  ]);
  await conn.applyAutoRefineDefaults({ enabled: true, turnInterval: 2 });
  const update = fake.requests.find((r) => r.method === "session/metadata/update");
  assert.ok(update, "expected a metadata update request");
  assert.deepEqual((update!.params as Record<string, unknown>).settings, {
    autoRefineEnabled: true,
    autoRefineTurnInterval: 2,
  });
  await conn.dispose();
});

test("applyAutoRefineDefaults leaves explicit session values alone", async () => {
  const { conn, fake } = await bootConnection([
    (method, _params, respond) => {
      if (method === "session/read") {
        respond({
          session: {
            id: "sess_test",
            version: 3,
            settings: { autoRefineEnabled: false, autoRefineTurnInterval: 7 },
          },
        });
        return true;
      }
      return false;
    },
  ]);
  await conn.applyAutoRefineDefaults({ enabled: true, turnInterval: 2 });
  assert.equal(
    fake.requests.some((r) => r.method === "session/metadata/update"),
    false,
    "explicit session-level auto-refine values must not be overwritten",
  );
  await conn.dispose();
});


test("server context window survives catalog enrichment and stats refresh", async () => {
  const { conn } = await bootConnection();
  const expected = { tokens: 100, contextWindow: 1000, percent: 10 };
  assert.deepEqual((await conn.getState()).contextUsage, expected);
  assert.deepEqual((await conn.getSessionStats()).contextUsage, expected);
  assert.deepEqual((await conn.getState()).contextUsage, expected);
  await conn.dispose();
});

test("model switch window stays provisional until fresh native occupancy", async () => {
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method !== "model/list") return false;
      respond({ models: [
        { provider: "openai", id: "gpt-test", contextWindow: 1000 },
        { provider: "openai", id: "gpt-other", contextWindow: 2000 },
      ] });
      return true;
    },
  ]);
  await conn.setModel("openai", "gpt-other");
  assert.deepEqual((await conn.getSessionStats()).contextUsage, {
    tokens: 100, contextWindow: 2000, percent: 5,
  });
  conn.pushChunk(`${JSON.stringify({
    jsonrpc: "2.0", method: "context/usageUpdated",
    params: { sessionId: "sess_test", occupancy: { totalTokens: 180, contextWindowTokens: 1900 } },
  })}\n`);
  assert.deepEqual((await conn.getState()).contextUsage, {
    tokens: 180, contextWindow: 1900, percent: 9.5,
  });
  await conn.dispose();
});

test("token-only usage events retain the known server window", async () => {
  const { conn } = await bootConnection();
  const updates: unknown[] = [];
  conn.subscribe((event) => {
    if (event.type === "session_event") {
      const update = event.event as { type?: string; contextUsage?: unknown };
      if (update.type === "context_usage_update") updates.push(update.contextUsage);
    }
  });
  conn.pushChunk(`${JSON.stringify({
    jsonrpc: "2.0", method: "context/usageUpdated",
    params: { sessionId: "sess_test", occupancy: { totalTokens: 200 } },
  })}\n`);
  assert.deepEqual((await conn.getState()).contextUsage, {
    tokens: 200, contextWindow: 1000, percent: 20,
  });
  assert.deepEqual(updates.at(-1), { tokens: 200, contextWindow: 1000, percent: 20 });
  await conn.dispose();
});

test("OAuth startup and token sync never configure connections or discover models", async () => {
  const { conn, fake } = await bootConnection();
  const credential = { type: "oauth" as const, access: "test-access", refresh: "test-refresh", expires: 123 };
  fake.requests.length = 0;
  await conn.syncAuthStorage({ list: () => ["openai-codex"], get: () => credential });
  await conn.setCredentialFromAuth("openai-codex", credential);
  await conn.getModelCatalog();
  assert.deepEqual(fake.requests.filter(({ method }) => method === "credential/set"), [
    { method: "credential/set", params: { provider: "openai-codex", kind: "oauth", access: "test-access", refresh: "test-refresh", expiresAt: 123 } },
    { method: "credential/set", params: { provider: "openai-codex", kind: "oauth", access: "test-access", refresh: "test-refresh", expiresAt: 123 } },
  ]);
  assert.deepEqual(fake.requests.filter(({ method }) => method === "provider/discover" || method === "provider/upsert"), []);
  await conn.dispose();
});

test("the picker waits for Native Codex account results and keeps other OAuth discovery", async () => {
  let published = false;
  let publish!: () => void;
  const provider = { id: "openai-codex", credential: "subscription", baseUrl: "https://pinned.example" };
  const { conn, fake } = await bootConnection([(method, params, respond) => {
    if (method === "model/catalog/refresh") {
      publish = () => {
        published = true;
        respond({ status: "failed", message: "Public catalog unavailable" });
      };
    } else if (method === "credential/list") {
      respond({ credentials: [
        { id: "subscription", kind: "oauth" }, { id: "other", kind: "oauth" },
      ] });
    } else if (method === "provider/list") {
      respond({ providers: [
        { ...provider, models: published ? {
          current: { origin: "remote" }, hidden: { origin: "remote", enabled: false },
        } : {} },
        { id: "other", baseUrl: "https://other.example" },
      ], connectedProviderIds: [provider.id, "other"], connectionModels: { [provider.id]: {
        saved: { origin: "remote", requestModel: "saved" }, retired: { origin: "remote" }, disabled: { enabled: false },
      } } });
    } else if (method === "model/list") {
      respond({ models: published ? [
        { id: "current", provider: provider.id }, { id: "hidden", provider: provider.id },
        { id: "disabled-directory", provider: provider.id, enabled: false },
      ] : [] });
    } else if (method === "provider/discover") {
      respond({ models: params.providerId === provider.id ? { obsolete: {} } : { another: {} } });
    } else return false;
    return true;
  }]);
  await conn.completeExplicitOAuthLogin(provider.id, { type: "oauth", access: "test-access" });
  fake.requests.length = 0;
  const refreshing = conn.refreshModelCatalog();
  await new Promise(resolve => setImmediate(resolve));
  publish();
  const catalog = await refreshing;
  assert.deepEqual(fake.requests.filter(({ method }) => ["model/catalog/refresh", "provider/discover", "provider/upsert"].includes(method)), [
    { method: "model/catalog/refresh", params: { policy: "ifStale" } },
    { method: "provider/discover", params: { providerId: "other", forceRefresh: true } },
  ]);
  assert.deepEqual(catalog.models.map(m => m.provider + "/" + m.id).sort(), [
    "openai-codex/current", "openai-codex/saved", "other/another",
  ]);
  conn.providerLogoutStarted(provider.id);
  const after = await conn.getModelCatalog();
  assert.deepEqual(after.models.filter(m => m.provider === provider.id).map(m => m.id), ["saved"]);
  assert.ok(!after.configuredProviders.includes(provider.id));
  await conn.dispose();
});

test("a fresh TUI uses Native account models and saves only selected effort metadata on the trusted route", async () => {
  const provider = { id: "openai-codex", name: "Codex", baseUrl: "https://pinned.example", wireApis: ["openai_responses"], enabled: true };
  const levels = ["low", "high", "xhigh"];
  const effort = { reasoningCapability: { levels }, defaultReasoningEffort: "high" };
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method === "credential/list") {
      respond({ credentials: [{ id: provider.id, kind: "oauth" }] });
    } else if (method === "provider/list") {
      respond({ providers: [{ ...provider, models: {
        chosen: { origin: "remote", name: "Live", ...effort, baseUrl: "https://untrusted.example", wireApi: "other", requestModel: "wrong" },
      } }], connectedProviderIds: [provider.id] });
    } else return false;
    return true;
  }]);
  fake.requests.length = 0;
  await conn.refreshModelCatalog();
  await conn.setModel(provider.id, "chosen");
  assert.deepEqual(fake.requests.filter(({ method }) => ["provider/discover", "provider/upsert"].includes(method)), [{
    method: "provider/upsert", params: { defaultModel: "openai-codex/chosen", provider: {
      ...provider,
      models: { chosen: { origin: "user", baseUrl: provider.baseUrl, wireApi: provider.wireApis[0], requestModel: "chosen", ...effort } },
      modelOverrides: {},
    } },
  }]);
  assert.deepEqual((await conn.getState()).availableThinkingLevels, levels);
  await conn.dispose();
});

test("picker rediscovers saved OAuth models on a fresh connection without another login", async () => {
  let finishDiscovery!: () => void;
  let discoveryStarted!: () => void;
  const started = new Promise<void>((resolve) => { discoveryStarted = resolve; });
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method === "credential/list") {
      respond({ credentials: [
        { id: "subscription", provider: "subscription", kind: "oauth" },
        { id: "openai", provider: "openai", kind: "api_key" },
        { id: "unconnected", provider: "unconnected", kind: "oauth" },
      ] });
    } else if (method === "provider/list") {
      respond({ providers: [
        { id: "openai-codex", credential: "subscription", baseUrl: "https://codex.example" },
        { id: "openai", baseUrl: "https://api.example", models: { "api-model": {} } },
        { id: "unconnected", baseUrl: "https://unconnected.example" },
      ], connectedProviderIds: ["openai-codex", "openai"] });
    } else if (method === "provider/discover") {
      finishDiscovery = () => respond({ models: { "account-only": {}, hidden: { enabled: false } } });
      discoveryStarted();
    } else return false;
    return true;
  }]);
  fake.requests.length = 0;
  assert.deepEqual((await conn.getModelCatalog()).models.filter(m => m.provider === "openai-codex"), []);

  const first = conn.refreshModelCatalog();
  const second = conn.refreshModelCatalog();
  await started;
  finishDiscovery();
  for (const { models, configuredProviders } of await Promise.all([first, second])) {
    assert.deepEqual(models.filter(m => m.provider === "openai-codex").map(m => m.id), ["account-only"]);
    assert.ok(models.some(m => m.provider === "openai" && m.id === "api-model"));
    assert.ok(configuredProviders.includes("openai-codex"));
  }
  await conn.refreshModelCatalog();
  assert.deepEqual(fake.requests.filter(({ method }) => ["credential/set", "provider/discover", "provider/upsert"].includes(method)), [
    { method: "provider/discover", params: { providerId: "openai-codex", forceRefresh: true } },
  ]);
  await conn.dispose();
});

test("a picker response in flight at logout cannot restore an account model", async () => {
  let finishDiscovery!: () => void;
  let discoveryStarted!: () => void;
  const started = new Promise<void>((resolve) => { discoveryStarted = resolve; });
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method === "credential/list") {
      respond({ credentials: [{ id: "openai-codex", provider: "openai-codex", kind: "oauth" }] });
    } else if (method === "provider/list") {
      respond({ providers: [{ id: "openai-codex", baseUrl: "https://codex.example" }], connectedProviderIds: ["openai-codex"] });
    } else if (method === "provider/discover") {
      finishDiscovery = () => respond({ models: { "account-only": {} } });
      discoveryStarted();
    } else return false;
    return true;
  }]);
  const refreshing = conn.refreshModelCatalog();
  await started;
  conn.providerLogoutStarted("openai-codex");
  finishDiscovery();
  for (const catalog of [await refreshing, await conn.refreshModelCatalog()]) {
    assert.deepEqual(catalog.models.filter(m => m.provider === "openai-codex"), []);
    assert.ok(!catalog.configuredProviders.includes("openai-codex"));
  }
  assert.equal(fake.requests.filter(({ method }) => method === "provider/discover").length, 1);
  await conn.dispose();
});

test("explicit OAuth pins the selected route and effort levels before changing the session", async () => {
  const provider = { id: "openai-codex", name: "Codex", baseUrl: "https://pinned.example", wireApis: ["openai_responses"], enabled: true };
  const levels = ["low", "medium", "high", "xhigh", "max"];
  const effort = { reasoningCapability: { levels }, defaultReasoningEffort: "medium" };
  let savedModels: Record<string, unknown> = {};
  const { conn, fake } = await bootConnection([
    (method, params, respond) => {
      if (method === "provider/list") {
        respond({ providers: [provider], connectionModels: { "openai-codex": savedModels } });
      } else if (method === "provider/discover") {
        respond({ providerId: "openai-codex", models: {
          "chosen": { name: "Live chosen", contextWindow: 123456, cost: { input: 2 }, capabilities: { tools: true }, ...effort },
          "other": { name: "Do not persist", cost: { input: 3 } },
        } });
      } else if (method === "provider/upsert") {
        savedModels = (params.provider as { models: Record<string, unknown> }).models;
        respond({});
      } else return false;
      return true;
    },
  ]);
  fake.requests.length = 0;
  await conn.completeExplicitOAuthLogin("openai-codex", { type: "oauth", access: "test-access" });
  assert.deepEqual(fake.requests.filter(({ method }) => method === "credential/set" || method === "provider/discover"), [
    { method: "credential/set", params: { provider: "openai-codex", kind: "oauth", access: "test-access", configureConnection: true } },
    { method: "provider/discover", params: { providerId: "openai-codex", forceRefresh: true } },
  ]);
  assert.deepEqual(fake.requests.filter(({ method }) => method === "provider/upsert"), []);
  assert.deepEqual((await conn.getAvailableModels()).filter(m => m.provider === "openai-codex").map(m => m.id).sort(), ["chosen", "other"]);
  fake.requests.length = 0;
  await conn.setModel("openai-codex", "chosen");
  assert.deepEqual(fake.requests.filter(({ method }) => method === "provider/upsert"), [{
    method: "provider/upsert", params: { defaultModel: "openai-codex/chosen", provider: {
      ...provider,
      models: { chosen: { origin: "user", baseUrl: "https://pinned.example", wireApi: "openai_responses", requestModel: "chosen", ...effort } },
      modelOverrides: {},
    } },
  }]);
  assert.ok(fake.requests.findIndex(r => r.method === "provider/upsert") < fake.requests.findIndex(r => r.method === "session/metadata/update"));
  assert.deepEqual(fake.requests.filter(({ method }) => method === "provider/discover"), []);
  assert.deepEqual((await conn.getState()).availableThinkingLevels, levels);
  await conn.setThinkingLevel("max");
  assert.deepEqual(fake.requests.filter(r => r.method === "session/metadata/update").at(-1)?.params?.settings, { reasoningEffort: "max" });
  await conn.dispose();
});

test("model picker merges a catalog API-key provider, rediscovered Codex models, and a custom route", async () => {
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method === "provider/list") {
      respond({ providers: [
        { id: "deepseek", baseUrl: "https://api.deepseek.com", wireApis: ["openai_chat_completions"], models: { "deepseek-flash": {} } },
        { id: "openai-codex", baseUrl: "https://chatgpt.com/backend-api/codex", wireApis: ["openai_responses"] },
        { id: "local", baseUrl: "http://127.0.0.1:8000", wireApis: ["openai_chat_completions"] },
      ], connectedProviderIds: ["deepseek", "openai-codex", "local"], connectionModels: {
        "openai-codex": { saved: {} }, local: { "local-model": {} },
      } });
    } else if (method === "provider/discover") {
      respond({ models: { saved: {}, "account-model": {}, hidden: { enabled: false } } });
    } else if (method === "provider/upsert") {
      respond({});
    } else return false;
    return true;
  }]);
  fake.requests.length = 0;
  await conn.completeExplicitStoredLogin("deepseek", { type: "api_key", key: "test-key" });
  await conn.completeExplicitOAuthLogin("openai-codex", { type: "oauth", access: "test-access" });
  const models = await conn.getAvailableModels();
  assert.deepEqual(models.filter(({ provider }) => ["deepseek", "openai-codex", "local"].includes(provider))
    .map(({ provider, id }) => `${provider}/${id}`).sort(), [
    "deepseek/deepseek-flash", "local/local-model", "openai-codex/account-model", "openai-codex/saved",
  ]);
  assert.deepEqual(fake.requests.filter(({ method }) => ["credential/set", "provider/discover"].includes(method)), [
    { method: "credential/set", params: { provider: "deepseek", kind: "api_key", secret: "test-key", configureConnection: true } },
    { method: "credential/set", params: { provider: "openai-codex", kind: "oauth", access: "test-access", configureConnection: true } },
    { method: "provider/discover", params: { providerId: "openai-codex", forceRefresh: true } },
  ]);
  await conn.setModel("deepseek", "deepseek-flash");
  assert.ok(fake.requests.findIndex(r => r.method === "provider/upsert") < fake.requests.findIndex(r => r.method === "session/metadata/update"));
  await conn.dispose();
});

test("a saved API-key route does not hide catalog effort metadata", async () => {
  const levels = ["low", "medium", "high", "xhigh", "max"];
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method !== "provider/list") return false;
    respond({
      providers: [{ id: "openai", models: { "gpt-6.2-sol": { reasoningCapability: { levels } } } }],
      connectionModels: { openai: { "gpt-6.2-sol": { baseUrl: "https://pinned.example" } } },
    });
    return true;
  }]);
  await conn.setModel("openai", "gpt-6.2-sol");
  assert.deepEqual((await conn.getState()).availableThinkingLevels, levels);
  await conn.dispose();
});

test("catalog keeps slash-containing model IDs distinct and selects the full ID", async () => {
  const ids = ["publisher-a/shared-name", "publisher-b/shared-name"];
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method === "model/list") {
      respond({ models: ids.map((modelId) => ({
        provider: "openai_chat_completions", providerId: "openrouter", modelId, slug: `openrouter/${modelId}`,
      })) });
    } else if (method === "provider/list") {
      respond({ providers: [{
        id: "openrouter", baseUrl: "https://provider.example", wireApis: ["openai_chat_completions"],
        models: Object.fromEntries(ids.map((id) => [id, {}])),
      }], connectedProviderIds: ["openrouter"] });
    } else return false;
    return true;
  }]);
  assert.deepEqual((await conn.getAvailableModels()).filter(({ provider }) => provider === "openrouter").map(({ id }) => id), ids);
  const chosen = ids[1];
  await conn.setModel("openrouter", chosen);
  assert.equal(fake.requests.find(({ method }) => method === "provider/upsert")?.params.defaultModel, `openrouter/${chosen}`);
  const update = fake.requests.find(({ method }) => method === "session/metadata/update");
  assert.deepEqual(update?.params.model, { provider: "openrouter", model: chosen });
  await conn.dispose();
});

test("explicit OAuth setup ignores API keys and MCP OAuth", async () => {
  const { conn, fake } = await bootConnection();
  fake.requests.length = 0;
  await conn.completeExplicitOAuthLogin("openai", { type: "api_key", key: "test-key" });
  await conn.completeExplicitOAuthLogin("mcp:test", { type: "oauth", access: "test-access" });
  assert.deepEqual(fake.requests, []);
  await conn.dispose();
});

function meteredTotals(input: number, output: number, calls: number) {
  return { inputTokens: input, outputTokens: output, totalTokens: input + output,
    cacheReadInputTokens: 70, cacheCreationInputTokens: 10,
    callCount: calls, meteredCallCount: calls };
}

function pushUsage(conn: NativeAgentConnection, params: Record<string, unknown>, method = "turn/usage/updated") {
  conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

test("two requests in one turn update actual cumulative stats immediately without waiting for turn completion", async () => {
  let occupancy = 0;
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method !== "context/usage/read") return false;
    respond({ occupancy: { totalTokens: occupancy, contextWindowTokens: 1000 } });
    return true;
  }]);
  const events: unknown[] = [];
  conn.subscribe((event) => {
    if (event.type === "session_event" && event.event.type === "session_usage_update") events.push(event.event);
  });
  occupancy = 120;
  pushUsage(conn, { sessionId: "sess_test", turnId: "t1", contextWindow: 1000,
    usage: { query: meteredTotals(100, 20, 1) }, sessionTotals: meteredTotals(100, 20, 1) });
  assert.deepEqual((await conn.getSessionStats()).tokens, { input: 100, output: 20, cacheRead: 70, cacheWrite: 10, total: 120 });
  occupancy = 230;
  pushUsage(conn, { sessionId: "sess_test", turnId: "t1", contextWindow: 1000,
    usage: { query: meteredTotals(200, 30, 1) }, sessionTotals: meteredTotals(300, 50, 2) });
  const stats = await conn.getSessionStats();
  assert.deepEqual({ tokens: stats.tokens, context: stats.contextUsage, cost: stats.cost }, {
    tokens: { input: 300, output: 50, cacheRead: 70, cacheWrite: 10, total: 350 },
    context: { tokens: 230, contextWindow: 1000, percent: 23 }, cost: null,
  });
  assert.equal(events.length, 2);
  const tree = await conn.getContextTree();
  assert.deepEqual(tree.cumulativeUsage, stats.cumulativeUsage);
  assert.equal(tree.ownUsage, null, "descendant-inclusive spend is not own usage");
  await conn.dispose();
});

test("session total events, zero placeholders, delayed totals and child notifications preserve parent context", async () => {
  const { conn } = await bootConnection();
  pushUsage(conn, { sessionId: "sess_test", contextWindow: 1000,
    usage: { query: meteredTotals(200, 30, 1) }, sessionTotals: meteredTotals(300, 50, 2) });
  pushUsage(conn, { sessionId: "sess_test", contextWindow: 1000, usage: { query: { totalTokens: 0 } } });
  pushUsage(conn, { sessionId: "sess_test", usage: { total: meteredTotals(330, 60, 3), byPurpose: [] } }, "session/usage/updated");
  pushUsage(conn, { sessionId: "child_1", contextWindow: 5000,
    usage: { query: meteredTotals(900, 100, 1) }, sessionTotals: meteredTotals(900, 100, 1) });
  pushUsage(conn, { sessionId: "sess_test", usage: { total: meteredTotals(100, 20, 1) } }, "session/usage/updated");
  pushUsage(conn, { sessionId: "sess_test", contextWindow: 1000,
    usage: { query: meteredTotals(100, 20, 1) }, sessionTotals: meteredTotals(100, 20, 1) });
  const state = await conn.getState();
  assert.deepEqual({ context: state.contextUsage, tokens: state.cumulativeUsage?.tokens }, {
    context: { tokens: 230, contextWindow: 1000, percent: 23 },
    tokens: { input: 330, output: 60, cacheRead: 70, cacheWrite: 10, total: 390 },
  });
  await conn.dispose();
});

test("initial, resumed and reconnected snapshots restore cumulative totals without deriving them from context", async () => {
  let restored = false;
  const totals = meteredTotals(300, 50, 2);
  const { conn } = await bootConnection([(method, params, respond) => {
    if (method === "session/new") {
      respond({ session: { id: "sess_test", usage: { total: totals } } });
      return true;
    }
    if (method === "session/resume") {
      restored = true;
      respond({ session: { id: params.sessionId, usage: { total: meteredTotals(400, 60, 3) } },
        lastContextOccupancy: { totalTokens: 230, contextWindowTokens: 1000 } });
      return true;
    }
    if (method === "subscription/create" && restored) {
      respond({ subscriptionId: "sub-restored", snapshots: [{ data: {
        session: { id: "restored", usage: { total: meteredTotals(500, 70, 4), byPurpose: [] } },
      } }] });
      return true;
    }
    if (method === "context/usage/read") {
      respond({ occupancy: { totalTokens: restored ? 230 : 120, contextWindowTokens: 1000 } });
      return true;
    }
    return false;
  }]);
  assert.deepEqual((await conn.getSessionStats()).tokens, { input: 300, output: 50, cacheRead: 70, cacheWrite: 10, total: 350 });
  await conn.switchSession("restored");
  const stats = await conn.getSessionStats();
  assert.deepEqual({ tokens: stats.tokens, context: stats.contextUsage }, {
    tokens: { input: 500, output: 70, cacheRead: 70, cacheWrite: 10, total: 570 },
    context: { tokens: 230, contextWindow: 1000, percent: 23 },
  });
  await conn.dispose();
});

test("a late context read cannot overwrite a newer live model request", async () => {
  let pending: ((value: unknown) => void) | undefined;
  let delay = false;
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method !== "context/usage/read" || !delay) return false;
    pending = respond;
    return true;
  }]);
  delay = true;
  const reading = conn.getSessionStats();
  assert.ok(pending);
  pushUsage(conn, { sessionId: "sess_test", contextWindow: 1000,
    usage: { query: meteredTotals(200, 30, 1) }, sessionTotals: meteredTotals(300, 50, 2) });
  pending({ occupancy: { totalTokens: 100, contextWindowTokens: 1000 } });
  const stats = await reading;
  assert.deepEqual(stats.contextUsage, { tokens: 230, contextWindow: 1000, percent: 23 });
  await conn.dispose();
});

test("reload refreshes canonical session totals and a new session does not inherit spend", async () => {
  let totals = meteredTotals(100, 20, 1);
  let created = 0;
  const { conn } = await bootConnection([(method, params, respond) => {
    if (method === "session/new" && ++created > 1) {
      respond({ session: { id: "sess_empty", cwd: process.cwd() } });
      return true;
    }
    if (method !== "session/read") return false;
    respond({ session: { id: params.sessionId, ...(params.sessionId === "sess_test" ? { usage: { total: totals } } : {}) } });
    return true;
  }]);
  assert.equal((await conn.getSessionStats()).tokens.total, 120);
  totals = meteredTotals(300, 50, 2);
  await conn.reload();
  assert.equal((await conn.getState()).cumulativeUsage?.tokens.total, 350);
  await conn.newSession();
  assert.equal((await conn.getState()).cumulativeUsage, undefined);
  await conn.dispose();
});
for (const [source, label] of Object.entries({ agent: "Agent message", backgroundTask: "Background notification", schedule: "Scheduled notification" })) {
  test(`fork picker labels ${source} and retains context-only fork identity`, async () => {
    const origin = { source, sender: "worker-1", eventId: "event-1", delivery: "followUp" };
    const { conn, fake } = await bootConnection([
      (method, _params, respond) => {
        if (method === "session/items/list") {
          respond({ data: [
            { id: "human-1", turnId: "turn_human", item: { type: "userMessage", content: [{ type: "text", text: "Human request" }] } },
            { id: "host-1", turnId: "turn_host", item: { type: "userMessage", content: [{ type: "text", text: "Host result ready" }], origin } },
          ], nextCursor: null });
          return true;
        }
        if (method === "session/tree/read") {
          respond({ tree: [{ entry: { id: "human-1", parentId: null }, children: [
            { entry: { id: "host-1", parentId: "human-1", type: "custom_message", details: { origin } }, children: [] },
          ] }], leafId: "host-1" });
          return true;
        }
        return false;
      },
    ]);
    try {
      const messages = await conn.getUserMessagesForForking();
      assert.deepEqual(messages, [
        { entryId: "turn_human", text: "Human request" },
        { entryId: "turn_host", text: `[${label}${source === "agent" ? " · worker-1" : ""}] Host result ready` },
      ]);
      const { UserMessageSelectorComponent } = await import("../lib/coding-agent/src/modes/interactive/components/user-message-selector.js");
      const { initTheme } = await import("../lib/coding-agent/src/modes/interactive/theme/theme.js");
      initTheme("dark", false);
      const selector = new UserMessageSelectorComponent(messages.map(message => ({ id: message.entryId, text: message.text })), () => {}, () => {}, "turn_host");
      const rendered = selector.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
      assert.ok(rendered.includes(label));
      assert.equal(rendered.includes("worker-1"), source === "agent");
      assert.ok(rendered.includes("Host result ready"));
      assert.ok(rendered.includes("Select a message"));
      const result = await conn.fork(messages[1].entryId);
      assert.equal(result.cancelled, false);
      assert.equal("selectedText" in result, false);
      assert.equal(fake.requests.find(request => request.method === "session/fork")?.params.atTurnId, "turn_host");
    } finally {
      await conn.dispose();
    }
  });
}


test("authoritative zero context clears positive occupancy while placeholders do not", async () => {
  const { conn } = await bootConnection();
  pushUsage(conn, { sessionId: "sess_test", occupancy: { totalTokens: 180, contextWindowTokens: 1000 } }, "context/usageUpdated");
  assert.equal((await conn.getState()).contextUsage?.tokens, 180);
  pushUsage(conn, { sessionId: "sess_test", contextWindow: 1000, usage: { query: { totalTokens: 0 } } });
  assert.equal((await conn.getState()).contextUsage?.tokens, 180);
  pushUsage(conn, { sessionId: "sess_test", occupancy: { totalTokens: 0, contextWindowTokens: 1000 } }, "context/usageUpdated");
  assert.deepEqual((await conn.getState()).contextUsage, { tokens: 0, contextWindow: 1000, percent: 0 });
  await conn.dispose();
});

test("tree navigation discards the resolved initial transcript cache and reloads the selected path", async () => {
  let navigated = false;
  const { conn, fake } = await bootConnection([
    (method, _params, respond) => {
      if (method === "session/items/list") {
        respond({ data: navigated ? [] : [{ id: "first", item: { type: "userMessage", content: [{ type: "text", text: "介绍一下这个项目" }] } }], nextCursor: null });
        return true;
      }
      if (method === "session/tree/navigate") {
        navigated = true;
        respond({ cancelled: false, leafId: null, editorText: "介绍一下这个项目" });
        return true;
      }
      return false;
    },
  ]);
  await conn.switchSession("sess_resumed", { historyLoadMode: "deferred" });
  assert.equal((await conn.getInitialSnapshot()).messages.length, 1);
  const readsBeforeNavigation = fake.requests.filter((request) => request.method === "session/items/list").length;
  assert.deepEqual(await conn.navigateTree("first"), { cancelled: false, editorText: "介绍一下这个项目" });
  assert.deepEqual((await conn.getInitialSnapshot()).messages, []);
  assert.equal(fake.requests.filter((request) => request.method === "session/items/list").length, readsBeforeNavigation + 1);
  await conn.dispose();
});

test("an initial snapshot completing after tree navigation cannot restore the abandoned path", async () => {
  let finishInitial: (() => void) | undefined;
  let navigated = false;
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method === "session/items/list") {
        if (!navigated) finishInitial = () => respond({ data: [{ id: "old", item: { type: "userMessage", content: [{ type: "text", text: "abandoned" }] } }], nextCursor: null });
        else respond({ data: [], nextCursor: null });
        return true;
      }
      if (method === "session/tree/navigate") {
        navigated = true;
        respond({ cancelled: false, leafId: null });
        return true;
      }
      return false;
    },
  ]);
  await conn.switchSession("sess_resumed", { historyLoadMode: "deferred" });
  const initial = conn.getInitialSnapshot();
  assert.ok(finishInitial);
  await conn.navigateTree("old");
  finishInitial();
  assert.deepEqual((await initial).messages, []);
  assert.deepEqual((await conn.getInitialSnapshot()).messages, []);
  await conn.dispose();
});

test("a cancelled navigation preserves the current transcript", async () => {
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method === "session/items/list") {
        respond({ data: [{ id: "kept", item: { type: "userMessage", content: [{ type: "text", text: "keep this" }] } }], nextCursor: null });
        return true;
      }
      if (method === "session/tree/navigate") {
        respond({ cancelled: true });
        return true;
      }
      return false;
    },
  ]);
  await conn.switchSession("sess_resumed", { historyLoadMode: "deferred" });
  const before = (await conn.getInitialSnapshot()).messages;
  assert.equal(before.length, 1);
  assert.deepEqual(await conn.navigateTree("kept"), { cancelled: true, aborted: undefined });
  assert.deepEqual((await conn.getInitialSnapshot()).messages, before);
  await conn.dispose();
});

test("navigation from a previous session cannot invalidate the newly selected session", async () => {
  let finishNavigation: (() => void) | undefined;
  const { conn } = await bootConnection([
    (method, params, respond) => {
      if (method === "session/items/list") {
        respond({ data: [{ id: String(params.sessionId), item: { type: "userMessage", content: [{ type: "text", text: String(params.sessionId) }] } }], nextCursor: null });
        return true;
      }
      if (method === "session/tree/navigate") {
        finishNavigation = () => respond({ cancelled: false, editorText: "old session draft" });
        return true;
      }
      return false;
    },
  ]);
  await conn.switchSession("sess_old", { historyLoadMode: "deferred" });
  await conn.getInitialSnapshot();
  const navigation = conn.navigateTree("old");
  while (!finishNavigation) await new Promise((resolve) => setImmediate(resolve));
  await conn.switchSession("sess_new", { historyLoadMode: "deferred" });
  const current = (await conn.getInitialSnapshot()).messages;
  finishNavigation();
  assert.deepEqual(await navigation, { cancelled: true });
  assert.deepEqual((await conn.getInitialSnapshot()).messages, current);
  assert.ok(JSON.stringify(current).includes("sess_new"));
  await conn.dispose();
});

test("overlapping same-session navigation snapshots converge on the latest path", async () => {
  let path = "initial";
  let finishA: (() => void) | undefined;
  const { conn } = await bootConnection([
    (method, params, respond) => {
      if (method === "session/tree/navigate") {
        path = String(params.entryId);
        respond({ cancelled: false });
        return true;
      }
      if (method === "session/items/list") {
        const reply = { data: [{ createdAt: 1234, item: { type: "userMessage", content: [{ type: "text", text: path }] } }], nextCursor: null };
        if (path === "A") finishA = () => respond(reply);
        else respond(reply);
        return true;
      }
      return false;
    },
  ]);
  await conn.navigateTree("A");
  const snapshotA = conn.getInitialSnapshot();
  while (!finishA) await new Promise((resolve) => setImmediate(resolve));
  await conn.navigateTree("B");
  const snapshotB = await conn.getInitialSnapshot();
  finishA();
  assert.deepEqual((await snapshotA).messages, snapshotB.messages);
  assert.ok(JSON.stringify(snapshotB.messages).includes('"B"'));
  await conn.dispose();
});

test("live assistant deltas do not starve an initial snapshot", async () => {
  let reads = 0;
  let active: NativeAgentConnection | undefined;
  const { conn } = await bootConnection([
    (method, _params, respond) => {
      if (method !== "session/items/list") return false;
      reads++;
      // Bound injection so a regression fails rather than hanging the suite.
      if (reads <= 3 && active) pushUsage(active, { sessionId: "sess_test", itemId: "stream", delta: "live" }, "item/assistantMessage/delta");
      respond({ data: [], nextCursor: null });
      return true;
    },
  ]);
  active = conn;
  reads = 0;
  await conn.getInitialSnapshot();
  assert.equal(reads, 1);
  await conn.dispose();
});

test("live goal notifications preserve details and update subscribers immediately", async () => {
  const { conn } = await bootConnection();
  const sessionId = (await conn.getState()).sessionId;
  const observed: unknown[] = [];
  const states: Promise<unknown>[] = [];
  conn.subscribe((event) => {
    if (event.type === "session_event" && event.event.type === "goal_update") {
      observed.push(event.event.goal);
      states.push(conn.getState().then((state) => state.goal));
    }
  });
  const notify = async (method: string, params: unknown) => {
    conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await notify("session/goal/created", { goal: {
    sessionId, id: "g-live", status: "active", objective: "Ship the release",
    tokensUsed: 42, timeUsedSeconds: 65,
  } });
  const initial = (await conn.getState()).goal;
  assert.equal(initial.objective, "Ship the release");
  for (const [wire, status, active] of [["paused", "paused", false], ["active", "active", true], ["canceled", "idle", false]] as const) {
    await notify("session/goal/statusChanged", { sessionId, goalId: "g-live", status: wire });
    assert.deepEqual((await conn.getState()).goal, { ...initial, status, active });
  }
  assert.deepEqual(await Promise.all(states), observed);
  await notify("session/goal/created", { goal: { sessionId, id: "g-new", status: "active", objective: "New objective" } });
  await notify("session/goal/cleared", { sessionId, goalId: "g-live" });
  assert.equal((await conn.getState()).goal.goalId, "g-new");
  await notify("session/goal/cleared", { sessionId, goalId: "g-new" });
  await notify("session/goal/updated", { goal: { sessionId, id: "g-new", status: "paused", objective: "Stale" } });
  assert.equal((await conn.getState()).goal.status, "idle");
  await conn.dispose();
});

test("session switches restore only the owning goal and fence stale goal reads", async () => {
  let hold: ((result: unknown) => void) | undefined;
  const { conn } = await bootConnection([(method, params, respond) => {
    if (method === "session/resume") {
      respond({ session: { id: params.sessionId, cwd: "/tmp", title: "Goal session" } });
      return true;
    }
    if (method === "session/goal/read") {
      if (params.sessionId === "delayed") hold = respond;
      else respond({ goal: params.sessionId === "saved" ? {
        id: "saved-goal", status: "paused", objective: "Saved objective",
      } : null });
      return true;
    }
    return false;
  }]);
  await conn.switchSession("saved");
  assert.equal((await conn.getState()).goal.objective, "Saved objective");
  await conn.switchSession("empty");
  assert.equal((await conn.getState()).goal.status, "idle");
  await conn.switchSession("delayed", { historyLoadMode: "deferred" });
  assert.ok(hold);
  conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method: "session/goal/created", params: {
    goal: { sessionId: "delayed", id: "live-goal", status: "active", objective: "Live objective" },
  } })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  hold!({ goal: { id: "obsolete-goal", status: "paused", objective: "Obsolete" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await conn.getState()).goal.objective, "Live objective");
  await conn.switchSession("saved");
  assert.equal((await conn.getState()).goal.objective, "Saved objective");
  await conn.dispose();
});


test("older context read cannot overwrite a newer read with zero", async () => {
  let hold = false;
  const responses: Array<(value: unknown) => void> = [];
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method !== "context/usage/read" || !hold) return false;
    responses.push(respond);
    return true;
  }]);
  hold = true;
  const older = conn.getSessionStats();
  const newer = conn.getSessionStats();
  assert.equal(responses.length, 2);
  responses[1]({ occupancy: { totalTokens: 230, contextWindowTokens: 1000 } });
  await newer;
  responses[0]({ occupancy: { totalTokens: 0, contextWindowTokens: 1000 } });
  await older;
  assert.deepEqual((await conn.getState()).contextUsage, { tokens: 230, contextWindow: 1000, percent: 23 });
  await conn.dispose();
});


test("context reads accept newer zero and preserve a successful older read when newer fails", async () => {
  let hold = false;
  const responses: Array<{ ok: (value: unknown) => void; fail: (message: string) => void }> = [];
  const { conn } = await bootConnection([(method, _params, respond, reject) => {
    if (method !== "context/usage/read" || !hold) return false;
    responses.push({ ok: respond, fail: reject });
    return true;
  }]);
  hold = true;
  const first = conn.getSessionStats();
  const second = conn.getSessionStats();
  responses[0].ok({ occupancy: { totalTokens: 250, contextWindowTokens: 1000 } });
  await first;
  responses[1].ok({ occupancy: { totalTokens: 0, contextWindowTokens: 1000 } });
  await second;
  assert.deepEqual((await conn.getState()).contextUsage, { tokens: 0, contextWindow: 1000, percent: 0 });
  const third = conn.getSessionStats();
  const fourth = conn.getSessionStats();
  responses[3].fail("temporarily unavailable");
  await fourth;
  responses[2].ok({ occupancy: { totalTokens: 80, contextWindowTokens: 1000 } });
  await third;
  assert.deepEqual((await conn.getState()).contextUsage, { tokens: 80, contextWindow: 1000, percent: 8 });
  await conn.dispose();
});


test("disposed connection neither publishes pending context reads nor starts new ones", async () => {
  let hold = false;
  let usageResponse: ((value: unknown) => void) | undefined;
  let unsubscribeResponse: ((value: unknown) => void) | undefined;
  let usageReads = 0;
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method === "context/usage/read" && hold) {
      usageReads += 1;
      usageResponse = respond;
      return true;
    }
    if (method === "subscription/unsubscribe" && hold) {
      unsubscribeResponse = respond;
      return true;
    }
    return false;
  }]);
  const observed: unknown[] = [];
  conn.subscribe(event => {
    if (event.type === "session_event" && event.event.type === "context_usage_update") observed.push(event);
  });
  hold = true;
  const read = conn.getSessionStats();
  const disposal = conn.dispose();
  assert.ok(usageResponse);
  usageResponse({ occupancy: { totalTokens: 0, contextWindowTokens: 1000 } });
  await read;
  // The connection remains alive only to finish unsubscribe, not to refresh UI.
  await conn.getSessionStats();
  assert.equal(usageReads, 1);
  assert.deepEqual(observed, []);
  assert.ok(unsubscribeResponse);
  unsubscribeResponse({});
  await disposal;
});

test("Native userInput/request round-trips the complete answer map", async () => {
  const { conn, fake } = await bootConnection();
  let request: any;
  conn.subscribe((event) => { if (event.type === "extension_ui_request") request = event.request; });
  const questions = [{ id: "flavor", question: "Flavor?", options: [{ label: "A", description: "first" }, { label: "B", description: "second" }] }, { id: "note", question: "Note?" }];
  conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", id: 912, method: "userInput/request", params: { requestId: "question_912", questions } }) + "\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(request.method, "user_input");
  assert.deepEqual(request.payload, { questions });
  const { resolveUserInputQuestions } = await import("../lib/coding-agent/src/modes/interactive/user-input-questions.js");
  const response = await resolveUserInputQuestions(request.payload.questions, {
    async select(_, options) { return options[1]; }, async input() { return "hello"; },
  });
  await conn.respondToExtensionUiRequest(request.id, response);
  const reply = fake.lines.map((line) => JSON.parse(line)).find((line) => line.id === 912);
  assert.deepEqual(reply, { jsonrpc: "2.0", id: 912, result: { requestId: "question_912", answers: { flavor: { answers: ["B"] }, note: { answers: ["hello"] } } } });
  await conn.dispose();
});

for (const reverse of [false, true]) {
  test(`completed turns refresh settled goal usage with ${reverse ? "reversed" : "ordered"} responses`, async () => {
    let hold = false;
    const reads: Array<(result: unknown) => void> = [];
    const { conn } = await bootConnection([(method, _params, respond) => {
      if (method !== "session/goal/read" || !hold) return false;
      reads.push(respond);
      return true;
    }]);
    hold = true;
    for (const id of ["one", "two"]) {
      conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: {
        turn: { id, sessionId: "sess_test", status: "completed" },
      } })}\n`);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads.length, 2);
    for (const index of reverse ? [1, 0] : [0, 1]) {
      reads[index]({ goal: { id: "goal", status: "active", timeUsedSeconds: (index + 1) * 10 } });
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal((await conn.getState()).goal.timeUsedSeconds, 20);
    await conn.dispose();
  });
}

test("idle abort probes server without fabricating an aborted assistant message", async () => {
  const { conn, fake } = await bootConnection();
  const events: unknown[] = [];
  conn.subscribe((ev) => { if (ev.type === "session_event") events.push(ev.event); });
  await conn.abort();
  await conn.abort();
  assert.deepEqual(events, []);
  assert.equal(fake.requests.filter((r) => r.method === "session/interrupt").length, 2);
  await conn.dispose();
});

test("repeated abort paints one cancellation and suppresses delayed terminal duplicates", async () => {
  const { conn } = await bootConnection();
  const events: Record<string, unknown>[] = [];
  conn.subscribe((ev) => { if (ev.type === "session_event") events.push(ev.event as Record<string, unknown>); });
  const notify = (method: string, params: unknown) => conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  notify("turn/started", { turn: { id: "active" } });
  events.length = 0;
  await conn.abort();
  await conn.abort();
  notify("turn/statusChanged", { turnId: "active", status: "interrupted" });
  notify("turn/completed", { turn: { id: "active", status: "interrupted" } });
  assert.deepEqual(events.filter((ev) => ev.type === "message_end").map((ev) => (ev.message as {stopReason: string}).stopReason), ["aborted"]);
  assert.equal(events.filter((ev) => ev.type === "agent_end").length, 1);
  await conn.dispose();
});


test("switching sessions retires abort suppression for observed and unseen target turns", async () => {
  for (const snapshotHasActiveTurn of [false, true]) {
    const { conn, fake } = await bootConnection([(method, params, respond) => {
      const selectors = params.selectors as Array<{ sessionId?: string }> | undefined;
      if (method !== "subscription/create" || selectors?.[0]?.sessionId !== "sess_target") return false;
      respond({
        subscriptionId: "sub_target",
        cursors: [],
        snapshots: [{
          data: {
            session: { id: "sess_target" },
            activeTurn: snapshotHasActiveTurn ? { id: "target_turn" } : null,
          },
        }],
      });
      return true;
    }]);
    const notify = (method: string, params: unknown) => conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    notify("turn/started", { turn: { id: "source_turn", sessionId: "sess_test" } });
    await conn.abort();
    // Switch before the source turn acknowledges the interrupt. A target's
    // live turn may be known only to the server when the snapshot is stale.
    await conn.switchSession("sess_target");
    assert.equal((await conn.getState()).isStreaming, snapshotHasActiveTurn);
    const events: Record<string, unknown>[] = [];
    conn.subscribe((ev) => { if (ev.type === "session_event") events.push(ev.event as Record<string, unknown>); });
    await conn.abort();
    if (!snapshotHasActiveTurn) assert.deepEqual(events, []);
    notify("turn/completed", { turn: { id: "target_turn", sessionId: "sess_target", status: "interrupted" } });
    assert.deepEqual(
      events.filter((ev) => ev.type === "message_end" || ev.type === "agent_end").map((ev) => ({
        type: ev.type,
        stopReason: (ev.message as { stopReason?: string } | undefined)?.stopReason,
      })),
      [{ type: "message_end", stopReason: "aborted" }, { type: "agent_end", stopReason: undefined }],
      `snapshotHasActiveTurn=${snapshotHasActiveTurn}`,
    );
    assert.deepEqual(fake.requests.filter((r) => r.method === "session/interrupt").map((r) => r.params), [
      { scope: { scope: "session", sessionId: "sess_test" } },
      { scope: { scope: "session", sessionId: "sess_target" } },
    ]);
    await conn.dispose();
  }
});

test("a successful completion racing abort cannot suppress a later server-only cancellation", async () => {
  const { conn, fake } = await bootConnection();
  const notify = (method: string, params: unknown) => conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  notify("turn/started", { turn: { id: "finished_turn" } });
  await conn.abort();
  // The server completed before processing the interrupt, so it acknowledges
  // a normal completion instead of an interrupted one.
  notify("turn/completed", { turn: { id: "finished_turn", status: "completed" } });
  const events: Record<string, unknown>[] = [];
  conn.subscribe((ev) => { if (ev.type === "session_event") events.push(ev.event as Record<string, unknown>); });
  // No local turn/start arrived for this server-initiated turn. The idle probe
  // still sends the interrupt, and only the server terminal event paints it.
  await conn.abort();
  assert.deepEqual(events.filter((ev) => ev.type === "message_end" || ev.type === "agent_end"), []);
  notify("turn/completed", { turn: { id: "server_only_turn", status: "interrupted" } });
  assert.deepEqual(
    events.filter((ev) => ev.type === "message_end" || ev.type === "agent_end").map((ev) => ({
      type: ev.type,
      stopReason: (ev.message as { stopReason?: string } | undefined)?.stopReason,
    })),
    [{ type: "message_end", stopReason: "aborted" }, { type: "agent_end", stopReason: undefined }],
  );
  assert.equal(fake.requests.filter((r) => r.method === "session/interrupt").length, 2);
  await conn.dispose();
});

test("resumed context survives prompt admission until a new authoritative usage arrives", async () => {
  const { conn } = await bootConnection([(method, params, respond) => {
    if (method === "session/resume") {
      respond({ session: { id: params.sessionId, model: { provider: "openai", id: "gpt-test" } },
        lastContextOccupancy: { totalTokens: 120, contextWindowTokens: 1000 } });
      return true;
    }
    if (method === "context/usage/read") {
      respond({ occupancy: { totalTokens: 120, contextWindowTokens: 1000 } });
      return true;
    }
    if (method === "turn/start") {
      respond({ turn: { id: "resumed-turn" } });
      return true;
    }
    return false;
  }]);
  await conn.switchSession("history-session");
  const expected = { tokens: 120, contextWindow: 1000, percent: 12 };
  assert.deepEqual((await conn.getInitialSnapshot()).state.contextUsage, expected);
  await conn.prompt("Continue", { streamingBehavior: "steer" });
  conn.pushChunk(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: {
    sessionId: "history-session", turn: { id: "resumed-turn" },
  } }) + "\n");
  assert.deepEqual((await conn.getState()).contextUsage, expected);
  pushUsage(conn, { sessionId: "history-session", occupancy: { totalTokens: 0, contextWindowTokens: 1000 } }, "context/usageUpdated");
  assert.deepEqual((await conn.getState()).contextUsage, { tokens: 0, contextWindow: 1000, percent: 0 });
  await conn.dispose();
});

test("resume restores durable interruption between its own reply and the next turn", async () => {
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method === "session/items/list") {
      respond({ data: [
        { id: "user1", turnId: "t1", seq: 1, item: { type: "userMessage", content: [{ type: "text", text: "first" }] } },
        { id: "partial", turnId: "t1", seq: 2, item: { type: "assistantMessage", text: "partial" } },
        { id: "user2", turnId: "t2", seq: 3, item: { type: "userMessage", content: [{ type: "text", text: "next" }] } },
      ], nextCursor: null });
      return true;
    }
    if (method === "session/turns/list") {
      respond({ data: [{ id: "t1", sequence: 1, status: "interrupted", completedAt: "2026-01-01T00:00:01Z" }, { id: "t2", sequence: 2, status: "completed" }], nextCursor: null });
      return true;
    }
    return false;
  }]);
  try {
    await conn.switchSession("sess_resumed");
    for (let i = 0; i < 2; i++) {
      const messages = await conn.getMessages() as Record<string, unknown>[];
      assert.deepEqual(messages.map(message => message.stopReason === "aborted" ? "ABORT" : (message.content as { text: string }[])[0]?.text), ["first", "partial", "ABORT", "next"]);
      assert.equal(messages[1].stopReason, null);
    }
  } finally {
    await conn.dispose();
  }
});

test("logout hides selected model and rejects stale snapshots until explicit login", async () => {
  let deleted = false;
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method === "credential/list") { respond({ credentials: deleted ? [] : [{ id: "openai-key", provider: "openai" }] }); return true; }
    if (method === "credential/delete") { deleted = true; respond({}); return true; }
    if (method === "provider/list") { respond({ providers: [{ id: "openai", credential: "openai-key" }], connectedProviderIds: ["openai"], connectionModels: { openai: { "gpt-test": {} } } }); return true; }
    return false;
  }]);
  await conn.logoutProvider("openai");
  assert.equal(deleted, true);
  assert.equal((await conn.getState()).model, undefined);
  assert.deepEqual((await conn.getModelCatalog()).configuredProviders, []);
  await assert.rejects(conn.setModel("openai", "gpt-test"), /Sign in/);
  await assert.rejects(conn.prompt("should not send"), /No model selected/);
  await assert.rejects(conn.followUp("should not queue"), /No model selected/);
  assert.equal(fake.requests.some(({ method }) => method === "turn/start"), false);
  conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method: "session/metadataUpdated", params: { session: { id: "sess_test", model: { provider: "openai", model: "gpt-test" } } } })}\n`);
  assert.equal((await conn.getState()).model, undefined);
  conn.providerLoginCompleted("openai");
  deleted = false;
  await conn.setModel("openai", "gpt-test");
  assert.equal((await conn.getState()).model?.provider, "openai");
  await conn.dispose();
});

test("failed logout stays fail closed without blocking unrelated providers", async () => {
  const { conn } = await bootConnection([(method, _params, respond, error) => {
    if (method === "credential/list") { respond({ credentials: [{ id: "openai-key", provider: "openai" }] }); return true; }
    if (method === "credential/delete") { error("disk failed"); return true; }
    return false;
  }]);
  await assert.rejects(conn.logoutProvider("openai"), /disk failed/);
  assert.equal((await conn.getState()).model, undefined);
  await assert.rejects(conn.prompt("not authorized"), /No model selected/);
  await conn.setModel("other", "other-model");
  assert.equal((await conn.getState()).model?.provider, "other");
  await conn.dispose();
});

test("local logout persistence failure blocks actual flow dispatch", async () => {
  const { ProviderAuthFlows } = await import("../lib/coding-agent/src/modes/interactive/auth-flows.js");
  const { AuthStorage } = await import("../lib/coding-agent/src/core/auth-storage.js");
  const { initTheme } = await import("../lib/coding-agent/src/modes/interactive/theme/theme.js");
  initTheme("dark");
  const { conn, fake } = await bootConnection();
  const auth = AuthStorage.inMemory();
  auth.set("openai", { type: "api_key", key: "fixture" });
  auth.removeVerified = () => { throw new Error("simulated EACCES"); };
  let overlay: { handleInput(data: string): void } | undefined;
  const flows = new ProviderAuthFlows({
    ui: { terminal: { rows: 30 }, requestRender() {}, showOverlay(component: never) { overlay = component; return { hide() {} }; } } as never,
    modelRegistry: { authStorage: auth, refresh() {}, getProviderDisplayName(id: string) { return id; } } as never,
    getAvailableModels: async () => [],
    onProviderLogoutStarted: provider => conn.providerLogoutStarted(provider),
    onProviderLoggedOut: provider => conn.logoutProvider(provider),
    onAuthChanged: async () => {}, showStatus() {}, showError() {},
  });
  try {
    const logout = flows.runLogout(); await Promise.resolve(); overlay!.handleInput("\r");
    assert.equal(await logout, null);
    assert.equal((await conn.getState()).model, undefined);
    await assert.rejects(conn.prompt("blocked"), /No model selected/);
    assert.equal(fake.requests.some(request => request.method === "turn/start"), false);
  } finally { await conn.dispose(); }
});

test("late selection cannot revive a cleared different session", async () => {
  const { conn, fake } = await bootConnection([(method, params, respond) => {
    if (method === "session/resume") { respond({session: {id: params.sessionId, model: {provider: params.sessionId === "B" ? "other" : "openai", id:"gpt-test"}, version:1}}); return true; }
    return false;
  }]);
  try {
    await conn.logoutProvider("openai");
    await conn.switchSession("B");
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    conn.getAvailableModels = async () => { reached(); await held; return []; };
    const pending = conn.setModel("other", "new");
    const rejected = assert.rejects(pending, /superseded/);
    await entered;
    await conn.switchSession("sess_test");
    release(); await rejected;
    assert.equal((await conn.getState()).model, undefined);
    await assert.rejects(conn.prompt("blocked"), /No model selected/);
    assert.equal(fake.requests.some(request => request.method === "turn/start"), false);
  } finally { await conn.dispose(); }
});

test("logout fences queued sync and same-tick older explicit login", async () => {
  const { conn, fake } = await bootConnection();
  try {
    let ran = false;
    const oldLogin = conn.runExplicitProviderLogin("openai", async () => { ran = true; });
    const rejected = assert.rejects(oldLogin, /superseded/);
    await conn.logoutProvider("openai"); await rejected;
    assert.equal(ran, false);
    await conn.setCredentialFromAuth("openai", {type:"api_key", key:"fixture"});
    assert.equal(fake.requests.some(request => request.method === "credential/set"), false);
    assert.equal((await conn.getState()).model, undefined);
  } finally { await conn.dispose(); }
});

test("late metadata acknowledgement cannot switch the active session", async () => {
  let release!: () => void;
  let reached!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  const {conn} = await bootConnection([(method, params, respond) => {
    if (method === "session/metadata/update") { release = () => respond({session:{id:params.sessionId, model:params.model, version:2}}); reached(); return true; }
    return false;
  }]);
  try {
    const pending = conn.setModel("other", "new");
    const rejected = assert.rejects(pending, /Session changed/);
    await entered;
    await conn.switchSession("B");
    release(); await rejected;
    assert.equal((await conn.getState()).sessionId, "B");
    assert.equal((await conn.getState()).model?.provider, "openai");
  } finally { await conn.dispose(); }
});

test("logout drains active explicit login and deletes its credential afterwards", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  const {conn} = await bootConnection([(method, _params, respond) => {
    if (method === "credential/set") { calls.push("set"); release=()=>respond({}); entered(); return true; }
    if (method === "credential/list") { respond({credentials:[{id:"openai",provider:"openai"}]}); return true; }
    if (method === "credential/delete") { calls.push("delete"); respond({}); return true; }
    return false;
  }]);
  try {
    const pending = conn.runExplicitProviderLogin("openai", () => conn.completeExplicitStoredLogin("openai", {type:"api_key",key:"fixture"}));
    const rejected = assert.rejects(pending, /superseded/);
    await started;
    const logout = conn.logoutProvider("openai");
    await Promise.resolve(); assert.deepEqual(calls,["set"]);
    release(); await rejected; await logout;
    assert.deepEqual(calls,["set","delete"]);
    assert.equal((await conn.getState()).model, undefined);
  } finally { await conn.dispose(); }
});

test("shared auth storage removal still revokes Native live credentials", async () => {
  const { ProviderAuthFlows } = await import("../lib/coding-agent/src/modes/interactive/auth-flows.js");
  const { AuthStorage } = await import("../lib/coding-agent/src/core/auth-storage.js");
  const { initTheme } = await import("../lib/coding-agent/src/modes/interactive/theme/theme.js");
  initTheme("dark");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "devo-shared-auth-logout-"));
  const auth = AuthStorage.create(path.join(home, "auth.json"), {usePrimeCliConfig:false});
  auth.set("openai", {type:"api_key",key:"fixture"});
  const deleted: string[] = [];
  const {conn} = await bootConnection([(method, params, respond) => {
    if (method === "credential/list") {
      const disk = JSON.parse(fs.readFileSync(path.join(home,"auth.json"),"utf8"));
      respond({credentials:disk.openai ? [{id:"openai",provider:"openai"}] : []}); return true;
    }
    if (method === "credential/delete") { deleted.push(String(params.credentialId)); respond({}); return true; }
    return false;
  }]);
  let overlay: {handleInput(data:string):void} | undefined;
  const flows = new ProviderAuthFlows({
    ui:{terminal:{rows:30},requestRender(){},showOverlay(component:never){overlay=component;return {hide(){}};}} as never,
    modelRegistry:{authStorage:auth,refresh(){},getProviderDisplayName(id:string){return id;}} as never,
    getAvailableModels:async()=>[],
    getStoredProviderCredentials:async()=> (await conn.listCredentials()).credentials as {provider:string}[],
    onProviderLogoutStarted:provider=>conn.providerLogoutStarted(provider),
    onProviderLoggedOut:provider=>conn.logoutProvider(provider),
    onAuthChanged:async()=>{}, showStatus(){}, showError(message){throw new Error(message);},
  });
  try {
    const logout=flows.runLogout();
    for(let n=0; !overlay && n<10; n++) await Promise.resolve();
    assert.ok(overlay); overlay.handleInput("\r");
    assert.equal(await logout,"openai");
    assert.deepEqual(deleted,["openai"]);
    assert.equal((await conn.getState()).model,undefined);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home,"auth.json"),"utf8")).openai,undefined);
  } finally {await conn.dispose();fs.rmSync(home,{recursive:true,force:true});}
});

test("host login intent cannot revive failed logout while awaiting auth sync", async () => {
  const {completeHostProviderAuthentication, wireAuthCredentialSync} = await import("./host.js");
  const {AuthStorage} = await import("../lib/coding-agent/src/core/auth-storage.js");
  let release!:()=>void;
  let entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  let writes=0;
  const {conn}=await bootConnection([(method,_params,respond)=>{
    if(method==="credential/set"){writes++;release=()=>respond({});entered();return true;}return false;
  }]);
  const auth=AuthStorage.inMemory();auth.set("openai",{type:"api_key",key:"fixture"});
  try {
    wireAuthCredentialSync(conn,auth);
    await started;
    const pending=completeHostProviderAuthentication(conn,auth,"openai","api_key","provider");
    const rejected=assert.rejects(pending,/superseded/);
    await Promise.resolve();await Promise.resolve();
    // Same pre-persistence boundary used by the real auth flow on EACCES.
    conn.providerLogoutStarted("openai");
    release();await rejected;
    assert.equal(writes,1);
    assert.equal((await conn.getState()).model,undefined);
    await assert.rejects(conn.setModel("openai","gpt-test"),/Sign in/);
  } finally {await conn.dispose();}
});

test("pre-login catalog response cannot undo successful login", async () => {
  let hold=false;
  let release!:()=>void;
  let entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const {conn}=await bootConnection([(method,_params,respond)=>{
    if(method==="credential/list") {
      if(hold){hold=false;release=()=>respond({credentials:[]});entered();}
      else respond({credentials:[{id:"openai",provider:"openai"}]});
      return true;
    }
    if(method==="provider/list"){respond({providers:[{id:"openai",credential:"openai"}],connectedProviderIds:["openai"]});return true;}
    return false;
  }]);
  try {
    hold=true;
    const stale=conn.getModelCatalog();await started;
    await conn.runExplicitProviderLogin("openai",async()=>{});
    assert.deepEqual((await conn.getModelCatalog()).configuredProviders,["openai"]);
    release();await stale;
    assert.equal((await conn.getState()).model?.provider,"openai");
    await conn.setModel("openai","gpt-test");
  } finally {await conn.dispose();}
});

test("Esc while turn/start is pending places one abort after the admitted user message", async () => {
  let admitted!: (result: unknown) => void;
  const { conn, fake } = await bootConnection([(method, _params, respond) => {
    if (method !== "turn/start") return false;
    admitted = respond;
    return true;
  }]);
  const rows: string[] = [];
  conn.subscribe((ev) => {
    if (ev.type !== "session_event") return;
    const event = ev.event;
    if (event.type === "message_start" && event.message.role === "user") rows.push("user");
    if (event.type === "message_end" && event.message.role === "assistant") rows.push(event.message.stopReason);
    if (event.type === "agent_end") rows.push("end");
  });
  const notify = (method: string, params: unknown) => conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  const submit = conn.prompt("interrupt immediately");
  await new Promise(resolve => setImmediate(resolve));
  await conn.abort();
  assert.equal(fake.requests.filter(request => request.method === "session/interrupt").length, 1);
  const turn = { id: "first", sessionId: "sess_test" };
  notify("item/started", { item: { id: "u1", turnId: turn.id, item: {
    type: "userMessage", content: [{ type: "text", text: "interrupt immediately" }],
  } } });
  notify("session/statusChanged", { status: "active", activeTurnId: null });
  notify("turn/started", { turn });
  admitted({ turn });
  await submit;
  notify("turn/completed", { turn: { ...turn, status: "interrupted" } });
  assert.deepEqual(rows, ["user", "aborted", "end"]);
  assert.equal((await conn.getState()).isStreaming, false);
  await conn.dispose();
});

test("Esc during streaming renders the interrupted reply once when its item finishes", async () => {
  const { conn } = await bootConnection();
  const rows: unknown[] = [];
  conn.subscribe((ev) => {
    if (ev.type !== "session_event") return;
    const event = ev.event;
    if (event.type === "message_end" && event.message.role === "assistant") {
      rows.push({ content: event.message.content, stop: event.message.stopReason });
    }
  });
  const notify = (method: string, params: unknown) => conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  for (const turnId of ["one", "two"]) {
    const id = "assistant-" + turnId;
    const turn = { id: turnId };
    notify("turn/started", { turn });
    notify("item/started", { item: { id, turnId, item: { type: "assistantMessage", text: "" } } });
    notify("item/assistantMessage/delta", { itemId: id, delta: "partial" });
    await conn.abort();
    notify("item/completed", { item: { id, turnId, item: { type: "assistantMessage", text: "partial" } } });
    notify("turn/completed", { turn: { ...turn, status: "interrupted" } });
  }
  const row = { content: [{ type: "text", text: "partial" }], stop: "aborted" };
  assert.deepEqual(rows, [row, row]);
  await conn.dispose();
});

test("a late turn/started after Esc cannot reopen the same turn or duplicate its abort", async () => {
  const turn = { id: "fast" };
  const { conn } = await bootConnection([(method, _params, respond) => {
    if (method !== "turn/start") return false;
    respond({ turn });
    return true;
  }]);
  const events: string[] = [];
  conn.subscribe((ev) => {
    if (ev.type !== "session_event") return;
    const event = ev.event;
    if (event.type === "message_end" && event.message.role === "assistant") events.push(event.message.stopReason);
    if (event.type === "agent_start" || event.type === "agent_end") events.push(event.type);
  });
  const notify = (method: string, params: unknown) => conn.pushChunk(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  await conn.prompt("cancel before notification");
  await conn.abort();
  notify("session/statusChanged", { status: "active", activeTurnId: turn.id });
  notify("turn/started", { turn });
  assert.equal((await conn.getState()).isStreaming, false);
  notify("turn/completed", { turn: { ...turn, status: "interrupted" } });
  notify("turn/statusChanged", { turnId: turn.id, status: "interrupted" });
  assert.deepEqual(events, ["aborted", "agent_end"]);
  notify("turn/resumed", { turn });
  notify("turn/statusChanged", { turnId: turn.id, status: "interrupted" });
  notify("turn/completed", { turn: { ...turn, status: "interrupted" } });
  assert.deepEqual(events, ["aborted", "agent_end", "agent_start", "aborted", "agent_end"]);
  await conn.dispose();
});
