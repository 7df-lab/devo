import { test } from "node:test";
import assert from "node:assert/strict";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../../core/keybindings.js";
import { OpeningSessionEditor } from "../interactive/components/opening-session-editor.js";
import { ClientPromptStashStore } from "../interactive/prompt-stash-state.js";
import { initTheme } from "../interactive/theme/theme.js";
import { renderAgentsViewOpeningSession } from "./agents-view-mode.js";

const ansiEscape = /\u001b\[[0-?]*[ -/]*[@-~]/g;

test("opening session screen identifies the target while the editor is available", () => {
  const lines = renderAgentsViewOpeningSession(
    { title: "Target session", cwd: "/tmp/workspace", model: "gpt-5.6-luna" },
    80,
    24,
  );
  const screen = lines.join("\n").replace(ansiEscape, "");

  assert.match(screen, /Opening session/);
  assert.match(screen, /Target session/);
  assert.match(screen, /Model: gpt-5\.6-luna/);
  assert.match(screen, /Directory: workspace/);
  assert.doesNotMatch(screen, /read-only/);
});

test("opening session screen clips content to the available width", () => {
  const lines = renderAgentsViewOpeningSession(
    { title: "A very long target session name that cannot fit", cwd: "/tmp/workspace", model: "model-id" },
    24,
    12,
  );
  const screen = lines.join("\n");

  assert.ok(lines.every((line) => visibleWidth(line) <= 24));
  assert.match(screen, /Opening session/);
});

const ui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
const settings = { getEditorPaddingX: () => 1, getAutocompleteMaxVisible: () => 5 };

test("opening drafts keep the cursor and paste data across attachment without submitting early", () => {
  initTheme("dark", false);
  const store = new ClientPromptStashStore();
  const state = store.forSession("target");
  const editor = new OpeningSessionEditor(ui, new KeybindingsManager(), settings, state);
  const sent: string[] = [];
  editor.onSubmit = text => { sent.push(text); };
  const paste = "example\n".repeat(40);
  editor.handleInput(`\x1b[200~${paste}\x1b[201~`);
  editor.handleInput("β");
  editor.handleInput("\x1b[D");
  editor.handleInput("\r");
  assert.deepEqual(sent, []);
  assert.equal(editor.getExpandedText(), paste + "β");
  // A previous view may release the empty stash while its last submission settles.
  store.release("target", state);
  editor.attachToChat(store.forSession("target"));
  editor.handleInput("α");
  editor.handleInput("\r");
  assert.deepEqual(sent, [paste + "αβ"]);
});

test("failed opens retain the draft only on the target and leave a manual stash intact", () => {
  initTheme("dark", false);
  const store = new ClientPromptStashStore();
  const manual = { text: "manually stashed" };
  const target = store.forSession("target");
  target.stash = manual;
  const open = (id: string) => new OpeningSessionEditor(ui, new KeybindingsManager(), settings, store.forSession(id));
  const first = open("target");
  assert.equal(first.getText(), "");
  first.insertTextAtCursor("work");
  first.saveForRetry(target);
  assert.equal(open("other").getText(), "");
  const retry = open("target");
  assert.equal(retry.getText(), "work");
  retry.insertTextAtCursor(" in progress");
  retry.attachToChat(target);
  assert.equal(retry.getText(), "work in progress");
  assert.equal(target.stash, manual);
});
