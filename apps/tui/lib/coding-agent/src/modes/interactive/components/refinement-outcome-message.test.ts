import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { REFINEMENT_OUTCOME_CUSTOM_TYPE, type RefinementOutcomeDetails } from "../../../core/messages.js";
import { initTheme } from "../theme/theme.js";
import {
	MalformedRefinementOutcomeMessageComponent,
	RefinementOutcomeMessageComponent,
} from "./refinement-outcome-message.js";

function renderRefinement(details: RefinementOutcomeDetails): RefinementOutcomeMessageComponent {
	return new RefinementOutcomeMessageComponent({
		role: "custom",
		customType: REFINEMENT_OUTCOME_CUSTOM_TYPE,
		content: "Refinement complete",
		display: true,
		details,
		timestamp: 0,
	});
}

function plain(rows: string[]): string[] {
	return rows.map((row) => stripVTControlCharacters(row).trimEnd());
}

test("collapsed refinement is one stable heading; expansion attaches the summary and edits without extra gaps", () => {
	initTheme();
	const cell = renderRefinement({
		refinementId: "r1",
		scope: "local",
		summary: "  Added guidance.\n\nOne edit failed.",
		edits: [
			{ action: "create", kind: "memory", id: "guide", applied: true, content: "  Keep a checklist." },
			{ action: "delete", kind: "memory", id: "old", applied: false, error: "Not found", reason: "Stale guidance" },
		],
	});
	const collapsed = cell.render(100);
	assert.deepEqual(plain(collapsed), [" ◆ refine · Partially refined · 1/2 edits applied · local"]);

	cell.setExpanded(true);
	const [heading, ...body] = cell.render(100);
	assert.equal(heading, collapsed[0]);
	assert.deepEqual(plain(body), [
		"  ╰─   Added guidance.",
		"",
		"     One edit failed.",
		"     Refinement r1",
		"     Created local memory `guide`",
		"     Description",
		"      1 +   Keep a checklist.",
		"     Failed to delete local memory `old`: Not found",
		"     Reason: Stale guidance",
	]);
	cell.setExpanded(false);
	assert.deepEqual(cell.render(100), collapsed);
});

test("narrow refinement diffs use the whole body width without an extra inset", () => {
	initTheme();
	const cell = renderRefinement({
		refinementId: "r1",
		scope: "local",
		summary: "Created guidance.",
		edits: [{ action: "create", kind: "memory", id: "guide", applied: true, content: "PAYLOAD" }],
	});
	const width = 17;
	const collapsed = cell.render(width);
	assert.equal(collapsed.length, 1);
	assert.match(plain(collapsed)[0]!, /^ ◆ refine · .*…$/);
	cell.setExpanded(true);
	const [heading, ...body] = cell.render(width);
	assert.equal(heading, collapsed[0]);
	assert.ok([heading!, ...body].every((row) => visibleWidth(row) <= width));
	assert.ok(plain(body).includes("      1 + PAYLOAD"));
});

test("expanded refinement retains source blank rows, including whitespace-only edit values", () => {
	initTheme();
	const cell = renderRefinement({
		refinementId: "r3",
		scope: "local",
		summary: "\n  Kept this indentation.\n",
		edits: [{ action: "update", kind: "memory", id: "guide", applied: false, content: "\n  \n", reason: "No change" }],
	});
	cell.setExpanded(true);
	assert.deepEqual(plain(cell.render(100)), [
		" ◆ refine · Failed · 0/1 edits applied · local",
		"",
		"  ╰─   Kept this indentation.",
		"",
		"     Refinement r3",
		"     Failed to update local memory `guide`",
		"     Description",
		"",
		"",
		"",
		"     Reason: No change",
	]);
});

test("rollback heading retains status, count and scope; the expanded body identifies the prior refinement", () => {
	initTheme();
	const cell = renderRefinement({
		refinementId: "r2",
		rollbackOf: "r1",
		scope: "global",
		summary: "Restored guidance.",
		edits: [{ action: "create", kind: "memory", id: "guide", applied: true }],
	});
	assert.deepEqual(plain(cell.render(100)), [" ◆ refine · Rollback completed · 1 edit applied · global"]);
	cell.setExpanded(true);
	assert.deepEqual(plain(cell.render(100)).slice(1), [
		"  ╰─ Restored guidance.",
		"     Refinement r2 · rollback of r1",
		"     Created global memory `guide`",
	]);
});

test("malformed refinement is explicit and adds no body or separator", () => {
	initTheme();
	const cell = new MalformedRefinementOutcomeMessageComponent();
	const collapsed = cell.render(100);
	assert.deepEqual(plain(collapsed), [" ◆ refine · Malformed refinement outcome message"]);
	cell.setExpanded(true);
	assert.deepEqual(cell.render(100), collapsed);
});
