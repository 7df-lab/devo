import assert from "node:assert/strict";
import { test } from "node:test";
import { isBuiltinSlashCommandName } from "./slash-commands.js";

test("scoped-models is no longer a built-in slash command", () => {
	assert.equal(isBuiltinSlashCommandName("scoped-models"), false);
});
