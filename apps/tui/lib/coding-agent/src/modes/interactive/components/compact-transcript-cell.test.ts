import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "../theme/theme.js";
import { createCompactionSummaryCell } from "./compact-transcript-cell.js";

test("compaction expansion keeps Markdown paragraph breaks and puts focus on the next row", () => {
	initTheme();
	const cell = createCompactionSummaryCell({
		role: "compactionSummary",
		summary: "**First paragraph.**\n\nSecond paragraph.",
		tokensBefore: 900,
		customInstructions: "Preserve the task checklist.",
		timestamp: 0,
	});
	const collapsed = cell.render(100);
	assert.equal(collapsed.length, 1);

	cell.setExpanded(true);
	const [heading, ...body] = cell.render(100);
	assert.equal(heading, collapsed[0]);
	assert.deepEqual(body.map((row) => stripVTControlCharacters(row).trimEnd()), [
		"  ╰─ First paragraph.",
		"",
		"     Second paragraph.",
		"     Compaction summary · focus: Preserve the task checklist.",
	]);
	cell.setExpanded(false);
	assert.deepEqual(cell.render(100), collapsed);
});
