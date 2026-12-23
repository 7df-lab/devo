/**
 * Native transcript activity plus cumulative provider metering.
 */
import { atom } from "jotai"
import { atomFamily } from "jotai-family"
import { isUserMessageItem, nativeItemType, type SessionUsageSummary } from "@devo-ai/sdk/v2/client"
import {
	completedWorkSummary,
	computeLatestTurnTimerSplit,
	formatPercentage,
	formatTokens,
	formatWorkDuration,
	type SessionMetricsExtended,
} from "../../lib/session-metrics"
import { getToolCategory, type ToolCategory } from "../../components/chat/tool-category"
import { nowAtom } from "../chat"
import { sessionActiveTurnFamily } from "../queue"
import { sessionFamily } from "../sessions"
import { groupIntoTurns, mergeSessionItems } from "./session-chat"
import { itemsFamily } from "../messages"
import { sessionNativeFamily } from "../session-native"

export interface SessionMetricsValue {
	raw: SessionMetricsExtended
	usage?: SessionUsageSummary
	workTime: string
	cost: string
	tokens: string
	workTimeMs: number | null
	completedWorkTimeMs: number | null
	activeStartMs: number | null
	costRaw: number | null
	tokensRaw: number | null
	exchangeCount: number
	userMessageCount: number
	assistantMessageCount: number
	cacheEfficiency: number | null
	cacheEfficiencyFormatted: string
	errorCount: number
	retryCount: number | null
	toolCallCount: number
	toolBreakdown: Record<string, number>
	avgExchangeCost: string
	avgExchangeTime: string
}

export const sessionMetricsFamily = atomFamily((sessionId: string) => {
	// Recompute transcript counts only when the transcript changes, not on
	// every tick of the active turn or each provider metering update.
	const transcript = atom((get) => {
		const items = get(itemsFamily(sessionId))
		const calls = new Map<string, ToolCategory>()
		const failures = new Set<string>()
		let userMessageCount = 0
		let assistantMessageCount = 0
		for (const envelope of items) {
			const type = nativeItemType(envelope)
			const { item, turnId, id } = envelope
			if (isUserMessageItem(envelope) && item.origin == null) userMessageCount++
			if (type === "assistantMessage") assistantMessageCount++
			if (envelope.state === "failed" && type === "assistantMessage") failures.add(turnId || id)
			// File changes are per file and command executions may have a separate
			// toolCall envelope. Count the same call only once within its turn.
			const key = JSON.stringify([turnId, item.callId ?? id])
			if (type === "commandExecution") calls.set(key, "run")
			else if (type === "fileChange") calls.set(key, "edit")
			else if ((type === "toolCall" || type === "hostedToolCall") && !calls.has(key)) {
				calls.set(key, getToolCategory(String(item.toolName)))
			}
		}
		const toolBreakdown: Record<string, number> = {}
		for (const category of calls.values()) {
			toolBreakdown[category] = (toolBreakdown[category] ?? 0) + 1
		}
		const inputs = items.filter((item) => !isUserMessageItem(item) || item.item.entry !== "steer")
		const turns = groupIntoTurns(mergeSessionItems(inputs), [])
		return {
			turns,
			failures,
			fromStart: items[0]?.seq === 1,
			userMessageCount,
			assistantMessageCount,
			toolCallCount: calls.size,
			toolBreakdown,
		}
	})

	return atom((get): SessionMetricsValue => {
		const entry = get(sessionFamily(sessionId))
		const { turns, failures, fromStart, ...counts } = get(transcript)
		const latest = turns.at(-1)
		const busy = entry?.status.type === "busy" || entry?.status.type === "retry"
		const activeId = get(sessionActiveTurnFamily(sessionId)) ?? entry?.retryStatus?.turnId ?? entry?.session.activeTurnId
		// A busy event may arrive before the new user item. Do not restart
		// a completed turn's timer while waiting for the next transcript row.
		const last = latest?.assistantMessages.at(-1)?.info
		const ended = last && nativeItemType(last) === "assistantMessage" &&
			["completed", "failed", "interrupted"].includes(last.state)
		const active = busy && latest && (activeId ? activeId === latest.turnId : !ended)
		const now = active ? get(nowAtom) : 0
		const activeStartMs = active
			? computeLatestTurnTimerSplit(turns, { mode: "running", now: () => now }).activeStartMs
			: null
		const { completedWorkTimeMs, avgExchangeTimeMs } =
			completedWorkSummary(active ? turns.slice(0, -1) : turns)
		const workTimeMs = activeStartMs == null
			? completedWorkTimeMs
			: (completedWorkTimeMs ?? 0) + Math.max(0, now - activeStartMs)
		const failedTurns = new Set(failures)
		const retries = new Set<string>()
		for (const event of entry?.providerErrors ?? []) {
			if (event.phase === "failed") failedTurns.add(event.turnId)
			if (event.phase === "scheduled") retries.add(event.id)
		}
		const usage = get(sessionNativeFamily(sessionId)).cumulativeUsage
		const cost = usage?.estimatedCost ? usage.estimatedCost.micros / 1_000_000 : null
		function formatMoney(amount: number | null) {
			if (amount == null || !usage?.estimatedCost) return "Unknown"
			const { currency } = usage.estimatedCost
			if (!/^[a-z]{3}$/i.test(currency)) return "Unknown"
			return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount)
		}
		const input = usage?.inputTokens ?? null
		const cacheRead = usage?.cacheReadInputTokens ?? null
		const cacheEfficiency = input !== null && input > 0 && cacheRead !== null ? cacheRead / input * 100 : null
		const exchangeCount = turns.length
		// Native cumulative cost covers the whole session. A loaded tail is
		// insufficient to derive a per-exchange average.
		const avgExchangeCost = cost !== null && fromStart && exchangeCount > 0 && usage?.coverage === "complete"
			? cost / exchangeCount : null
		const raw: SessionMetricsExtended = {
			...counts,
			workTimeMs, completedWorkTimeMs, activeStartMs, avgExchangeTimeMs,
			errorCount: failedTurns.size,
			retryCount: entry?.providerErrors ? retries.size : null,
			exchangeCount,
			cost,
			tokens: {
				input, output: usage?.outputTokens ?? null, reasoning: usage?.reasoningTokens ?? null,
				cacheRead, cacheWrite: usage?.cacheCreationInputTokens ?? null, total: usage?.totalTokens ?? null,
			},
			cacheEfficiency,
			avgExchangeCost,
		}
		return {
			...counts,
			raw,
			usage,
			workTime: workTimeMs === null ? "Unknown" : formatWorkDuration(workTimeMs),
			cost: formatMoney(cost),
			tokens: usage?.totalTokens == null ? "Unknown" : formatTokens(usage.totalTokens),
			workTimeMs, completedWorkTimeMs, activeStartMs,
			costRaw: cost,
			tokensRaw: usage?.totalTokens ?? null,
			exchangeCount,
			cacheEfficiency,
			cacheEfficiencyFormatted: cacheEfficiency === null ? "Unknown" : formatPercentage(cacheEfficiency),
			errorCount: raw.errorCount,
			retryCount: raw.retryCount,
			avgExchangeCost: formatMoney(avgExchangeCost),
			avgExchangeTime: avgExchangeTimeMs === null ? "Unknown" : formatWorkDuration(avgExchangeTimeMs),
		}
	})
})
