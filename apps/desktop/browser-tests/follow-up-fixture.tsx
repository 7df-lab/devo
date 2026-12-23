import { useSetAtom } from "jotai"
import { useState } from "react"
import {
	PromptInput, PromptInputFooter, PromptInputProvider, PromptInputTextarea, usePromptInputController,
} from "@devo/ui/components/ai-elements/prompt-input"
import { offerFollowUpAtom } from "../src/renderer/atoms/follow-up"
import { itemsFamily } from "../src/renderer/atoms/messages"
import { ComposerFollowUp } from "../src/renderer/components/chat/composer-follow-up"

function Attachments() {
	const { attachments } = usePromptInputController()
	return <output aria-label="Attached">{attachments.files.map(file => file.filename).join(", ")}</output>
}

export function FollowUpFixture() {
	const sessionId = "current"
	const turnId = "task"
	const setItems = useSetAtom(itemsFamily(sessionId))
	const offer = useSetAtom(offerFollowUpAtom)
	const [pending, setPending] = useState<{ finish: () => void }>()
	const [sends, setSends] = useState(0)
	const [question, setQuestion] = useState(false)
	function complete() {
		const item = { sessionId, turnId, createdAt: "", updatedAt: "", revision: 1, state: "completed" }
		setItems([
			{ ...item, id: "u", seq: 1, item: { type: "userMessage", content: [{ type: "text", text: "Fix a bug" }] } },
			{ ...item, id: "a", seq: 2, item: { type: "assistantMessage", text: "Fixed the bug. No tests were run." } },
		])
		offer({ sessionId, turnId })
	}
	return (
		<main className="space-y-4 p-3">
			<button onClick={complete}>Complete turn</button>
			<PromptInputProvider>
				{question ? <span>Approval needed</span> : (
					<PromptInput className="devo-composer" multiple onSubmit={async () => {
						setSends(count => count + 1)
						await new Promise<void>(finish => setPending({ finish }))
					}}>
						<ComposerFollowUp sessionId={sessionId} available />
						<Attachments />
						<PromptInputTextarea data-prompt-input />
						<PromptInputFooter><button type="submit">Send</button></PromptInputFooter>
					</PromptInput>
				)}
			</PromptInputProvider>
			<button onClick={() => setQuestion(value => !value)}>Toggle approval</button>
			<output aria-label="Sent">{sends}</output>
			<button onClick={pending?.finish}>Confirm send</button>
		</main>
	)
}
