import { isUserMessageItem, userMessageText, SESSION_HISTORY_UNAVAILABLE } from "@devo-ai/sdk/v2/client"
import { useAtomValue, useStore } from "jotai"
import { useCallback, useMemo } from "react"
import { toast } from "sonner"
import { itemsFamily } from "../atoms/messages"
import { setDraftAtom } from "../atoms/preferences"
import { sessionActiveTurnFamily, sessionQueueFamily } from "../atoms/queue"
import { redoTargetFamily, sessionActionPendingFamily, sessionFamily, upsertSessionAtom } from "../atoms/sessions"
import type { Session } from "../lib/types"
import { getProjectClient } from "../services/connection-manager"
import { useServerCommands } from "./use-devo-data"

// ============================================================
// Types
// ============================================================

export interface AppCommand {
	name: string
	label: string
	description: string
	enabled: boolean
	shortcut?: string
	execute: () => Promise<void>
	source: "client" | "server"
}

// ============================================================
// useSessionRevert — undo/redo logic
// ============================================================

export interface UseSessionRevertResult {
	isReverted: boolean
	revertInfo: Session["revert"] | undefined
	canUndo: boolean
	canRedo: boolean
	undo: () => Promise<string | undefined>
	redo: () => Promise<void>
}

/** Undo branches the transcript only. The original session and workspace stay intact. */
export function useSessionRevert(
	directory: string | null,
	sessionId: string | null,
	openSession?: (id: string) => void | Promise<void>,
): UseSessionRevertResult {
	const store = useStore()
	const id = sessionId ?? ""
	const items = useAtomValue(itemsFamily(id))
	const entry = useAtomValue(sessionFamily(id))
	const queued = useAtomValue(sessionQueueFamily(id))
	const active = useAtomValue(sessionActiveTurnFamily(id))
	const pending = useAtomValue(sessionActionPendingFamily(id))
	const original = useAtomValue(redoTargetFamily(id))
	const last = useMemo(() => {
		for (let i = items.length - 1; i >= 0; i--) {
			const item = items[i]
			if (isUserMessageItem(item) && item.item.entry !== "steer") return item
		}
	}, [items])
	const idle = !!(directory && sessionId && openSession && entry?.status.type === "idle"
		&& !entry.permissions.length && !entry.questions.length && !queued.length && !active && !pending)
	const canUndo = idle && !!last?.turnId && last.item.origin == null && !last.id.startsWith("optimistic-")
	const canRedo = idle && !!original

	const undo = useCallback(async () => {
		if (!openSession) throw new Error(SESSION_HISTORY_UNAVAILABLE)
		if (!directory || !last?.turnId || !canUndo || store.get(sessionActionPendingFamily(id))) return
		store.set(sessionActionPendingFamily(id), true)
		try {
			const client = getProjectClient(directory)
			if (!client) throw new Error("Runtime disconnected")
			const { data } = await client.session.fork({ sessionId: id, atTurnId: last.turnId, cut: "before" })
			const text = userMessageText(last)
			store.set(upsertSessionAtom, { session: data, directory })
			store.set(redoTargetFamily(data.id), id)
			store.set(setDraftAtom, { key: data.id, text })
			await openSession(data.id)
			return text
		} catch (error) {
			toast.error("Could not open a conversation branch", { description: String(error) })
		} finally {
			store.set(sessionActionPendingFamily(id), false)
		}
	}, [canUndo, directory, id, last, openSession, store])

	const redo = useCallback(async () => {
		if (!openSession) throw new Error(SESSION_HISTORY_UNAVAILABLE)
		if (!original || !canRedo || store.get(sessionActionPendingFamily(id))) return
		store.set(sessionActionPendingFamily(id), true)
		try {
			await openSession(original)
		} catch (error) {
			toast.error("Could not return to the original conversation", { description: String(error) })
		} finally {
			store.set(sessionActionPendingFamily(id), false)
		}
	}, [canRedo, id, openSession, original, store])

	return { isReverted: !!original, revertInfo: undefined, canUndo, canRedo, undo, redo }
}

// ============================================================
// useCommands — unified command registry
// ============================================================

export function useCommands(
	directory: string | null,
	sessionId: string | null,
	options?: {
		onUndoTextRestore?: (text: string) => void
	},
): AppCommand[] {
	const { canUndo, canRedo, undo, redo } = useSessionRevert(directory, sessionId)
	const serverCommands = useServerCommands(directory)
	const entry = useAtomValue(sessionFamily(sessionId ?? ""))
	const sessionStatus = entry?.status
	const isIdle = sessionStatus?.type === "idle" || !sessionStatus

	const clientCommands = useMemo<AppCommand[]>(() => {
		const cmds: AppCommand[] = []

		cmds.push({
			name: "undo",
			label: "Undo",
			description: SESSION_HISTORY_UNAVAILABLE,
			enabled: canUndo,
			source: "client",
			execute: async () => {
				const text = await undo()
				if (text && options?.onUndoTextRestore) {
					options.onUndoTextRestore(text)
				}
			},
		})

		cmds.push({
			name: "redo",
			label: "Redo",
			description: SESSION_HISTORY_UNAVAILABLE,
			enabled: canRedo,
			source: "client",
			execute: async () => {
				await redo()
			},
		})

		cmds.push({
			name: "compact",
			label: "Compact",
			description: "Summarize the conversation to save context",
			enabled: !!directory && !!sessionId && isIdle,
			source: "client",
			execute: async () => {
				if (!directory || !sessionId) return
				const client = getProjectClient(directory)
				if (!client) return
				await client.session.summarize({ sessionId: sessionId })
			},
		})

		return cmds
	}, [
		canUndo,
		canRedo,
		undo,
		redo,
		directory,
		sessionId,
		isIdle,
		options?.onUndoTextRestore,
		options,
	])

	const allCommands = useMemo<AppCommand[]>(() => {
		const serverCmds: AppCommand[] = serverCommands.map((cmd) => ({
			name: cmd.name,
			label: cmd.name.charAt(0).toUpperCase() + cmd.name.slice(1),
			description: cmd.description ?? `Run /${cmd.name}`,
			enabled: !!directory && !!sessionId && isIdle,
			source: "server" as const,
			execute: async () => {
				if (!directory || !sessionId) return
				const client = getProjectClient(directory)
				if (!client) return
				await client.session.command({
					sessionId: sessionId,
					command: cmd.name,
					arguments: "",
				})
			},
		}))
		return [...clientCommands, ...serverCmds]
	}, [clientCommands, serverCommands, directory, sessionId, isIdle])

	return allCommands
}
