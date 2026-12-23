import { assistantOrReasoningText, userMessageText } from "@devo-ai/sdk/v2/native-item"
import { atom } from "jotai"
import { atomFamily } from "jotai-family"
// This dependency-free policy ships with the terminal client as well.
import { nextPrompt } from "../../../../tui/lib/coding-agent/src/core/next-prompt"
import { itemsFamily, type SessionItem } from "./messages"

export const followUpFamily = atomFamily((_sessionId: string) =>
	atom<{ turnId: string; text: string } | null>(null),
)

// Sample the completed turn once. History hydration and streaming updates
// cannot make an old or dismissed prompt reappear.
export const offerFollowUpAtom = atom(null, (get, set, { sessionId, turnId }: {
	sessionId: string
	turnId: string
}) => {
	const items = get(itemsFamily(sessionId))
	let answer: SessionItem | undefined
	let user: SessionItem | undefined
	let edited = false
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i]
		if (item.turnId !== turnId) break
		if (item.item.type === "userMessage") {
			user = item
			break
		}
		if (item.item.type === "assistantMessage") answer ??= item
		if (item.item.type === "fileChange" && item.state === "completed") edited = true
	}
	if (!user || user.item.origin != null || !answer || answer.state !== "completed" || answer.item.error) return
	const request = userMessageText(user).trim()
	const text = nextPrompt(assistantOrReasoningText(answer), edited)
	if (request && text && text !== request) set(followUpFamily(sessionId), { turnId, text })
})
