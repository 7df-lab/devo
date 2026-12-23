import { atom } from "jotai"
import { appStore } from "../src/renderer/atoms/store"

export const archivedIds = atom<string[]>([])
export const chats = ["First", "Second", "Running"].map((id, index) => ({
	id, sessionId: id, name: id, title: id, cwd: "/repo", directory: "/repo", projectDirectory: "/repo",
	projectSlug: "project", createdAt: 10 - index, lastActiveAt: 10 - index,
	status: id === "Running" ? "running" : "idle", permissions: [], questions: [],
}))
let refuse = location.search.includes("partial")
const client = {
	session: {
		roster: async () => ({ data: chats.map(chat => ({
			...chat, flags: [], archived: appStore.get(archivedIds).includes(chat.id),
		})) }),
		setArchived: async ({ sessionId, archived }: { sessionId: string; archived: boolean }) => {
			if (refuse && sessionId === "Second") {
				refuse = false
				throw new Error("Chat locked")
			}
			appStore.set(archivedIds, current => archived ? [...current, sessionId] : current.filter(id => id !== sessionId))
		},
	},
	worktree: {
		create: async ({ worktreeCreateInput: { name } }: { worktreeCreateInput: { name: string } }) =>
			({ data: { directory: `/trees/${name}`, branch: `devo/${name}` } }),
	},
}
export const getBaseClient = () => client
export const getProjectClient = () => client
export const loadProjectSessions = async () => {}
export const loadMoreProjectSessions = async () => {}
