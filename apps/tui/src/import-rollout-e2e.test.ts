/**
 * Real-server stdio: session/import appends rewritten rollout lines and
 * resume loads them into session/items/list (Prime import/open parity).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { NativeAgentConnection } from "./native-agent-connection.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const serverBin = process.env.DEVO_SERVER_BIN || join(repoRoot, "target/debug", process.platform === "win32" ? "devo.exe" : "devo");

test("stdio import appends non-meta rollout lines", async (t) => {
  if (!fs.existsSync(serverBin)) {
    t.skip(`server binary missing at ${serverBin}`);
    return;
  }

  const home = fs.mkdtempSync(join(tmpdir(), "devo-import-"));
  const cwd = join(home, "workspace");
  fs.mkdirSync(cwd);
  fs.writeFileSync(join(home, "config.toml"), "[catalog]\noffline = true\n");
  const child = spawn(serverBin, ["server", "--transport", "stdio"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, DEVO_HOME: home },
  });
  const closed = new Promise<void>(resolveClose => child.once("close", () => resolveClose()));
  child.stderr.resume();
  const conn = NativeAgentConnection.create({
    writeLine: (line) => child.stdin!.write(`${line}\n`),
    cwd,
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c: string) => conn.pushChunk(c));
  try {
    await conn.initialize({ name: "import-e2e", version: "0" });
    assert.equal((await conn.newSession()).cancelled, false);
    // Use current-format metadata and a deterministic user item. A personal
    // journal can include several child sessions and cannot be imported as-is.
    const { sessionId } = await conn.getState();
    const fixture = await conn.exportToJsonl();
    const timestamp = "2026-01-01T00:00:00Z";
    const content = [{ type: "text", text: "Check this imported message" }];
    const item = {
      id: "item_import", sessionId, turnId: "turn_import", seq: 1, revision: 1,
      createdAt: timestamp, updatedAt: timestamp, state: "completed",
      item: { type: "userMessage", content, entry: "turnStart" },
    };
    fs.appendFileSync(fixture, JSON.stringify({ kind: "item", v: 2, timestamp, item }) + "\n");
    const result = await conn.importFromJsonl(fixture);
    assert.equal(result.cancelled, false);
    const after = await conn.getState();
    assert.notEqual(after.sessionId, sessionId);
    const lines = fs.readFileSync(await conn.exportToJsonl(), "utf8").trim().split(/\n/).map(line => JSON.parse(line));
    assert.deepEqual(lines.filter(line => line.kind === "sessionMeta").map(line => line.session.id), [after.sessionId]);
    assert.deepEqual(lines.filter(line => line.kind === "item").map(line => line.item), [{ ...item, sessionId: after.sessionId }]);
    assert.deepEqual(await conn.getMessages(), [{ role: "user", content, timestamp: Date.parse(timestamp) }]);
  } finally {
    await conn.dispose().catch(() => {});
    child.stdin.end();
    await closed;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
