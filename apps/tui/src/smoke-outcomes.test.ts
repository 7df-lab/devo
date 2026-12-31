import assert from "node:assert/strict";
import { test } from "node:test";
import { draftReady, scheduledDelivered, rpcSucceeded, turnOutcome } from "../scripts/smoke-outcomes.js";

const item = (type: string, extra = {}, turnId = "turn-1") => ({ method: "item/completed",
  payload: { params: { item: { turnId, item: { type, ...extra } } } } });
const started = { method: "turn/started", payload: { params: { turn: { id: "turn-1" } } } };
const ended = (status: string) => ({ method: "turn/completed",
  payload: { params: { turn: { id: "turn-1", status } } } });

test("smoke requires a successful response to the matching session request", () => {
  const request = { id: 2, direction: "tui-to-server", kind: "request", method: "session/new" };
  const response = { id: 2, direction: "server-to-tui", kind: "response", payload: { result: {} } };
  assert.equal(rpcSucceeded([request], "session/new"), false);
  assert.equal(rpcSucceeded([request, { ...response, id: 3 }], "session/new"), false);
  assert.equal(rpcSucceeded([request, { ...response, payload: { error: {} } }], "session/new"), false);
  assert.equal(rpcSucceeded([request, response], "session/new"), true);
});

test("draft readiness requires connected chat controls before session creation", () => {
  const chrome = "subagents 0 · scheduled 0 · shells 0";
  const events = ["initialize", "subscription/create"].flatMap((method, id) => [
    { direction: "tui-to-server", kind: "request", method, id, payload: { params: { selectors: [{ kind: "sessionsByCwd" }] } } },
    { direction: "server-to-tui", kind: "response", payload: { result: {} }, id },
  ]);
  assert.equal(draftReady(events, chrome), true);
  assert.equal(draftReady(events, "Trust this workspace?"), false);
  for (const index of [1, 3]) {
    assert.equal(draftReady(events.filter((_, i) => i !== index), chrome), false);
  }
  for (const method of ["session/new", "session/resume", "session/import"]) {
    const eager = { direction: "tui-to-server", kind: "request", method, id: 2 };
    assert.equal(draftReady([...events, eager], chrome), false);
  }
});

test("smoke cannot pass a prompt echo or failed/empty turn", () => {
  const events = [started, item("userMessage"), ended("completed")];
  assert.equal(turnOutcome(events, "completed"), false);
  assert.equal(turnOutcome([...events, item("assistantMessage", { text: "hello" }, "other-turn")], "completed"), false);
  assert.equal(turnOutcome([started, item("userMessage"), item("assistantMessage", { text: "hello" }), ended("failed")], "completed"), false);
  assert.equal(turnOutcome([...events, item("assistantMessage", { text: "hello" })], "completed"), true);
});

test("smoke interruption must terminate the started user turn", () => {
  assert.equal(turnOutcome([started, item("userMessage")], "interrupted"), false);
  assert.equal(turnOutcome([started, item("userMessage"), ended("completed")], "interrupted"), false);
  assert.equal(turnOutcome([started, item("userMessage"), ended("interrupted")], "interrupted"), true);
});

test("smoke requires a user item delivered by the scheduler, not an ordinary prompt", () => {
  const marker = "schedule-probe";
  const content = [{ type: "text", text: marker }];
  assert.equal(scheduledDelivered([{ method: "turn/start", payload: { params: { input: marker } } }], marker), false);
  assert.equal(scheduledDelivered([item("assistantMessage", { content })], marker), false);
  assert.equal(scheduledDelivered([item("userMessage", { content })], marker), false);
  assert.equal(scheduledDelivered([item("userMessage", { content, origin: { source: "agent" } })], marker), false);
  assert.equal(scheduledDelivered([item("userMessage", { content, origin: { source: "schedule" } })], marker), true);
});
