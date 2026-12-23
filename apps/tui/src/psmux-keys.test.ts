import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("psmux modified Enter reaches the queue shortcut without remapping legacy F3", () => {
  const probe = [
    'import { matchesKey, parseKey } from "@earendil-works/pi-tui";',
    'console.log(JSON.stringify([',
    '  matchesKey("\\x1b[13;3~", "alt+enter"), parseKey("\\x1b[13;3~"),',
    '  parseKey("\\x1b[13;5~"), parseKey("\\x1b[13~"), parseKey("\\x1b[13;3u"),',
    '  matchesKey("\\x1b[1;3R", "alt+enter"),',
    ']));',
  ].join("\n");
  for (const psmux of [true, false]) {
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", probe], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, PSMUX_SESSION: psmux ? "test" : "" },
    });
    assert.deepEqual(JSON.parse(output), [
      psmux, psmux ? "alt+enter" : null, psmux ? "ctrl+enter" : null, "f3", "alt+enter", false,
    ]);
  }
});
