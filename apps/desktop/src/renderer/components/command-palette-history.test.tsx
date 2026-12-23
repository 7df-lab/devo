import { afterEach, expect, mock, test } from "bun:test"
import { Window } from "happy-dom"
import { Provider } from "jotai"
import { act, type ReactNode } from "react"
import type { Root } from "react-dom/client"
import { itemsFamily } from "../atoms/messages"
import { redoTargetFamily, sessionFamily } from "../atoms/sessions"
import { appStore } from "../atoms/store"
import type { Agent } from "../lib/types"

const dom = new Window({ url: "http://localhost" })
Object.assign(globalThis, {
	window: dom,
	document: dom.document,
	navigator: dom.navigator,
	localStorage: dom.localStorage,
	Node: dom.Node,
	Element: dom.Element,
	HTMLElement: dom.HTMLElement,
	IS_REACT_ACT_ENVIRONMENT: true,
})
const wrap = ({ children }: { children?: ReactNode }) => <div>{children}</div>
mock.module("@devo/ui/components/command", () => ({
	CommandDialog: wrap,
	CommandEmpty: wrap,
	CommandGroup: wrap,
	CommandList: wrap,
	CommandSeparator: () => null,
	CommandShortcut: ({ children }: { children: ReactNode }) => <kbd>{children}</kbd>,
	CommandInput: () => <input />,
	CommandItem: ({
		children,
		disabled,
		title,
		onSelect,
	}: {
		children: ReactNode
		disabled?: boolean
		title?: string
		onSelect?: () => void
	}) => (
		<button type="button" disabled={disabled} title={title} onClick={onSelect}>
			{children}
		</button>
	),
}))
const navigate = mock(async (_target: unknown) => {})
mock.module("@tanstack/react-router", () => ({
	useNavigate: () => navigate,
	useParams: () => ({ sessionId: "session", projectSlug: "project" }),
}))
mock.module("../hooks/use-agents", () => ({ useProjectList: () => [] }))
mock.module("../hooks/use-devo-data", () => ({ useServerCommands: () => [] }))
mock.module("../hooks/use-theme", () => ({
	useAvailableThemes: () => [],
	useCurrentTheme: () => ({ id: "default" }),
	useColorScheme: () => "system",
	useSetTheme: () => () => {},
	useSetColorScheme: () => () => {},
}))
const rpc = mock(() => {})
const fork = mock(async (_params: unknown) => ({ data: { id: "fork" } }))
const summarize = mock(async (_params: unknown) => {})
mock.module("../services/connection-manager", () => ({
	getProjectClient: () => ({ session: { fork, summarize, revert: rpc, unrevert: rpc, abort: rpc } }),
	getBaseClient: () => null,
	reloadConfig: async () => {},
}))
const { draftsAtom } = await import("../atoms/preferences")
const { CommandPalette } = await import("./command-palette")
const { createRoot } = await import("react-dom/client")
let root: Root | undefined
const closed = mock(() => {})
const agent: Agent = {
	id: "session",
	sessionId: "session",
	name: "Session",
	status: "idle",
	environment: "local",
	project: "Project",
	projectSlug: "project",
	directory: "/fixture",
	projectDirectory: "/fixture",
	branch: "main",
	duration: "now",
	createdAt: 1,
	lastActiveAt: 1,
	activities: [],
	permissions: [],
	questions: [],
}
async function render(agents: Agent[]) {
	const mount = document.createElement("div")
	document.body.append(mount)
	root = createRoot(mount)
	await act(async () =>
		root?.render(
			<Provider store={appStore}>
				<CommandPalette open onOpenChange={closed} agents={agents} />
			</Provider>,
		),
	)
	return mount
}
afterEach(async () => {
	await act(async () => root?.unmount())
	root = undefined
	document.body.replaceChildren()
	appStore.set(itemsFamily("session"), [])
	appStore.set(sessionFamily("session"), null)
	appStore.set(sessionFamily("fork"), null)
	appStore.set(redoTargetFamily("fork"), null)
	appStore.set(redoTargetFamily("session"), null)
	fork.mockClear()
	summarize.mockClear()
	navigate.mockClear()
	rpc.mockClear()
	closed.mockClear()
})
test("palette forks before the latest user turn, drafts its text and compacts the active session", async () => {
	appStore.set(sessionFamily("session"), {
		session: { id: "session" },
		status: { type: "idle" },
		directory: "/fixture",
		permissions: [],
		questions: [],
	})
	appStore.set(itemsFamily("session"), [
		{
			id: "item",
			sessionId: "session",
			turnId: "turn",
			seq: 1,
			revision: 0,
			createdAt: "2026-11-09T00:00:00Z",
			updatedAt: "2026-11-09T00:00:00Z",
			state: "completed",
			item: { type: "userMessage", content: [{ type: "text", text: "Original" }] },
		},
	])
	const mount = await render([agent])
	const buttons = [...mount.querySelectorAll("button")]
	const undo = buttons.find(row => row.textContent?.startsWith("Undo Last Turn"))!
	expect(undo.disabled).toBe(false)
	expect(undo.textContent).toContain("files unchanged")
	await act(async () => undo.click())
	expect(fork.mock.calls).toEqual([[{ sessionId: "session", atTurnId: "turn", cut: "before" }]])
	expect(navigate.mock.calls).toEqual([[{
		to: "/project/$projectSlug/session/$sessionId",
		params: { projectSlug: "project", sessionId: "fork" },
	}]])
	expect(appStore.get(draftsAtom).fork).toBe("Original")
	expect(appStore.get(redoTargetFamily("fork"))).toBe("session")
	await act(async () => buttons.find(row => row.textContent === "Compact Conversation")!.click())
	expect(summarize.mock.calls).toEqual([[{ sessionId: "session" }]])
	expect(rpc).not.toHaveBeenCalled()
})
test("redo opens the source without modifying either session", async () => {
	appStore.set(sessionFamily("session"), {
		session: { id: "session" }, status: { type: "idle" },
		directory: "/fixture", permissions: [], questions: [],
	})
	appStore.set(redoTargetFamily("session"), "original")
	const mount = await render([agent])
	await act(async () => [...mount.querySelectorAll("button")].find(row => row.textContent?.startsWith("Redo"))!.click())
	expect(navigate.mock.calls).toEqual([[{
		to: "/project/$projectSlug/session/$sessionId",
		params: { projectSlug: "project", sessionId: "original" },
	}]])
	expect([...rpc.mock.calls, ...fork.mock.calls]).toEqual([])
})
test("palette does not show session-history entries without an active session", async () => {
	const mount = await render([])
	expect(mount.textContent).not.toContain("Undo Last Turn")
	expect(mount.textContent).not.toContain("Redo")
})
