import { expect, mock, test } from "bun:test"
import { QueryClientProvider } from "@tanstack/react-query"
import { Window } from "happy-dom"
import { createStore, Provider } from "jotai"
import { act } from "react"
import { serverConnectedAtom } from "../atoms/connection"
import { queryClient } from "../lib/query-client"

const dom = new Window({ url: "http://localhost" })
Object.assign(globalThis, {
	window: dom,
	document: dom.document,
	navigator: dom.navigator,
	IS_REACT_ACT_ENVIRONMENT: true,
})
const refreshCatalog = mock(async ({ policy }: { policy: string }) => ({
	data: policy === "force"
		? { status: "updated" }
		: { status: "failed", message: "The public catalog could not be updated" },
}))
const invalidateConfigOptionCaches = mock(() => {})
const list = mock(async () => ({ data: { models: [{ slug: "codex/new" }] } }))
mock.module("../services/connection-manager", () => ({
	getBaseClient: () => ({
		model: { list, refreshCatalog },
		credential: { list: async () => ({ data: { credentials: [] } }) },
	}),
	invalidateConfigOptionCaches,
}))
const { createRoot } = await import("react-dom/client")
const { useModelDirectory } = await import("./use-model-directory")

test("a partial refresh publishes models, invalidates availability and permits retry", async () => {
	let resolveOldRead!: () => void
	list.mockImplementationOnce(() => new Promise((resolve) => {
		resolveOldRead = () => resolve({ data: { models: [{ slug: "codex/old" }] } })
	}))
	let resolveNewRead!: () => void
	list.mockImplementationOnce(() => new Promise((resolve) => {
		resolveNewRead = () => resolve({ data: { models: [{ slug: "codex/new" }] } })
	}))
	const store = createStore()
	store.set(serverConnectedAtom, true)
	const keys = [["providers", "project"], ["providerCatalog"]]
	for (const key of keys) queryClient.setQueryData(key, {})
	let directory!: ReturnType<typeof useModelDirectory>
	function Picker() {
		directory = useModelDirectory()
		return null
	}
	const root = createRoot(document.createElement("div"))
	const flush = () => act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	try {
		await act(async () => root.render(
			<Provider store={store}>
				<QueryClientProvider client={queryClient}>
					<Picker />
				</QueryClientProvider>
			</Provider>,
		))
		await act(async () => directory.refreshCatalog("ifStale"))
		await act(async () => resolveOldRead())
		await flush()
		expect(directory.refreshing).toBe(true)
		await act(async () => resolveNewRead())
		await flush()
		expect({
			error: directory.error,
			slugs: directory.data?.models.map((model) => model.slug),
			invalidated: keys.map((key) => queryClient.getQueryState(key)?.isInvalidated),
			reads: list.mock.calls.length,
			cacheClears: invalidateConfigOptionCaches.mock.calls.length,
		}).toEqual({
			error: "The public catalog could not be updated",
			slugs: ["codex/new"],
			invalidated: [true, true],
			reads: 2,
			cacheClears: 1,
		})
		await act(async () => directory.refreshCatalog("force"))
		await flush()
		expect(directory.error).toBeNull()
		expect(list).toHaveBeenCalledTimes(3)
		expect(refreshCatalog.mock.calls).toEqual([[{ policy: "ifStale" }], [{ policy: "force" }]])
	} finally {
		await act(async () => root.unmount())
		queryClient.clear()
	}
})
