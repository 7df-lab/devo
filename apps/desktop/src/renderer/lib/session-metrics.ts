/**
 * Session timing / occupancy helpers for the Native transcript path.
 *
 * Session spend comes from Native cumulative metering; missing fields remain unknown.
 * No OpenCode Message/Part duals.
 */

import type { SessionNativeState } from "../atoms/session-native"
import { windowFillPercent } from "./context-occupancy"
import type { ChatTurn } from "../atoms/derived/session-chat"

// ============================================================
// Types
// ============================================================

export interface SessionTokens {
	input: number | null
	output: number | null
	reasoning: number | null
	cacheRead: number | null
	cacheWrite: number | null
	total: number | null
}

/** Distribution of tool calls across categories */
export type ToolBreakdown = Record<string, number>

export interface SessionMetrics {
	/** Total agent work time in milliseconds */
	workTimeMs: number | null
	/** Work time from completed messages only (excludes in-progress) */
	completedWorkTimeMs: number | null
	/** Start time (epoch ms) of the in-progress assistant message, or null if idle */
	activeStartMs: number | null
	/** Estimated cost in the provider-reported currency, unknown if absent. */
	cost: number | null
	/** Aggregated token counts */
	tokens: SessionTokens
	/** Number of exchanges (one exchange = one user message + all its assistant responses) */
	exchangeCount: number
	/** Number of user messages in the session */
	userMessageCount: number
	/** Assistant message items in the loaded transcript. */
	assistantMessageCount: number
	/** Cache hit ratio: cacheRead / input (input already includes cached tokens), as a percentage 0-100 */
	cacheEfficiency: number | null
	/** Distinct failed turns in the loaded transcript or provider events. */
	errorCount: number
	/** Average estimated cost per exchange in the provider-reported currency. */
	avgExchangeCost: number | null
	/** Average work time per exchange (ms) */
	avgExchangeTimeMs: number | null
}

/** Extended metrics including tool occupancy counts */
export interface SessionMetricsExtended extends SessionMetrics {
	/** Tool calls by category (explore, edit, run, delegate, etc.) */
	toolBreakdown: ToolBreakdown
	/** Total number of tool calls */
	toolCallCount: number
	/** Number of retry attempts */
	retryCount: number | null
}

const MAX_COMPLETED_TURN_WORK_TIME_MS = 24 * 60 * 60 * 1000
const MIN_PLAUSIBLE_EPOCH_MS = Date.UTC(2020, 0, 1)
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

function isPlausibleEpochMs(timestamp: number, nowMs: number): boolean {
	return (
		Number.isFinite(timestamp) &&
		timestamp >= MIN_PLAUSIBLE_EPOCH_MS &&
		timestamp <= nowMs + MAX_FUTURE_SKEW_MS
	)
}

function envelopeTimeMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value
	if (typeof value === "string") {
		const ms = Date.parse(value)
		return Number.isFinite(ms) ? ms : undefined
	}
	return undefined
}

function completedTurnEnd(turn: ChatTurn): number | undefined {
	for (let i = turn.assistantMessages.length - 1; i >= 0; i--) {
		const completed = envelopeTimeMs(turn.assistantMessages[i].info.updatedAt)
		if (completed !== undefined && turn.assistantMessages[i].info.state === "completed") {
			return completed
		}
	}

	let fallback: number | undefined
	for (const entry of turn.assistantMessages) {
		const created = envelopeTimeMs(entry.info.createdAt)
		const updated = envelopeTimeMs(entry.info.updatedAt)
		for (const timestamp of [updated, created]) {
			if (timestamp !== undefined) {
				fallback = fallback === undefined ? timestamp : Math.max(fallback, timestamp)
			}
		}
	}
	return fallback
}

function completedTurnWorkEnd(turn: ChatTurn): number | undefined {
	let end: number | undefined

	for (const entry of turn.assistantMessages) {
		if (entry.info.state !== "completed" && entry.info.state !== "failed") continue
		const updated = envelopeTimeMs(entry.info.updatedAt)
		if (updated !== undefined) {
			end = end === undefined ? updated : Math.max(end, updated)
		}
	}

	if (end !== undefined) return end
	return completedTurnEnd(turn)
}

function completedTurnStopTime(turn: ChatTurn): number | undefined {
	for (let i = turn.assistantMessages.length - 1; i >= 0; i--) {
		const info = turn.assistantMessages[i].info
		if (info.state === "completed" || info.state === "failed" || info.state === "interrupted") {
			const completed = envelopeTimeMs(info.updatedAt)
			if (completed !== undefined) return completed
		}
	}
	return undefined
}

/**
 * Compute end-to-end elapsed time for a single turn.
 * Starts at the user message creation time and ends at the turn completion time.
 * Active turns may use `Date.now()`; completed turns fall back to persisted
 * envelope timestamps so historical durations do not keep growing.
 */
export function computeTurnWorkTime(
	turn: ChatTurn,
	options: { active?: boolean; now?: () => number } = {},
): number {
	const start = envelopeTimeMs(turn.userMessage.info.createdAt)
	const end = options.active ? (options.now?.() ?? Date.now()) : completedTurnWorkEnd(turn)
	if (typeof start !== "number" || typeof end !== "number") return 0
	const elapsed = Math.max(0, end - start)
	if (!options.active && elapsed > MAX_COMPLETED_TURN_WORK_TIME_MS) return 0
	return elapsed
}

/** A missing end timestamp is unknown, rather than an instantaneous exchange. */
export function completedWorkSummary(turns: ChatTurn[]) {
	let elapsed = 0
	let measured = 0
	for (const turn of turns) {
		const start = envelopeTimeMs(turn.userMessage.info.createdAt)
		const end = completedTurnStopTime(turn)
		if (start === undefined || end === undefined || end < start ||
			end - start > MAX_COMPLETED_TURN_WORK_TIME_MS) continue
		elapsed += end - start
		measured++
	}
	return {
		completedWorkTimeMs: measured ? elapsed : null,
		avgExchangeTimeMs: measured ? elapsed / measured : null,
	}
}

/**
 * Compute elapsed time for a single reasoning/thought interval.
 * Active thoughts use `Date.now()`; completed thoughts require both
 * `time.start` and `time.end`.
 */
export function computeThoughtWorkTime(
	part: { time?: { start?: number; end?: number } },
	options: { active?: boolean; now?: () => number } = {},
): number {
	const start = part.time?.start
	if (typeof start !== "number" || !Number.isFinite(start)) return 0
	const end = options.active
		? (options.now?.() ?? Date.now())
		: typeof part.time?.end === "number" && Number.isFinite(part.time.end)
			? part.time.end
			: undefined
	if (typeof end !== "number") return 0
	const elapsed = Math.max(0, end - start)
	if (!options.active && elapsed > MAX_COMPLETED_TURN_WORK_TIME_MS) return 0
	if (!options.active && elapsed <= 0) return 0
	return elapsed
}

/**
 * Compute the live elapsed-time split for a single active turn.
 * The submit button timer uses the same user-message start as completed turn
 * duration, so active and completed displays share one semantic.
 */
export function computeTurnWorkTimeSplit(turn: ChatTurn): {
	completedMs: number
	activeStartMs: number | null
} {
	return { completedMs: 0, activeStartMs: envelopeTimeMs(turn.userMessage.info.createdAt) ?? null }
}

export type LatestTurnTimerMode = "running" | "stopped"

/**
 * Compute the top-bar timer split for the latest turn only.
 * This intentionally ignores earlier turns so each user message resets the
 * app-bar timer, while session-level metrics can still remain cumulative.
 */
export function computeLatestTurnTimerSplit(
	turns: ChatTurn[],
	options: {
		mode: LatestTurnTimerMode
		now?: () => number
		fallbackCompletedMs?: number
	},
): { completedMs: number; activeStartMs: number | null } {
	const turn = turns.at(-1)
	if (!turn) return { completedMs: 0, activeStartMs: null }

	switch (options.mode) {
		case "running": {
			const start = envelopeTimeMs(turn.userMessage.info.createdAt)
			const now = options.now?.() ?? Date.now()
			if (typeof start === "number" && isPlausibleEpochMs(start, now)) {
				return { completedMs: 0, activeStartMs: start }
			}
			return { completedMs: 0, activeStartMs: null }
		}
		case "stopped": {
			const fallback =
				typeof options.fallbackCompletedMs === "number" &&
				Number.isFinite(options.fallbackCompletedMs)
					? Math.max(0, options.fallbackCompletedMs)
					: 0
			const start = envelopeTimeMs(turn.userMessage.info.createdAt)
			const end = completedTurnStopTime(turn)
			if (typeof start === "number" && typeof end === "number") {
				const completedMs = Math.max(0, end - start)
				if (completedMs <= MAX_COMPLETED_TURN_WORK_TIME_MS) {
					return { completedMs, activeStartMs: null }
				}
			}
			return {
				completedMs: fallback,
				activeStartMs: null,
			}
		}
	}
}

/** Latest Native prompt fill. Cumulative billing totals cannot measure context. */
export function computeContextUsage(native: Pick<SessionNativeState, "usage" | "occupancy">) {
	const { occupancy, usage } = native
	const live = Number(usage?.used)
	const snapshot = occupancy?.totalTokens
	// A zero at request start carries no sample. An explicit empty snapshot does.
	const used = Number.isFinite(live) && live > 0 ? live
		: snapshot != null && Number.isFinite(snapshot) && snapshot >= 0 ? snapshot : null
	const window = [occupancy?.contextWindowTokens, Number(usage?.size)]
		.find((value): value is number => value != null && Number.isFinite(value) && value > 0) ?? null
	return {
		used,
		window,
		percent: used !== null && window !== null ? windowFillPercent(used, window) : null,
	}
}

// ============================================================
// Formatters
// ============================================================

/** Format milliseconds as a compact duration string: "1s", "12s", "1m 34s", "2h 5m". */
export function formatWorkDuration(ms: number): string {
	if (ms <= 0) return "0s"
	const seconds = Math.ceil(ms / 1000)
	if (seconds < 60) return `${seconds}s`
	const minutes = Math.floor(seconds / 60)
	const remainingSeconds = seconds % 60
	if (minutes < 60) {
		return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`
	}
	const hours = Math.floor(minutes / 60)
	const remainingMinutes = minutes % 60
	return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`
}

/** Format a USD cost value: "$0.00", "$0.12", "$1.23". */
export function formatCost(cost: number): string {
	if (cost < 0.005) return "$0.00"
	return `$${cost.toFixed(2)}`
}

/** Format a token count with compact notation: "0", "1.2k", "45.3k", "1.2M". */
export function formatTokens(count: number): string {
	if (count < 1000) return `${Math.round(count)}`
	if (count < 1_000_000) {
		const k = count / 1000
		return k >= 10 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`
	}
	const m = count / 1_000_000
	return m >= 10 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`
}

/** Format a percentage: "0%", "42%", "99.5%". */
export function formatPercentage(pct: number): string {
	if (pct < 0.5) return "0%"
	if (pct >= 99.5) return "100%"
	return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`
}

/**
 * Shorten a model ID for compact display.
 * "claude-sonnet-4-20250514" -> "sonnet-4"
 * "gpt-4o-2024-08-06" -> "gpt-4o"
 * "o3-mini" -> "o3-mini"
 * Falls back to the full ID if no known pattern matches.
 */
export function shortModelName(modelID: string): string {
	if (!modelID) return ""

	// Claude models: claude-{variant}-{version}-{date}
	const claudeMatch = modelID.match(/^claude-(.+?)(-\d{8})?$/)
	if (claudeMatch) return claudeMatch[1]

	// GPT models: gpt-{variant}-{date}
	const gptMatch = modelID.match(/^(gpt-\w+?)(-\d{4}-\d{2}-\d{2})?$/)
	if (gptMatch) return gptMatch[1]

	// Gemini models: gemini-{variant}-{date}
	const geminiMatch = modelID.match(/^(gemini-[\w.-]+?)(-\d{4}-?\d{2})?$/)
	if (geminiMatch) return geminiMatch[1]

	// Generic: strip trailing date patterns (YYYYMMDD or YYYY-MM-DD)
	const genericMatch = modelID.match(/^(.+?)(-\d{8}|-\d{4}-\d{2}-\d{2})$/)
	if (genericMatch) return genericMatch[1]

	return modelID
}
