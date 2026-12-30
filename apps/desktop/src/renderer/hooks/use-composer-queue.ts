import type { ItemId } from "@devo-ai/sdk/v2/client"
import { useAtomValue } from "jotai"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { sessionQueueFamily } from "../atoms/queue"
import { createLogger } from "../lib/logger"
import {
	countQueueFileParts,
	queueEntryText,
	type QueueWireEntry,
} from "../lib/queue-helpers"
import { getProjectClient } from "../services/connection-manager"
import type {
	ComposerQueueItem,
	ComposerQueueItemStatus,
} from "../components/chat/composer-status-stack"

const log = createLogger("use-composer-queue")

type QueueAction = "steering" | "removing" | "submitting"

function wireEntryToComposerItem(
	entry: QueueWireEntry,
	action: QueueAction | null,
	error?: string,
): ComposerQueueItem {
	return {
		id: entry.queueItemId,
		origin: entry.origin,
		delivery: entry.delivery,
		deliveryLocked: entry.deliveryLocked,
		text: queueEntryText(entry),
		status: action ?? "queued",
		queuedInputId: entry.queueItemId,
		fileCount: countQueueFileParts(entry) || undefined,
		createdAtMs: entry.enqueuedAt ? Date.parse(entry.enqueuedAt) : undefined,
		error,
		canEdit: !entry.origin && !entry.recoveryRequired && entry.input?.length === 1 && entry.input[0].type === "text",
		recoveryRequired: entry.recoveryRequired,
	}
}

export function useComposerQueue(sessionId: string, directory: string | null) {
	const entries = useAtomValue(sessionQueueFamily(sessionId))
	const [pendingActions, setPendingActions] = useState<Map<string, QueueAction>>(new Map())
	const [actionErrors, setActionErrors] = useState<Map<string, string>>(new Map())
	const pendingIds = useRef(new Set<string>())
	const queueScope = JSON.stringify([directory, sessionId])

	const refreshQueue = useCallback(async () => {
		if (!directory) return
		const client = getProjectClient(directory)
		if (!client?.session?.queue?.list) return
		try {
			await client.session.queue.list({ sessionId: sessionId })
		} catch (err) {
			log.error("queue.list failed", { sessionId }, err)
		}
	}, [directory, sessionId])

	useEffect(() => {
		void refreshQueue()
	}, [refreshQueue])

	const queueItems = useMemo(() => {
		return entries.map((entry) =>
			wireEntryToComposerItem(
				entry,
				pendingActions.get(queueScope + entry.queueItemId) ?? null,
				actionErrors.get(queueScope + entry.queueItemId),
			),
		)
	}, [actionErrors, entries, pendingActions, queueScope])

	// The composer is reused across sessions. Keep action state keyed by the
	// original session so navigation cannot reset in-flight locks or retries.
	const setPending = useCallback((queueItemId: ItemId, action: QueueAction | null) => {
		const key = queueScope + queueItemId
		if (action) pendingIds.current.add(key)
		else pendingIds.current.delete(key)
		setPendingActions((current) => {
			const next = new Map(current)
			if (action) next.set(key, action)
			else next.delete(key)
			return next
		})
	}, [queueScope])

	const setItemError = useCallback((queueItemId: ItemId, message: string | null) => {
		const key = queueScope + queueItemId
		setActionErrors((current) => {
			const next = new Map(current)
			if (message) next.set(key, message)
			else next.delete(key)
			return next
		})
	}, [queueScope])

	// Both edits preserve the identity and FIFO position. Removing and resending
	// would abandon turn recovery and wake a stopped inbox.
	const updateQueueItem = useCallback(async (item: ComposerQueueItem, change: { text: string } | { delivery: "followUp" | "steer" }) => {
		if (!directory || item.origin || item.recoveryRequired || pendingIds.current.has(queueScope + item.id)) return false
		if ("text" in change ? !item.canEdit || !change.text.trim() : item.deliveryLocked) return false
		const client = getProjectClient(directory)
		if (!client?.session?.queue?.update) {
			setItemError(item.id, "Queue editing is unavailable.")
			return false
		}
		setPending(item.id, "text" in change ? "submitting" : "steering")
		setItemError(item.id, null)
		try {
			await client.session.queue.update({
				sessionId,
				queueItemId: item.id,
				...("text" in change ? { parts: [{ type: "text" as const, text: change.text }] } : change),
			})
			return true
		} catch (err) {
			setItemError(item.id, err instanceof Error ? err.message : "Queue update failed")
			void refreshQueue()
			return false
		} finally {
			setPending(item.id, null)
		}
	}, [directory, sessionId, queueScope, refreshQueue, setItemError, setPending])

	const removeQueueItem = useCallback(
		async (item: ComposerQueueItem) => {
			if (pendingIds.current.has(queueScope + item.id)) return
			if (!directory || item.recoveryRequired) return
			const client = getProjectClient(directory)
			if (!client?.session?.queue?.remove) return
			setPending(item.id, "removing")
			setItemError(item.id, null)
			try {
				await client.session.queue.remove({
					sessionId: sessionId,
					queueItemId: item.id,
				})
				return true
			} catch (err) {
				const message = err instanceof Error ? err.message : "Remove failed"
				setItemError(item.id, message)
				log.error("queue.remove failed", { sessionId, queueItemId: item.id }, err)
				return false
			} finally {
				setPending(item.id, null)
			}
		},
		[directory, sessionId, queueScope, setItemError, setPending],
	)

	return {
		queueItems,
		steerQueueItem: (item: ComposerQueueItem) =>
			updateQueueItem(item, { delivery: item.delivery === "steer" ? "followUp" : "steer" }),
		editQueueItem: (item: ComposerQueueItem, text: string) => updateQueueItem(item, { text }),
		removeQueueItem,
	}
}

export function mapQueueItemStatus(status: ComposerQueueItemStatus): QueueAction | null {
	switch (status) {
		case "steering":
			return "steering"
		case "removing":
			return "removing"
		case "submitting":
			return "submitting"
		default:
			return null
	}
}
