import { afterAll, expect, mock, test } from "bun:test"
import { Window } from "happy-dom"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { ComposerStatusStack, type ComposerQueueItem } from "./composer-status-stack"

const dom = new Window({ url: "http://localhost" })
const original = Object.getOwnPropertyDescriptors(globalThis)
Object.assign(globalThis, {
	window: dom, document: dom.document, navigator: dom.navigator,
	IS_REACT_ACT_ENVIRONMENT: true,
})
afterAll(() => {
	for (const key of ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"]) {
		if (original[key]) Object.defineProperty(globalThis, key, original[key])
		else Reflect.deleteProperty(globalThis, key)
	}
	void dom.happyDOM.close()
})

test("an inline edit stays attached to its identity when the previous row drains", async () => {
	const container = dom.document.createElement("div")
	const root = createRoot(container as unknown as HTMLElement)
	const onEdit = mock(async (_item: ComposerQueueItem, _text: string) => false)
	const items: ComposerQueueItem[] = ["A", "B", "C", "D"].map((id) => ({ id, text: id, status: "queued" }))
	const render = async (queueItems: ComposerQueueItem[]) => {
		await act(async () => { root.render(<ComposerStatusStack queueItems={queueItems} onEditQueueItem={onEdit} />) })
	}
	try {
		await render(items)
		await act(async () => { container.querySelectorAll("button[aria-label='Edit queued message']")[1].dispatchEvent(new dom.Event("click", { bubbles: true })) })
		await render(items.slice(1))
		const save = () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Save")!.click()
		await act(async () => { save() })
		expect(container.querySelector("textarea")?.value).toBe("B")
		onEdit.mockResolvedValueOnce(true)
		await act(async () => { save() })
		expect(onEdit.mock.calls).toEqual([[items[1], "B"], [items[1], "B"]])
		expect(container.querySelector("textarea")).toBeNull()
	} finally {
		await act(async () => { root.unmount() })
	}
})
