import { startQueueOutputProvider, checkQueueOutput } from "./queue-output-smoke.mjs";
import { startSubagentRosterProvider, checkSubagentRoster } from "./subagent-roster-smoke.mjs";
/** Product TTY smoke: assert outcomes without changing product behavior. */
import { createRefineSmokeProvider } from "./refine-smoke-provider.mjs";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createdSessionId, NEW_SESSION_INPUT } from "./tui-latency-support.mjs";
import { draftReady, scheduledDelivered, rpcSucceeded, turnOutcome } from "./smoke-outcomes.js";

import { assertInterruptedHistory } from "./abort-history-outcome.mjs";
import { startResizeProvider, checkResizeStatus } from "./resize-status-smoke.mjs";

import { startWaitTimerProvider, checkWaitTimer } from "./wait-timer-smoke.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const scenario = process.argv[2] || "T1";
const scenarios = ["logout", "queue-output", "wait-timer", "subagent-roster", "resize-status", "T1", "T2", "T3", "goal", "bash", "agents", "schedule", "scheduled-delivery", "activity", "effort", "theme", "fork", "clipboard", "resume", "scheduled-timezone", "scheduled-pending", "export", "share", "refine", "steering", "abort-history"];
const preloaded = ["clipboard", "scheduled-pending"].includes(scenario);
const tmux = process.env.DEVO_TMUX_BIN || (process.platform === "win32" ? "psmux" : "tmux");
const binary = resolve(process.env.DEVO_BIN || process.env.DEVO_SERVER_BIN
  || join(repo, "target/debug", process.platform === "win32" ? "devo.exe" : "devo"));
const session = process.env.DEVO_TUI_TEST_SESSION || `devo-smoke-${process.pid}-${Date.now()}`;
const timeout = Number(process.env.DEVO_TUI_TEST_TIMEOUT_MS || 90000);

function mux(args, required = true) {
  const result = spawnSync(tmux, args, { encoding: "utf8", windowsHide: true, timeout: 10000 });
  if (required && (result.error || result.status !== 0)) {
    throw new Error(`${tmux} ${args[0]} failed: ${result.error?.message || result.stderr || result.status}`);
  }
  return result;
}

async function run() {
  if (!scenarios.includes(scenario)) throw new Error(`Unknown scenario: ${scenario}`);
  if (!existsSync(binary)) throw new Error(`Build devo first: cargo build -p devo-cli --bin devo (${binary})`);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid DEVO_TUI_TEST_TIMEOUT_MS");
  if (mux(["has-session", "-t", session], false).status === 0) throw new Error(`Session already exists: ${session}`);

  const home = realpathSync(mkdtempSync(join(tmpdir(), "devo-tui-smoke-")));
  const trace = join(home, "protocol.ndjsonl");
  const sourceHome = process.env.DEVO_HOME || join(homedir(), ".devo");
  let abortServer;
  let steeringServer;
  let finishFirstReply;
  let steeringRequests = 0;
  let resizeProvider;
  let waitTimerProvider;
  let queueOutputProvider;
  let subagentRosterProvider;
  let ownedSession = false;
  let pane = "";
  let refineProvider;
  try {
    const isolated = ["effort", "theme", "logout", "subagent-roster"].includes(scenario);
    if (!isolated) {
      for (const name of ["auth.json", "providers.json", "config.toml"]) {
        if (existsSync(join(sourceHome, name))) copyFileSync(join(sourceHome, name), join(home, name));
      }
    }
    if (["effort", "theme"].includes(scenario)) {
      // Self-contained metadata fixture: selectors require no model request or credentials.
      writeFileSync(join(home, "providers.json"), JSON.stringify({
        model: "smoke/reasoner", provider: { smoke: {
          name: "Smoke", enabled: true, base_url: "http://127.0.0.1:9/v1",
          wire_api: "openai_chat_completions", models: { reasoner: {
            origin: "user", name: "Smoke reasoner", context_window: 32768,
            max_tokens: 4096, input_modalities: ["text"],
            reasoning_capability: { levels: ["low", "medium", "high"] },
            default_reasoning_effort: "medium",
          } },
        } },
      }));
    }
    if (scenario === "logout") {
      writeFileSync(join(home, "providers.json"), JSON.stringify({ model: "deepseek/deepseek-v4-flash", provider: { deepseek: {
        credential: "deepseek", enabled: true, base_url: "http://127.0.0.1:9/v1", wire_api: "openai_chat_completions",
      } } }));
      writeFileSync(join(home, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "local-fixture-only" } }), { mode: 0o600 });
    }
    if (scenario === "refine") {
      refineProvider = await createRefineSmokeProvider();
      writeFileSync(join(home, "providers.json"), JSON.stringify({ model: "deepseek/deepseek-v4-flash", provider: { deepseek: {
        credential: "deepseek", enabled: true, base_url: `http://127.0.0.1:${refineProvider.port}`, wire_api: "openai_chat_completions",
      } } }));
      writeFileSync(join(home, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "local-fixture-only" } }), { mode: 0o600 });
    }
    if (scenario === "steering") {
      steeringServer = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        // Idle title polish uses the same provider after the turn. It is not a
        // third conversational response and must not invalidate the exact count.
        const titleRequest = (body.messages ?? []).some(message => message.role === "system"
          && JSON.stringify(message.content).includes("Generate a short session title."));
        if (titleRequest) {
          console.log("steering mock request: title");
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ id: "steering-title", object: "chat.completion", created: 0,
            model: "deepseek-v4-flash", choices: [{ index: 0,
              message: { role: "assistant", content: "Steering smoke session" }, finish_reason: "stop" }],
          }));
          return;
        }
        const index = ++steeringRequests;
        console.log(`steering mock request: response ${index}`);
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({
          id: `steering-${index}`, object: "chat.completion.chunk", created: 0, model: "deepseek-v4-flash",
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`);
        chunk({ role: "assistant", content: index === 1 ? "FIRST_REPLY_MARKER" : "SECOND_REPLY_MARKER" });
        const finish = () => { chunk({}, "stop"); response.end("data: [DONE]\n\n"); };
        if (index === 1) finishFirstReply = finish;
        else finish();
      });
      await new Promise(resolve => steeringServer.listen(0, "127.0.0.1", resolve));
      writeFileSync(join(home, "providers.json"), JSON.stringify({ model: "deepseek/deepseek-v4-flash", provider: {
        deepseek: { credential: "deepseek", enabled: true,
          base_url: `http://127.0.0.1:${steeringServer.address().port}`, wire_api: "openai_chat_completions" },
      } }));
      writeFileSync(join(home, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "isolated-smoke" } }), { mode: 0o600 });
    }
    if (scenario === "abort-history") {
      abortServer = createServer((request, response) => {
        request.resume();
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ id: "abort-test", object: "chat.completion.chunk", created: 0, model: "deepseek-v4-flash", choices: [{ index: 0, delta: { role: "assistant", content: "ABORT_PARTIAL_MARKER" }, finish_reason: null }] })}\n\n`);
        // Deliberately keep the real provider stream open until Esc aborts it.
      });
      await new Promise(resolve => abortServer.listen(0, "127.0.0.1", resolve));
      writeFileSync(join(home, "providers.json"), JSON.stringify({ model: "deepseek/deepseek-v4-flash", provider: {
        deepseek: { credential: "deepseek", enabled: true, base_url: `http://127.0.0.1:${abortServer.address().port}`, wire_api: "openai_chat_completions" },
      } }));
      writeFileSync(join(home, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "isolated-smoke" } }), { mode: 0o600 });
    }
    if (scenario === "subagent-roster") {
      writeFileSync(join(home, "config.toml"), "[catalog]\noffline = true\n");
      subagentRosterProvider = await startSubagentRosterProvider(home);
    }
    if (scenario === "resize-status") resizeProvider = await startResizeProvider(home);
    if (scenario === "queue-output") queueOutputProvider = await startQueueOutputProvider(home);
    if (scenario === "wait-timer") waitTimerProvider = await startWaitTimerProvider(home);
    const settingsPath = join(sourceHome, "settings.json");
    const settings = !isolated && existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
    writeFileSync(join(home, "settings.json"), JSON.stringify({ ...settings, ...(scenario === "theme" ? { theme: "dark" } : {}), onboardingShown: true }));
    if (preloaded) {
      if (process.platform === "win32") throw new Error("clipboard substitute smoke currently requires Unix tmux");
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
      const loader = pathToFileURL(join(repo, "apps/tui/node_modules/tsx/dist/loader.mjs"));
      const preload = pathToFileURL(join(repo, scenario === "clipboard" ? "apps/tui/scripts/clipboard-smoke-preload.mjs" : "apps/tui/scripts/scheduled-pending-preload.mjs"));
      // NODE_OPTIONS disallows the test-module-mocks flag. Scope a node wrapper
      // to this tmux child instead. Load tsx directly so its CLI subprocess
      // cannot drop our explicit test flags; CLI/server/TUI sources stay unchanged.
      writeFileSync(join(home, "node"), `#!/bin/sh\ncase "$1" in */tsx/dist/cli.mjs) shift ;; esac\nexec ${quote(process.execPath)} --experimental-test-module-mocks --import=${quote(String(loader))} --import=${quote(String(preload))} "$@"\n`, { mode: 0o700 });
    }
    if (scenario === "share") {
      if (process.platform === "win32") throw new Error("share smoke substitute currently requires Unix tmux");
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
      writeFileSync(join(home, "gh"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(repo, "apps/tui/scripts/share-smoke-gh.mjs"))} "$@"\n`, { mode: 0o700 });
      writeFileSync(join(home, "session.html"), "stale unrelated file");
    }
    mux(["new-session", "-d", "-s", session, "-c", scenario === "export" ? home : repo, "-x", "100", "-y", "30",
      "-e", `DEVO_HOME=${home}`, "-e", `DEVO_CODING_AGENT_DIR=${home}`,
      "-e", `PRIME_AGENT_CODING_AGENT_DIR=${home}`, "-e", "DEVO_PROTOCOL_TRACE=1",
      "-e", `DEVO_PROTOCOL_TRACE_FILE=${trace}`,
      ...(scenario === "share" ? ["-e", `DEVO_SHARE_SMOKE_DIR=${home}`, "-e", `TMPDIR=${home}`] : []),
      ...(scenario === "scheduled-timezone" ? ["-e", "TZ=Asia/Shanghai", "-e", "LANG=en_US.UTF-8"] : []),
      ...(preloaded ? [
        "-e", `DEVO_CLIPBOARD_SMOKE_DIR=${home}`,
        "-e", `PATH=${home}:${process.env.PATH}`,
      ] : []), "--", ...(preloaded || scenario === "share" ? ["env", `PATH=${home}:${process.env.PATH}`] : []), binary]);
    ownedSession = true;
    if (preloaded) {
      // A multi-argument tmux command executes directly, avoiding login-shell
      // startup files replacing PATH and silently bypassing the node wrapper.
      const deadline = Date.now() + 15000;
      while (!existsSync(join(home, "preload.ready"))) {
        if (Date.now() > deadline) throw new Error("Clipboard smoke node preload did not start");
        await sleep(100);
      }
    }

    function records() {
      if (!existsSync(trace)) return [];
      // Ignore a final incomplete frame while the trace writer appends it.
      return readFileSync(trace, "utf8").split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line));
    }

    async function waitFor(label, predicate) {
      const deadline = Date.now() + timeout;
      do {
        pane = mux(["capture-pane", "-t", session, "-p", "-S", "-300"]).stdout;
        if (predicate(records(), pane)) return;
        await sleep(300);
      } while (Date.now() < deadline);
      throw new Error(`Timed out waiting for ${label}`);
    }

    async function send(text) {
      mux(["send-keys", "-t", session, "-l", text]);
      await sleep(150);
      mux(["send-keys", "-t", session, "Enter"]);
    }

    // The isolated test home has no saved approvals; admit only this test repo.
    await waitFor("workspace trust", (_events, text) => text.includes("Trust this workspace?"));
    mux(["send-keys", "-t", session, "Down", "Enter"]);
    await waitFor("ready draft", draftReady);
    if (scenario === "activity") {
      await waitFor("zero activity before any chat input", (_events, text) =>
        /subagents 0/.test(text) && /scheduled 0/.test(text) && /shells 0/.test(text));
    }
    mux(["send-keys", "-t", session, "-l", NEW_SESSION_INPUT]);
    await waitFor("new command typed", (_events, text) => text.includes("/new"));
    const creationOffset = records().length;
    mux(["send-keys", "-t", session, "Enter"]);
    await waitFor("explicit session creation", (events, text) =>
      createdSessionId(events.slice(creationOffset)) && text.includes("New session started"));
    console.log("=== boot ===\n" + pane);
    switch (scenario) {
      case "T1": break;
      case "logout": {
        await send("/logout");
        await waitFor("logout provider selector", (_events, text) => text.includes("DeepSeek") && text.includes("Saved Credentials") && text.includes("Choose a credential to remove."));
        await send("deepseek");
        await waitFor("Native credential revoked", (events, text) => rpcSucceeded(events, "credential/delete") && text.includes("Removed stored API key"));
        const auth = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
        if (auth.deepseek || Object.keys(auth.credentials ?? {}).some(id => id === "deepseek" || id.startsWith("deepseek:"))) throw new Error("DeepSeek credential persisted after logout");
        const before = records().length;
        await send("must not send after logout");
        await waitFor("blank current model blocks prompt", (_events, text) => text.includes("No model selected"));
        if (records().slice(before).some(event => event.method === "turn/start")) throw new Error("Turn was dispatched after logout");
        // Rejected prompts intentionally restore the editor draft. Clear only
        // this test draft before issuing the next slash command.
        mux(["send-keys", "-t", session, "C-u"]);
        await send("/model");
        await waitFor("model picker", (_events, text) => text.includes("require sign in"));
        mux(["send-keys", "-t", session, "-l", "deepseek/deepseek-v4-flash"]);
        // Search ranking is not provider identity: third-party catalog IDs can
        // contain the same deepseek/ prefix. Inspect only the current viewport.
        const selectionDeadline = Date.now() + timeout;
        let previousRow;
        let navigations = 0;
        while (true) {
          const viewport = mux(["capture-pane", "-t", session, "-p"]).stdout;
          const row = viewport.split("\n").find(line => /^\s*›.*require sign in · /.test(line));
          if (viewport.includes("deepseek/deepseek-v4-flash") && row && row !== previousRow) {
            if (/require sign in · deepseek\s*$/.test(row)) break;
            if (++navigations > 300) throw new Error("DeepSeek provider not found in model picker");
            previousRow = row;
            mux(["send-keys", "-t", session, "Down"]);
          }
          if (Date.now() > selectionDeadline) throw new Error("Timed out locating the exact DeepSeek provider");
          await sleep(100);
        }
        mux(["send-keys", "-t", session, "Enter"]);
        await waitFor("model requires login", (_events, text) => text.includes("Enter API key:"));
        mux(["send-keys", "-t", session, "Escape"]);
        break;
      }
      case "queue-output":
        await checkQueueOutput({ provider: queueOutputProvider, mux, session, send, waitFor, records, rpcSucceeded });
        break;
      case "refine": {
        const completed = (events, type) => events.some(r => r.method === "item/completed" && r.payload?.params?.item?.item?.type === type);
        await send("/refine");
        await waitFor("idle refine no-op", (events, text) => refineProvider.calls === 1 && completed(events, "refinement") && /no changes needed/i.test(text));
        const failedStart = records().length;
        await send("/refine");
        await waitFor("refine failure visible", (events, text) => refineProvider.calls === 2 && events.slice(failedStart).some(r => r.method === "item/completed" && r.payload?.params?.item?.item?.code === "refinement_not_applied") && text.includes("Not applied"));
        await send("Hold this turn for deferred refine.");
        await waitFor("held active turn", events => refineProvider.turnStarted && events.some(r => r.method === "turn/started"));
        const queuedStart = records().length;
        await send("/refine");
        await waitFor("deferred refine admitted", events => {
          const recent = events.slice(queuedStart);
          return (rpcSucceeded(recent, "turn/steer") || rpcSucceeded(recent, "session/queue/push"))
            && recent.some(r => r.method === "queue/updated" && r.payload?.params?.queue?.some(
              entry => entry.deliveryLocked && entry.input?.some(part => part.text === "/refine")));
        });
        if (refineProvider.calls !== 2) throw new Error("Refine ran before the current turn ended");
        refineProvider.releaseTurn();
        await waitFor("deferred refine result", events => refineProvider.calls === 3 && completed(events.slice(queuedStart), "refinement"));
        console.log("refine: idle no-op, explicit failure, deferred model execution verified");
        break;
      }
      case "steering": {
        await send("steering first request");
        await waitFor("first live reply", (_events, text) => !!finishFirstReply && text.includes("FIRST_REPLY_MARKER"));
        await send("steering second request");
        await waitFor("steering accepted while first reply is active", events => rpcSucceeded(events, "turn/steer"));
        finishFirstReply();
        await waitFor("steered response completed", (events, text) => steeringRequests === 2
          && turnOutcome(events, "completed") && text.includes("SECOND_REPLY_MARKER"));
        // A real key and visible editor probe put the assertion after queued UI events.
        mux(["send-keys", "-t", session, "-l", "steering-render-barrier"]);
        await waitFor("render barrier", (_events, text) => text.includes("steering-render-barrier"));
        for (const marker of ["FIRST_REPLY_MARKER", "SECOND_REPLY_MARKER"]) {
          if (pane.split(marker).length - 1 !== 1) throw new Error(`Repeated assistant cell: ${marker}`);
        }
        const timeline = records().filter(event => ["item/started", "item/completed"].includes(event.method));
        const steer = timeline.findIndex(event => event.method === "item/started"
          && event.payload?.params?.item?.item?.entry === "steer");
        const firstEnd = timeline.findIndex(event => event.method === "item/completed"
          && event.payload?.params?.item?.item?.text === "FIRST_REPLY_MARKER");
        if (steer < 0 || firstEnd <= steer) throw new Error("Did not exercise steer-before-assistant-completion ordering");
        break;
      }

      case "subagent-roster":
        await checkSubagentRoster({ provider: subagentRosterProvider, mux, session, send, waitFor, records });
        break;
      case "wait-timer":
        await checkWaitTimer({ provider: waitTimerProvider, mux, session, send, waitFor, records, turnOutcome });
        break;
      case "resize-status":
        await checkResizeStatus({ provider: resizeProvider, mux, session, send, waitFor, records, turnOutcome });
        break;
      case "share": {
        await send("share-seed: say hello briefly.");
        await waitFor("share seed", events => turnOutcome(events, "completed"));
        const start = records().length;
        await send("/share");
        await waitFor("share through offline gh", (events, text) => rpcSucceeded(events.slice(start), "session/export")
          && text.includes("Share URL:") && existsSync(join(home, "share-upload.json")));
        const uploaded = JSON.parse(readFileSync(join(home, "share-upload.json"), "utf8"));
        if (existsSync(uploaded.path)) throw new Error("Share export was not cleaned up");
        if (readFileSync(join(home, "session.html"), "utf8") !== "stale unrelated file") throw new Error("Share touched stale file");
        console.log("=== offline share returned-path ===\n" + pane);
        break;
      }
      case "export": {
        await send("export-seed: say hello briefly.");
        await waitFor("export seed", events => turnOutcome(events, "completed"));
        for (const name of ["relative.jsonl", "absolute.jsonl", "absolute.html"]) {
          const destination = join(home, name);
          const output = name === "relative.jsonl" ? name : destination;
          const start = records().length;
          await send(`/export ${output}`);
          await waitFor(`export ${name}`, (events, text) => rpcSucceeded(events.slice(start), "session/export")
            && existsSync(destination) && text.includes("Session exported to:"));
          const request = records().slice(start).find(event => event.direction === "tui-to-server" && event.method === "session/export");
          if (request?.payload?.params?.path !== destination) throw new Error(`Export path changed for ${name}`);
          if (!readFileSync(destination, "utf8").includes("export-seed")) throw new Error(`Export content missing for ${name}`);
        }
        console.log("=== explicit temporary workspace exports ===\n" + pane);
        break;
      }
      case "clipboard": {
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        let requestId = 0;
        async function begin(stage) {
          const id = ++requestId;
          writeFileSync(join(home, "request.json"), JSON.stringify({ id, stage }));
          mux(["send-keys", "-t", session, process.platform === "win32" ? "M-v" : "C-v"]);
          await waitFor(`clipboard ${stage} started`, () => existsSync(join(home, `${id}-${stage}.started`)));
          return async () => {
            writeFileSync(join(home, `${id}-${stage}.release`), "release");
            await waitFor(`clipboard ${stage} finished`, () => existsSync(join(home, `${id}-${stage}.finished`)));
            await sleep(400); // Let the resolved promise and scheduled render finish.
          };
        }
        const start = records().length;
        await send("clipboard-smoke seed: say hello briefly.");
        await waitFor("clipboard seed turn", events => turnOutcome(events.slice(start), "completed"));
        const originalSession = records().find(event => event.method === "turn/started")?.payload?.params?.turn?.sessionId;
        if (!originalSession) throw new Error("Missing original session identity");
        for (const stage of ["read", "resize"]) {
          for (const action of ["send", "clone", "resume"]) {
            const release = await begin(stage);
            const offset = records().length;
            if (action === "send") {
              await send(`clipboard-${stage}: say hello briefly.`);
              await waitFor("clipboard intervening turn", events => turnOutcome(events.slice(offset), "completed"));
            } else {
              await send(action === "clone" ? "/clone" : `/resume ${originalSession}`);
              // RPC success precedes transcript replacement. Release only after
              // its final UI status, or stale insertion could be hidden by reset.
              await waitFor(`clipboard ${action}`, events =>
                rpcSucceeded(events.slice(offset), action === "clone" ? "session/fork" : "session/resume") &&
                screen().includes(action === "clone" ? "Cloned to new session" : "Resumed session"));
            }
            await release();
            // A later real keyboard/render event fences the resolved completion;
            // absence alone on an old captured frame would be a false positive.
            const probe = `clipboard-probe-${stage}-${action}`;
            mux(["send-keys", "-t", session, "-l", probe]);
            await waitFor("post-completion editor frame", () => screen().includes(probe));
            if (/\[image #\d+\]/.test(screen())) throw new Error(`Late ${stage} paste leaked after ${action}`);
            mux(["send-keys", "-t", session, "C-u"]);
            await waitFor("probe cleared", () => !screen().includes(probe));
            console.log(`clipboard substitute ${stage}/${action}: no stale marker`);
          }
        }
        for (const stage of ["read", "resize"]) {
          const release = await begin(stage);
          await release();
          await waitFor(`normal ${stage} paste`, () => /\[image #\d+\]/.test(screen()));
          console.log(`=== normal clipboard substitute ${stage} ===\n${screen()}`);
          mux(["send-keys", "-t", session, "C-u"]);
          await waitFor("normal paste cleared", () => !/\[image #\d+\]/.test(screen()));
        }
        break;
      }
      case "abort-history": {
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        await send("abort-history seed");
        await waitFor("partial assistant streaming", () => screen().includes("ABORT_PARTIAL_MARKER"));
        const original = records().find(event => event.method === "turn/started")?.payload?.params?.turn;
        if (!original?.id || !original?.sessionId) throw new Error("Missing interrupted turn identity");
        mux(["send-keys", "-t", session, "-l", "queued after abort"]);
        mux(["send-keys", "-t", session, "M-Enter"]);
        await waitFor("queued follow-up", events => rpcSucceeded(events, "session/queue/push"));
        mux(["send-keys", "-t", session, "Escape"]);
        await waitFor("own turn interrupted and live abort visible", events => events.some(event => event.method === "turn/completed"
          && event.payload?.params?.turn?.id === original.id && event.payload.params.turn.status === "interrupted")
          && screen().includes("Operation aborted"));
        const live = screen();
        if (live.match(/Operation aborted/g)?.length !== 1 || live.match(/ABORT_PARTIAL_MARKER/g)?.length !== 1) {
          throw new Error(`Expected a single live abort and partial reply: ${live}`);
        }
        const cloneStart = records().length;
        await send("/clone");
        await waitFor("clone clears original UI", events => rpcSucceeded(events.slice(cloneStart), "session/fork") && screen().includes("Cloned to new session"));
        const resumeStart = records().length;
        await send(`/resume ${original.sessionId}`);
        await waitFor("restored interrupted transcript", events => rpcSucceeded(events.slice(resumeStart), "session/resume")
          && screen().includes("Resumed session") && screen().includes("ABORT_PARTIAL_MARKER") && screen().includes("Operation aborted"));
        mux(["send-keys", "-t", session, "-l", "abort-render-barrier"]);
        await waitFor("render barrier", () => screen().includes("abort-render-barrier"));
        const restoredAborts = assertInterruptedHistory(screen(), records().slice(resumeStart), original.sessionId, original.id);
        console.log(`Restored ${restoredAborts} distinct interrupted turns, each with exactly one owned abort marker.`);
        break;
      }
      case "resume": {
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        const seedStart = records().length;
        await send("resume-native-seed: say hello briefly.");
        await waitFor("resume seed", events => turnOutcome(events.slice(seedStart), "completed"));
        const original = records().slice(seedStart).find(event => event.method === "turn/started")?.payload?.params?.turn?.sessionId;
        if (!original) throw new Error("Missing original native session ID");
        const cloneStart = records().length;
        await send("/clone");
        await waitFor("clone before resume", events => rpcSucceeded(events.slice(cloneStart), "session/fork") && screen().includes("Cloned to new session"));
        const cloneRecords = records().slice(cloneStart);
        const cloneRequest = cloneRecords.find(event => event.direction === "tui-to-server" && event.method === "session/fork");
        const cloned = cloneRecords.find(event => event.direction === "server-to-tui" && event.kind === "response" && event.id === cloneRequest?.id)?.payload?.result?.session?.id;
        if (!cloned || cloned === original) throw new Error("Clone did not create a distinct session");
        const resumeStart = records().length;
        await send(`/resume ${original}`);
        await waitFor("native resume RPC and restored transcript", events => rpcSucceeded(events.slice(resumeStart), "session/resume")
          && screen().includes("Resumed session") && screen().includes("resume-native-seed"));
        const requests = records().slice(resumeStart).filter(event => event.direction === "tui-to-server" && event.method === "session/resume");
        if (requests.length !== 1 || requests[0].payload.params.sessionId !== original) throw new Error("Resumed wrong native session");
        const followUpStart = records().length;
        await send("resume-native-followup: say hello briefly.");
        await waitFor("turn after resume", events => turnOutcome(events.slice(followUpStart), "completed"));
        const followUp = records().slice(followUpStart).find(event => event.method === "turn/started")?.payload?.params?.turn;
        if (followUp?.sessionId !== original) throw new Error("Follow-up sent to wrong session");
        console.log("=== native resume ===\n" + screen());
        break;
      }
      case "fork": {
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        const forkRequests = () => records().filter((event) => event.direction === "tui-to-server" && event.method === "session/fork");
        for (let i = 1; i <= 12; i++) {
          const start = records().length;
          await send(`fork-smoke-${i}: say hello briefly.`);
          await waitFor(`fork seed ${i}`, events => turnOutcome(events.slice(start), "completed"));
        }
        const opened = () => screen().includes("Fork from Message") && screen().includes("Enter fork") && screen().includes("Esc cancel");
        await send("/fork");
        await waitFor("fork wide help and latest point", () => opened() && /›.*fork-smoke-12/.test(screen()));
        console.log("=== fork wide ===\n" + screen());
        mux(["resize-window", "-t", session, "-x", "40", "-y", "24"]);
        await waitFor("fork narrow help and latest point", () => opened() && /›.*fork-smoke-12/.test(screen()));
        console.log("=== fork narrow ===\n" + screen());
        mux(["send-keys", "-t", session, "Up"]);
        await waitFor("previous fork point", () => /›.*fork-smoke-11/.test(screen()));
        mux(["send-keys", "-t", session, "Escape"]);
        await waitFor("cancel fork", () => !screen().includes("Fork from Message"));
        if (forkRequests().length !== 0) throw new Error("Cancel unexpectedly forked the session");
        await send("/fork");
        await waitFor("fork reopens at latest point", () => opened() && /›.*fork-smoke-12/.test(screen()));
        mux(["send-keys", "-t", session, "Up", "Enter"]);
        await waitFor("confirmed fork", events => rpcSucceeded(events, "session/fork") && screen().includes("Forked to new session"));
        const request = forkRequests();
        const selectedTurn = records().find(event => event.method === "item/completed"
          && event.payload?.params?.item?.item?.type === "userMessage"
          && event.payload.params.item.item.content?.some(block => block.text?.startsWith("fork-smoke-11:")))?.payload.params.item.turnId;
        if (request.length !== 1 || !selectedTurn || request[0].payload.params.atTurnId !== selectedTurn
          || request[0].payload.params.cut !== "through") throw new Error("Fork selected the wrong history point");
        if (screen().includes("Fork from Message")) throw new Error("Fork selector remained open");
        break;
      }
      case "theme": {
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        const titleStyle = () => mux(["capture-pane", "-t", session, "-p", "-e"]).stdout
          .split("\n").find((line) => line.includes("Theme preview"));
        const savedTheme = () => JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).theme;
        const opened = () => {
          const text = screen();
          return text.includes("Theme preview") && text.includes("Enter save") && text.includes("Esc restore");
        };
        await send("/theme");
        await waitFor("theme help and saved selection", () => opened() && /›.*dark/.test(screen()));
        console.log("=== theme wide ===\n" + screen());
        mux(["resize-window", "-t", session, "-x", "40", "-y", "24"]);
        await waitFor("narrow theme help", () => opened() && screen().includes("light"));
        console.log("=== theme narrow ===\n" + screen());
        const darkTitle = titleStyle();
        if (!darkTitle) throw new Error("Missing styled theme title");
        mux(["send-keys", "-t", session, "Down"]);
        await waitFor("theme preview", () => /›.*light/.test(screen()) && titleStyle() !== darkTitle);
        const lightTitle = titleStyle();
        console.log("=== theme preview style ===\n" + lightTitle);
        if (savedTheme() !== "dark") throw new Error("Preview persisted the theme before confirmation");
        mux(["send-keys", "-t", session, "Escape"]);
        await waitFor("theme restore", () => !screen().includes("Theme preview"));
        if (savedTheme() !== "dark") throw new Error("Cancel changed the saved theme");
        await send("/theme");
        await waitFor("theme reopens at original selection", () => opened() && /›.*dark/.test(screen()) && titleStyle() === darkTitle);
        mux(["send-keys", "-t", session, "Down", "Enter"]);
        await waitFor("theme saved", () => savedTheme() === "light" && screen().includes("Theme: light"));
        if (screen().includes("Theme preview")) throw new Error("Theme selector did not close after save");
        await send("/theme");
        await waitFor("theme reopens at confirmed selection", () => opened() && /›.*light/.test(screen()) && titleStyle() === lightTitle);
        mux(["send-keys", "-t", session, "Escape"]);
        await waitFor("theme selector dismissed", () => !screen().includes("Theme preview"));
        mux(["resize-window", "-t", session, "-x", "100", "-y", "30"]);
        break;
      }
      case "effort": {
        const changes = () => records().filter((event) => event.direction === "tui-to-server"
          && event.method === "session/metadata/update"
          && event.payload?.params?.settings?.reasoningEffort).length;
        // Use only the visible pane, not scrollback: closing/reopening assertions
        // must not accidentally match a selector from an earlier frame.
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        const opened = () => {
          const text = screen();
          return text.includes("Reasoning effort") && text.includes("Enter select") && text.includes("Esc cancel");
        };
        const before = changes();
        await send("/effort");
        await waitFor("effort help and current selection", () => opened() && /›.*medium/.test(screen()));
        console.log("=== effort wide ===\n" + screen());
        mux(["resize-window", "-t", session, "-x", "40", "-y", "24"]);
        await waitFor("narrow effort help", () => opened() && /low/.test(screen()) && /high/.test(screen()));
        console.log("=== effort narrow ===\n" + screen());
        mux(["send-keys", "-t", session, "Down"]);
        await waitFor("effort highlight moves", () => /›.*high/.test(screen()));
        mux(["send-keys", "-t", session, "Escape"]);
        await waitFor("effort cancelled", () => !screen().includes("Reasoning effort"));
        if (changes() !== before) throw new Error("Cancelling effort changed session settings");
        await send("/effort");
        await waitFor("effort reopens at unchanged selection", () => opened() && /›.*medium/.test(screen()));
        mux(["send-keys", "-t", session, "Down", "Enter"]);
        await waitFor("effort selection persists", (events) => {
          const requests = events.filter((event) => event.direction === "tui-to-server"
            && event.method === "session/metadata/update"
            && event.payload?.params?.settings?.reasoningEffort).slice(before);
          return requests.some((request) => request.payload.params.settings.reasoningEffort === "high"
            && events.some((event) => event.direction === "server-to-tui" && event.kind === "response"
              && event.id === request.id && event.payload?.result != null && !event.payload?.error))
            && screen().includes("Thinking level: high");
        });
        if (screen().includes("Reasoning effort")) throw new Error("Effort selector did not close after selection");
        await send("/effort");
        await waitFor("effort reopens at confirmed selection", () => opened() && /›.*high/.test(screen()));
        mux(["send-keys", "-t", session, "Escape"]);
        await waitFor("confirmed selector dismissed", () => !screen().includes("Reasoning effort"));
        mux(["resize-window", "-t", session, "-x", "100", "-y", "30"]);
        break;
      }
      case "activity": {
        // Task polling begins only after a session is bound.
        await waitFor("authoritative zero activity after binding", (events, text) =>
          rpcSucceeded(events, "task/list") && /subagents 0/.test(text)
          && /scheduled 0/.test(text) && /shells 0/.test(text));
        const initialReads = records().filter((r) => r.method === "task/list").length;
        await waitFor("automatic activity polling without input", (events) =>
          events.filter((r) => r.method === "task/list").length > initialReads);
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        for (const width of [100, 40]) {
          mux(["resize-window", "-t", session, "-x", String(width), "-y", "24"]);
          mux(["send-keys", "-t", session, "M-a", ...(width === 100 ? ["Down", "Down"] : []), "Enter"]);
          await waitFor("bottom Shells panel", () => screen().includes("No background shell tasks"));
          const lines = screen().split("\n");
          if (lines.findIndex(line => line.trim() === "Shells") < 12) throw new Error("Shells covered the upper conversation");
          console.log(`=== bottom Shells ${width} ===\n${screen()}`);
          mux(["send-keys", "-t", session, "Left"]);
          await waitFor("Shells left close", () => !screen().includes("No background shell tasks"));
          // Overlay restores footer focus and retains selection; next iteration reopens Shells directly.
          mux(["send-keys", "-t", session, "Escape"]);
        }
        break;
      }
      case "T2":
        await send("Say hello in one short English sentence.");
        await waitFor("completed turn with user and assistant/tool activity", (events) => turnOutcome(events, "completed"));
        break;
      case "T3":
        await send("Use ipython to await asyncio.sleep(30), then print a short greeting.");
        await waitFor("active turn", (events) => events.some((r) => r.method === "turn/started"));
        mux(["send-keys", "-t", session, "Escape"]);
        await waitFor("interrupted turn", (events) => turnOutcome(events, "interrupted"));
        break;
      case "goal":
        await send("/goal smoke objective");
        await waitFor("goal creation", (events) => rpcSucceeded(events, "session/goal/set"));
        await send("/goal pause");
        await waitFor("goal pause", (events) => rpcSucceeded(events, "session/goal/pause"));
        break;
      case "bash":
        await send("!echo smoke-bash");
        await waitFor("shell output", (_events, text) => /^\s*(?:[›│╰─]+\s*)?smoke-bash\s*$/m.test(text));
        break;
      case "agents":
        mux(["send-keys", "-t", session, "Left"]);
        await waitFor("agent manager", (_events, text) => text.includes("Search sessions") && text.includes("navigate"));
        break;
      case "schedule":
        // An explicit argument avoids the bare slash-command completion step.
        await send("/schedule status");
        await waitFor("schedule status", (_events, text) => /No active scheduled task|Scheduled task\s+Status:/i.test(text));
        break;
      case "scheduled-pending": {
        await send("/schedule every 1h pending-smoke");
        await waitFor("created", events => events.some(r => r.payload?.result?.action === "set"));
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        const open = async () => {
          mux(["send-keys", "-t", session, "C-r"]);
          await waitFor("list", () => screen().replace(/\s+/g," ").includes("Enter details"));
        };
        for (const [n,width,fails] of [[1,100,false],[2,40,true]]) {
          mux(["resize-window","-t",session,"-x",String(width),"-y","24"]);
          await open(); mux(["send-keys","-t",session,"Enter","Enter"]);
          await waitFor("action started", () => existsSync(join(home,`action-${n}.started`)) && /(?:Pausing|Resuming) scheduled task/.test(screen()));
          mux(["send-keys","-t",session,"Enter","Enter","Escape"]);
          await waitFor("closed pending", () => !screen().includes("scheduled task…"));
          await open();
          await waitFor("pending after reopen", () => /(?:Pausing|Resuming) scheduled task/.test(screen()));
          const processed = Number(readFileSync(join(home,"inputs"),"utf8"));
          mux(["send-keys","-t",session,"Enter","Enter"]);
          await waitFor("repeated inputs processed", () => Number(readFileSync(join(home,"inputs"),"utf8")) >= processed + 2);
          if (readFileSync(join(home,"calls"),"utf8") !== String(n)) throw new Error("duplicate scheduled mutation");
          writeFileSync(join(home,`action-${n}.release`),fails ? "fail" : "ok");
          await waitFor("settled in reopened list", () => !screen().includes("scheduled task…")
            && screen().replace(/\s+/g," ").includes("Enter details")
            && (fails ? screen().includes("Error:") : screen().includes("paused")));
          if (readFileSync(join(home,"calls"),"utf8") !== String(n)) throw new Error("late duplicate scheduled mutation");
          console.log(`=== scheduled pending ${width} ===\n${screen()}`);
          mux(["send-keys","-t",session,"Escape"]);
          await waitFor("close", () => !screen().includes("Enter details"));
        }
        await send("/schedule clear");
        await waitFor("clear", (_events,text) => text.includes("Scheduled task cleared"));
        break;
      }
      case "scheduled-timezone": {
        await send("/schedule every 1h timezone-smoke");
        await waitFor("scheduled creation", (events) => events.some(r => r.payload?.result?.action === "set" && r.payload.result.job?.nextRunAt));
        const job = records().find(r => r.payload?.result?.action === "set" && r.payload.result.job?.nextRunAt).payload.result.job;
        const expected = new Date(job.nextRunAt).toLocaleString("en-US", {
          timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", timeZoneName: "short",
        });
        const screen = () => mux(["capture-pane", "-t", session, "-p"]).stdout;
        for (const width of [100, 40]) {
          mux(["resize-window", "-t", session, "-x", String(width), "-y", "24"]);
          // tmux can expose its reflow of the old frame before Node handles SIGWINCH.
          // Prove a fresh product keyboard/render round trip at the new size first.
          const probe = `scheduled-resize-${width}`;
          mux(["send-keys", "-t", session, "-l", probe]);
          await waitFor("resized editor rendered", () => screen().includes(probe));
          mux(["send-keys", "-t", session, "C-u"]);
          await waitFor("resized editor cleared", () => !screen().includes(probe));
          mux(["send-keys", "-t", session, "C-r"]);
          await waitFor("scheduled list", () => screen().replace(/\s+/g, " ").includes("Enter details"));
          // Capture the baseline only after the list and width repaint settle.
          // This is an equality gate, not a delay or a weakened preservation assertion.
          let previousFrame;
          await waitFor("stable resized scheduled list", () => {
            const frame = screen();
            const stable = frame.includes("Enter details") && frame === previousFrame;
            previousFrame = frame;
            return stable;
          });
          const before = previousFrame.split("\n");
          if (before.findIndex(line => line.includes("Scheduled ·")) < 12) throw new Error("Scheduled covered the upper conversation");
          mux(["send-keys", "-t", session, "Enter"]);
          await waitFor(`local next run at ${width} columns`, () => screen().includes("Next: " + expected)
            && screen().includes("Pause scheduled task") && screen().includes("Stop scheduled task"));
          const after = screen().split("\n");
          if (before.slice(0, 12).join("\n") !== after.slice(0, 12).join("\n")) {
            console.error(`=== Scheduled before ${width} ===\n${before.join("\n")}\n=== Scheduled after ${width} ===\n${after.join("\n")}`);
            throw new Error("Scheduled details changed upper conversation");
          }
          console.log(`=== Scheduled ${width} columns ===\n${screen()}`);
          mux(["send-keys", "-t", session, "Left"]);
          await waitFor("Scheduled left returns to list", () => screen().includes("Enter details"));
          mux(["send-keys", "-t", session, "Left"]);
          await waitFor("scheduled close", () => !screen().includes("Enter details"));
        }
        await send("/schedule clear");
        await waitFor("scheduled cleanup", (_events, text) => text.includes("Scheduled task cleared"));
        break;
      }
      case "scheduled-delivery": {
        const marker = `schedule-tui-fire-${Date.now()}`;
        await send(`/schedule every 1s ${marker}`);
        await waitFor("schedule creation", (events) => events.some(r => r.payload?.result?.action === "set"));
        await waitFor("scheduled delivery", (events) => scheduledDelivered(events, marker));
        await send("/schedule clear");
        await waitFor("schedule cleared", (_events, text) => /Scheduled task cleared/i.test(text));
        break;
      }
    }
    console.log(`=== ${scenario} outcome ===\n${pane}\n${scenario} passed (outcome verified)`);
  } catch (error) {
    console.error(`=== last pane ===\n${pane}`);
    throw error;
  } finally {
    resizeProvider?.close();
    waitTimerProvider?.close();
    queueOutputProvider?.close();
    abortServer?.closeAllConnections();
    abortServer?.close();
    if (ownedSession) mux(["kill-session", "-t", session], false);
    refineProvider?.close();
    subagentRosterProvider?.close();
    steeringServer?.closeAllConnections();
    steeringServer?.close();
    // The target is our own mkdtemp child, never the source credential folder.
    if (dirname(home) !== realpathSync(tmpdir())) throw new Error("Unexpected smoke home location");
    // The killed product can flush session files for a few beats after
    // kill-session; a cleanup race must never fail a passing run, so retry
    // briefly and then leave the temp dir to the OS.
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(home, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 9) console.error(`home cleanup left behind (${error.code ?? error.message}): ${home}`);
        await sleep(500);
      }
    }
  }
}

run().catch((error) => { console.error(error.message); process.exitCode = 1; });
