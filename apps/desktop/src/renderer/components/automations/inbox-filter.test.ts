import { expect, test } from "bun:test"
import type { Automation, AutomationRun } from "../../../preload/api"
import { filterInbox } from "./inbox-filter"

const paused = { id: "paused", status: "paused", nextRunAt: null } as Automation
const active = { id: "active", status: "active", nextRunAt: 100 } as Automation
const automations = [paused, active, { status: "archived" } as Automation]
const runs = (["failed", "accepted", "running", "pending_review", "queued", "archived"] as const)
	.map((status, createdAt) => ({ status, createdAt, readAt: createdAt === 0 ? null : 100 } as AutomationRun))

test("all groups upcoming schedules and recent runs without reordering the source lists", () => {
	expect(filterInbox(automations, runs, "all")).toEqual({
		scheduled: [active, paused],
		current: [runs[4], runs[3], runs[2], runs[1], runs[0]],
		archived: [runs[5]],
	})
	expect(automations[0]).toBe(paused)
	expect(runs[0].status).toBe("failed")
})

test("inbox filters isolate each run state, schedule state and unread work", () => {
	for (const run of runs) {
		expect(filterInbox(automations, runs, run.status)).toEqual({
			scheduled: [],
			current: run.status === "archived" ? [] : [run],
			archived: run.status === "archived" ? [run] : [],
		})
	}
	for (const item of [active, paused]) {
		expect(filterInbox(automations, runs, item.status)).toEqual({
			scheduled: [item], current: [], archived: [],
		})
	}
	expect(filterInbox(automations, [...runs, { ...runs[5], readAt: null }], "unread")).toEqual({
		scheduled: [], current: [runs[0]], archived: [],
	})
})
