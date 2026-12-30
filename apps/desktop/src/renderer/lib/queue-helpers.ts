import type { ItemId } from "@devo-ai/sdk/v2/client"
import { userInputText } from "@devo-ai/sdk/v2/skills"
import type { HostMessageOrigin } from "./host-message"

export interface QueueWireEntry {
	origin?: HostMessageOrigin
	delivery?: "followUp" | "steer"
	deliveryLocked?: boolean
	recoveryRequired?: boolean
	queueItemId: ItemId
	position: number
	preview: string
	enqueuedAt?: string
	input?: Array<{ type: string; text?: string; name?: string }>
}

export function queueEntryText(entry: QueueWireEntry): string {
	return userInputText(entry.input ?? []) || entry.preview
}

export function queueRenderPreview(text: string): string {
	return text.split(/\s+/).filter(Boolean).join(" ")
}

export function countQueueFileParts(entry: QueueWireEntry): number {
	return (
		entry.input?.filter((part) => part.type !== "text" && part.type !== "skill").length ?? 0
	)
}
