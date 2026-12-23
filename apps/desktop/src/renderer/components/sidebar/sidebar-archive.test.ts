import { expect, test } from "bun:test"
import type { SessionRosterParams } from "@devo-ai/sdk/v2/client"
import { listArchiveChats, type ArchiveRosterPage } from "./sidebar-archive"

test("archive confirmation includes only idle roots from every page of the selected projects", async () => {
	const requests: SessionRosterParams[] = []
	const row: ArchiveRosterPage["data"][number] = {
		id: "idle", cwd: "/project", status: "idle", flags: [], title: "Report", ephemeral: false, archived: false, queuedCount: 0,
	}
	const roster = async (params: SessionRosterParams): Promise<ArchiveRosterPage> => {
		requests.push(params)
		if (params.cursor) return { data: [row, { ...row, id: "later" }] }
		return { data: [
			row, { ...row, id: "child", parent: { kind: "agent", sessionId: "idle" } }, { ...row, id: "ignored", cwd: "/unrelated" },
			{ ...row, id: "archived", archived: true }, { ...row, id: "working", status: "active" },
			{ ...row, id: "queued", queuedCount: 1 }, { ...row, id: "approval", flags: ["waitingApproval"] },
		], nextCursor: "more" }
	}
	expect(await listArchiveChats(roster, [], "archive")).toEqual([])
	expect(requests).toEqual([])
	const chat = { id: "idle", cwd: row.cwd, title: row.title }
	expect(await listArchiveChats(roster, [row.cwd], "archive")).toEqual([chat, { ...chat, id: "later" }])
	expect(requests).toEqual([
		{ cwds: [row.cwd], includeChildren: false, limit: 100 },
		{ cwds: [row.cwd], includeChildren: false, limit: 100, cursor: "more" },
	])
	expect(await listArchiveChats(roster, [row.cwd], "restore")).toEqual([{ ...chat, id: "archived" }])
})

test("an invalid cursor cannot trap the archive dialog in a loop", async () => {
	await expect(listArchiveChats(async () => ({ data: [], nextCursor: "same" }), ["/project"], "archive"))
		.rejects.toThrow("chat list changed")
})
