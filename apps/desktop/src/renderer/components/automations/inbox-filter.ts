import type { Automation, AutomationRun } from "../../../preload/api"

export const inboxFilters = {
	all: "All",
	active: "Scheduled",
	paused: "Paused",
	unread: "Unread",
	pending_review: "Needs review",
	running: "Running",
	queued: "Queued",
	failed: "Failed",
	accepted: "Accepted",
	archived: "Archived",
} as const
export type InboxFilter = keyof typeof inboxFilters

export function filterInbox(automations: Automation[], runs: AutomationRun[], filter: InboxFilter) {
	const scheduled = automations
		.filter(a => a.status !== "archived" && (filter === "all" || a.status === filter))
		.sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity))
	const visible = runs.filter(run => {
		if (filter === "unread") return run.readAt == null && run.status !== "archived"
		return filter === "all" || run.status === filter
	}).sort((a, b) => b.createdAt - a.createdAt)
	return {
		scheduled,
		current: visible.filter(run => run.status !== "archived"),
		archived: visible.filter(run => run.status === "archived"),
	}
}
