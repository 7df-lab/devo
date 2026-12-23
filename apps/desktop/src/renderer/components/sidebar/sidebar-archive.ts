import type { SessionRosterPage, SessionRosterParams } from "@devo-ai/sdk/v2/client"
import { directoriesMatch } from "../../lib/directory-path"

export type ArchiveChat = Pick<SessionRosterPage["data"][number], "id" | "title" | "cwd">
export type ArchiveRosterPage = {
	data: (ArchiveChat & Pick<SessionRosterPage["data"][number],
		"parent" | "ephemeral" | "status" | "archived" | "flags" | "activeTurnId" | "queuedCount">)[]
	nextCursor?: string | null
}

/** Freeze a complete snapshot before confirmation. Never pass an empty cwd filter, which means every project. */
export async function listArchiveChats(
	roster: (params: SessionRosterParams) => Promise<ArchiveRosterPage>,
	directories: string[],
	view: "archive" | "restore",
): Promise<ArchiveChat[]> {
	const cwds = [...new Set(directories.filter(Boolean))]
	if (!cwds.length) return []
	const chats = new Map<string, ArchiveChat>()
	const cursors = new Set<string>()
	let cursor: string | undefined
	do {
		const page = await roster({ cwds, includeChildren: false, limit: 100, ...(cursor && { cursor }) })
		for (const chat of page.data) {
			if (chat.parent || chat.ephemeral || !cwds.some(dir => directoriesMatch(dir, chat.cwd))) continue
			if (view === "restore" ? !chat.archived : chat.archived || chat.status !== "idle" ||
				chat.activeTurnId || chat.queuedCount || chat.flags.length) continue
			chats.set(chat.id, { id: chat.id, title: chat.title, cwd: chat.cwd })
		}
		cursor = page.nextCursor ?? undefined
		if (cursor && cursors.has(cursor)) throw new Error("The chat list changed. Reopen it and try again.")
		if (cursor) cursors.add(cursor)
	} while (cursor)
	return [...chats.values()]
}
