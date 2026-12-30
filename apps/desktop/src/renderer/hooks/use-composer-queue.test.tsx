import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Window } from "happy-dom"
import { createStore, Provider } from "jotai"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { sessionActiveTurnFamily, sessionQueueFamily } from "../atoms/queue"
import { ComposerStatusStack } from "../components/chat/composer-status-stack"
import type { QueueWireEntry } from "../lib/queue-helpers"

const dom = new Window({ url: "http://localhost" })
const original = Object.getOwnPropertyDescriptors(globalThis)
Object.assign(globalThis, {
	window: dom,
	document: dom.document,
	navigator: dom.navigator,
	IS_REACT_ACT_ENVIRONMENT: true,
})
const list = mock(async (_params: unknown) => ({ data: { entries: [] } }))
const update = mock(async (_params: unknown) => ({}))
const remove = mock(async (_params: unknown) => ({}))
mock.module("../services/connection-manager", () => ({
	getProjectClient: () => ({ session: { queue: { list, update, remove } } }),
}))
const { useComposerQueue } = await import("./use-composer-queue")
let queue: ReturnType<typeof useComposerQueue>
let root: Root
let container: HTMLElement
let store: ReturnType<typeof createStore>
function Harness({ sessionId }: { sessionId: string }) {
	queue = useComposerQueue(sessionId, "/repo")
	return <ComposerStatusStack queueItems={queue.queueItems} onRemoveQueueItem={queue.removeQueueItem} onEditQueueItem={queue.editQueueItem} onSteerQueueItem={queue.steerQueueItem} />
}
const entries: QueueWireEntry[] = ["first", "second", "third"].map((text, index) => ({
	queueItemId: `queue-${index + 1}`,
	position: index + 1,
	preview: text,
	input: [{ type: "text", text }],
}))
async function mount(input = entries) {
	store = createStore()
	store.set(sessionActiveTurnFamily("session-1"), "turn-1")
	store.set(sessionQueueFamily("session-1"), input)
	store.set(sessionQueueFamily("session-2"), input)
	container = dom.document.createElement("div") as unknown as HTMLElement
	root = createRoot(container)
	await navigate("session-1")
}
async function navigate(sessionId: string) {
	await act(async () => {
		root.render(<Provider store={store}><Harness sessionId={sessionId} /></Provider>)
	})
}
beforeEach(() => {
	for (const fn of [list, update, remove]) fn.mockClear()
	update.mockImplementation(async () => ({}))
	remove.mockImplementation(async () => ({}))
})
afterEach(async () => { await act(async () => { root?.unmount() }) })
afterAll(() => {
	mock.restore()
	for (const key of ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"]) {
		if (original[key]) Object.defineProperty(globalThis, key, original[key])
		else Reflect.deleteProperty(globalThis, key)
	}
	void dom.happyDOM.close()
})

describe("composer queue actions", () => {
	test("edits text in place while stopped and never removes or resends it", async () => {
		await mount()
		await act(async () => { store.set(sessionActiveTurnFamily("session-1"), null) })
		await act(async () => { expect(await queue.editQueueItem(queue.queueItems[0], "fixed")).toBe(true) })
		expect(update.mock.calls).toEqual([[{
			sessionId: "session-1", queueItemId: "queue-1", parts: [{ type: "text", text: "fixed" }],
		}]])
		expect(remove.mock.calls).toEqual([])
	})

	test("steers by queue identity rather than the lossy text preview", async () => {
		await mount([{ ...entries[0], input: [{ type: "image" }, { type: "skill" }] }])
		await act(async () => { await queue.steerQueueItem(queue.queueItems[0]) })
		expect([update.mock.calls, remove.mock.calls]).toEqual([
			[[{ sessionId: "session-1", queueItemId: "queue-1", delivery: "steer" }]],
			[],
		])
	})

	test("can switch back to follow-up without promoting a locked command", async () => {
		await mount([{ ...entries[0], delivery: "steer" }, { ...entries[1], deliveryLocked: true }])
		await act(async () => {
			await queue.steerQueueItem(queue.queueItems[0])
			await queue.steerQueueItem(queue.queueItems[1])
		})
		expect(update.mock.calls).toEqual([[{
			sessionId: "session-1", queueItemId: "queue-1", delivery: "followUp",
		}]])
	})

	test("keeps non-text inputs in the queue when text-only editing is requested", async () => {
		await mount([{ ...entries[0], input: [{ type: "skill" }] }])
		let result: boolean | undefined
		await act(async () => { result = await queue.editQueueItem(queue.queueItems[0], "new") })
		expect([queue.queueItems[0].canEdit, result, remove.mock.calls]).toEqual([false, false, []])
	})

	test("locks repeated clicks and retries the same identity after an uncertain response", async () => {
		await mount()
		let fail!: () => void
		update.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("Response lost")) }))
		const item = queue.queueItems[0]
		await act(async () => {
			const pending = queue.steerQueueItem(item)
			await queue.steerQueueItem(item)
			fail()
			await pending
		})
		expect(update.mock.calls.length).toBe(1)
		expect(queue.queueItems[0].error).toBe("Response lost")
		await act(async () => { await queue.steerQueueItem(queue.queueItems[0]) })
		expect(update.mock.calls[1]).toEqual(update.mock.calls[0])
		expect(remove.mock.calls).toEqual([])
	})

	test("scopes late failures to the original session across navigation", async () => {
		await mount()
		let fail!: () => void
		update.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("Offline")) }))
		let pending!: Promise<boolean>
		await act(async () => { pending = queue.steerQueueItem(queue.queueItems[0]) })
		await navigate("session-2")
		expect(queue.queueItems[0].status).toBe("queued")
		await act(async () => { fail(); await pending })
		expect(queue.queueItems[0].error).toBeUndefined()
		await navigate("session-1")
		expect(queue.queueItems[0].error).toBe("Offline")
	})

	test("held entries cannot be edited, steered, deleted or automatically retried", async () => {
		await mount([{ ...entries[0], recoveryRequired: true }])
		const item = queue.queueItems[0]
		await act(async () => {
			await queue.steerQueueItem(item)
			expect(await queue.editQueueItem(item, "new")).toBe(false)
			await queue.removeQueueItem(item)
		})
		expect([remove.mock.calls, update.mock.calls]).toEqual([[], []])
		expect(container.textContent).toContain("Prior effects may have occurred")
		expect(container.textContent).not.toContain("Retry")
	})

	test("remount retries the same queue identity without removal", async () => {
		await mount()
		await act(async () => { await queue.steerQueueItem(queue.queueItems[0]); root.unmount() })
		await mount()
		await act(async () => { await queue.steerQueueItem(queue.queueItems[0]) })
		expect(update.mock.calls[1]).toEqual(update.mock.calls[0])
		expect(remove.mock.calls).toEqual([])
	})

	test("reports removal failure without rejecting a fire-and-forget click or restoring a draft", async () => {
		await mount()
		remove.mockImplementation(async () => { throw new Error("Offline") })
		let removed: boolean | undefined
		await act(async () => { removed = await queue.removeQueueItem(queue.queueItems[0]) })
		expect([removed, queue.queueItems[0].error]).toEqual([false, "Offline"])
	})

	test("reports failed editing and refreshes authoritative order", async () => {
		await mount()
		update.mockImplementationOnce(async () => { throw new Error("Edit unavailable") })
		await act(async () => { await queue.editQueueItem(queue.queueItems[0], "new") })
		expect([queue.queueItems[0].error, queue.queueItems[0].status, list.mock.calls.length]).toEqual([
			"Edit unavailable", "queued", 2,
		])
	})
})


test("host queue entries retain origin and cannot be edited or steered as human input", async () => {
 const origin = { eventId: "host-event", source: "agent" as const, sender: "child", delivery: "followUp" as const }
 await mount([{ ...entries[0]!, origin }])
 expect(queue.queueItems[0]!.origin).toEqual(origin)
 await act(async () => {
  await queue.steerQueueItem(queue.queueItems[0]!)
  expect(await queue.editQueueItem(queue.queueItems[0]!, "new")).toBe(false)
 })
 expect(update).not.toHaveBeenCalled()
 expect(remove).not.toHaveBeenCalled()
})
