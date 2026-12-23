import { afterEach, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { act } from "react"
import type { Root } from "react-dom/client"
import { Provider, createStore } from "jotai"
import { followUpFamily, offerFollowUpAtom } from "../../atoms/follow-up"
import { itemsFamily } from "../../atoms/messages"

const dom = new Window({ url: "http://localhost" })
Object.assign(globalThis, {
	window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node,
	Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement,
	HTMLTextAreaElement: dom.HTMLTextAreaElement, IS_REACT_ACT_ENVIRONMENT: true,
})
const { createRoot } = await import("react-dom/client")
const { PromptInput, PromptInputProvider, PromptInputTextarea, usePromptInputController } =
	await import("@devo/ui/components/ai-elements/prompt-input")
const { ComposerFollowUp } = await import("./composer-follow-up")

let root: Root
let mount: HTMLDivElement
let editor: ReturnType<typeof usePromptInputController>["textInput"]
let attachments: ReturnType<typeof usePromptInputController>["attachments"]
const sessionId = "session"
const turnId = "turn"
const sample = { sessionId, turnId, createdAt: "", updatedAt: "", revision: 1, state: "completed" }
const user = { ...sample, id: "u", seq: 1, item: { type: "userMessage", content: [{ type: "text", text: "Fix a bug" }] } }
const answer = { ...sample, id: "a", seq: 2, item: { type: "assistantMessage", text: "Fixed the bug. Tests not run." } }
function Input() {
	const controller = usePromptInputController()
	editor = controller.textInput
	attachments = controller.attachments
	return <PromptInputTextarea data-prompt-input />
}

async function setup(onSubmit: () => Promise<void>, initialInput = "") {
	const store = createStore()
	mount = document.createElement("div")
	document.body.append(mount)
	root = createRoot(mount)
	await act(async () => root.render(
		<Provider store={store}>
			<PromptInputProvider initialInput={initialInput}>
				<PromptInput onSubmit={onSubmit}>
					<ComposerFollowUp available sessionId={sessionId} />
					<Input />
				</PromptInput>
			</PromptInputProvider>
		</Provider>,
	))
	return store
}

afterEach(async () => {
	await act(async () => root.unmount())
	mount.remove()
})

test("only a matching completed user turn can offer a draft, acceptance never submits", async () => {
	let submissions = 0
	const store = await setup(async () => { submissions++ })
	const offer = () => store.set(offerFollowUpAtom, { sessionId, turnId })
	const button = () => mount.querySelector<HTMLButtonElement>("button[title]")
	for (const items of [
		[user, { ...answer, state: "running" }],
		[user, { ...answer, turnId: "different" }],
		[{ ...user, item: { ...user.item, origin: { source: "agent" } } }, answer],
	]) {
		store.set(itemsFamily(sessionId), items)
		await act(async () => offer())
		expect(button()).toBeNull()
	}
	store.set(itemsFamily(sessionId), [user, answer])
	expect(button()).toBeNull()
	await act(async () => offer())
	expect(button()?.title).toBe("Run the relevant tests and report any failures")
	await act(async () => button()?.click())
	expect([editor.value, submissions, button(), store.get(followUpFamily(sessionId))])
		.toEqual(["Run the relevant tests and report any failures", 0, null, null])
})

test("dismissal and a pre-existing draft suppress the offer", async () => {
	const store = await setup(async () => {}, "My draft")
	store.set(itemsFamily(sessionId), [user, answer])
	await act(async () => store.set(offerFollowUpAtom, { sessionId, turnId }))
	expect([editor.value, mount.querySelector("button")]).toEqual(["My draft", null])
	await act(async () => editor.clear())
	expect(mount.querySelector("button")).toBeNull()
	await act(async () => store.set(offerFollowUpAtom, { sessionId, turnId }))
	const close = mount.querySelector<HTMLButtonElement>('button[aria-label="Dismiss suggestion"]')
	expect(close).not.toBeNull()
	await act(async () => close?.click())
	expect([editor.value, mount.querySelector("button")]).toEqual(["", null])
})

test("rejected sends and edits made during a slow send keep the current text", async () => {
	let reject = true
	let finish!: () => void
	await setup(async () => {
		if (reject) throw new Error("Offline")
		await new Promise<void>(resolve => { finish = resolve })
	}, "Original request")
	const submit = () => mount.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))
	await act(async () => { submit() })
	expect(editor.value).toBe("Original request")
	reject = false
	await act(async () => { submit() })
	await act(async () => editor.setInput("New draft"))
	await act(async () => finish())
	expect(editor.value).toBe("New draft")
	await act(async () => { submit() })
	await act(async () => finish())
	expect(editor.value).toBe("")
})

test("repeated submits dispatch once and retain later attachments", async () => {
	let sends = 0
	let finish!: () => void
	const pending = new Promise<void>(resolve => { finish = resolve })
	await setup(async () => {
		sends++
		await pending
	}, "Check the report")
	const submit = () => mount.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))
	await act(async () => {
		submit()
		submit()
	})
	await act(async () => attachments.add([new File(["next"], "next.pdf", { type: "application/pdf" })]))
	await act(async () => { finish() })
	expect([sends, editor.value, attachments.files.map(file => file.filename)]).toEqual([1, "", ["next.pdf"]])
})
