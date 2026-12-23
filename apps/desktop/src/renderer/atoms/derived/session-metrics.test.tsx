import { describe, expect, test } from "bun:test"
import { type NativeItemEnvelope, sessionUsageFromProtocol } from "@devo-ai/sdk/v2/client"
import { createStore, Provider } from "jotai"
import { act } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ContextUsageButton } from "../../components/context-usage-button"
import { computeContextUsage } from "../../lib/session-metrics"
import { nowAtom } from "../chat"
import { itemsFamily } from "../messages"
import { sessionActiveTurnFamily } from "../queue"
import { sessionNativeFamily } from "../session-native"
import { sessionFamily } from "../sessions"
import { sessionMetricsFamily } from "./session-metrics"

const sessionId = "sample"
const base = Date.UTC(2026, 0, 1)
function row(seq: number, turnId: string, item: NativeItemEnvelope["item"], state = "completed"): NativeItemEnvelope {
	const time = new Date(base + seq * 1000).toISOString()
	return {
		seq, sessionId, turnId, item, state,
		id: String(seq), revision: 1, createdAt: time, updatedAt: time,
	}
}

describe("Desktop provider metrics", () => {
	test("the real header and the toolbar share live prompt fill with an effective occupancy window", () => {
		const store = createStore()
		function header() {
			return renderToStaticMarkup(<Provider store={store}><ContextUsageButton sessionId={sessionId} /></Provider>)
		}
		expect(header()).toContain('aria-label="Context usage unavailable"')
		const occupancy = { totalTokens: 250, contextWindowTokens: 1000, categories: [] }
		store.set(sessionNativeFamily(sessionId), {
			commands: [], configOptions: [], occupancy, usage: { used: 420, size: 8000 },
			cumulativeUsage: sessionUsageFromProtocol({ totalTokens: 9000, callCount: 4, meteredCallCount: 4 }),
		})
		expect(computeContextUsage(store.get(sessionNativeFamily(sessionId))))
			.toEqual({ used: 420, window: 1000, percent: 42 })
		expect(header()).toContain('aria-label="Context usage 42%"')
		expect(computeContextUsage({ occupancy, usage: { used: 0, size: 8000 } }))
			.toEqual({ used: 250, window: 1000, percent: 25 })
		expect(computeContextUsage({ usage: { used: 500, size: 100 } }))
			.toEqual({ used: 500, window: 100, percent: 100 })
	})

	test("unreported usage remains distinct from an empty context", () => {
		expect(computeContextUsage({})).toEqual({ used: null, window: null, percent: null })
		expect(computeContextUsage({ usage: { used: 0, size: 8000 } }))
			.toEqual({ used: null, window: 8000, percent: null })
		expect(computeContextUsage({ usage: { used: 100, size: -1 } }))
			.toEqual({ used: 100, window: null, percent: null })
		expect(computeContextUsage({ occupancy: { totalTokens: 0, contextWindowTokens: 100, categories: [] } }))
			.toEqual({ used: 0, window: 100, percent: 0 })
	})

	test("the open panel fills from live usage while retaining an older, labeled breakdown", async () => {
		const { Window } = await import("happy-dom")
		const dom = new Window({ url: "http://localhost" })
		Object.assign(globalThis, {
			window: dom, document: dom.document, Element: dom.Element, CSS: dom.CSS,
			requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
			cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
			IS_REACT_ACT_ENVIRONMENT: true,
		})
		const { createRoot } = await import("react-dom/client")
		document.body.innerHTML = '<div id="app"></div><div data-conversation-surface="sample"></div>'
		const root = createRoot(document.querySelector("#app")!)
		const store = createStore()
		const native = sessionNativeFamily(sessionId)
		const occupancy = {
			totalTokens: 250, contextWindowTokens: 1000,
			categories: [{ id: "base" as const, tokens: 250, shareBps: 10_000 }],
		}
		store.set(native, { commands: [], configOptions: [], occupancy })
		try {
			await act(async () => root.render(
				<Provider store={store}><ContextUsageButton sessionId={sessionId} /></Provider>,
			))
			await act(async () => document.querySelector<HTMLButtonElement>("[data-context-usage-trigger]")!.click())
			const panel = document.querySelector<HTMLElement>("[data-context-usage-panel]")!
			const width = () => panel.querySelector<HTMLElement>("[style]")?.style.width
			expect([width(), panel.textContent?.includes("Last snapshot")]).toEqual(["25%", false])
			await act(async () => store.set(native, { ...store.get(native), usage: { used: 420, size: 8000 } }))
			expect([width(), panel.textContent?.includes("Last snapshot")]).toEqual(["42%", true])
			await act(async () => {
				dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape" }))
			})
			expect(document.querySelector("[data-context-usage-panel]")).toBeNull()
		} finally {
			await act(async () => root.unmount())
			await dom.happyDOM.close()
		}
	})

	test("completed time, live time, provider retries and unique tool calls are separated", () => {
		const store = createStore()
		const metrics = sessionMetricsFamily(sessionId)
		expect(store.get(metrics).workTime).toBe("Unknown")
		const session = {
			session: { id: sessionId, activeTurnId: "b" },
			status: { type: "busy" },
			directory: "", permissions: [], questions: [],
			providerErrors: [
				{ id: "retry-a-1", turnId: "a", message: "timeout", phase: "scheduled" },
				{ id: "failed-a", turnId: "a", message: "timeout", phase: "failed" },
			],
		}
		store.set(sessionFamily(sessionId), session)
		const items = [
			row(1, "a", { type: "userMessage" }),
			row(2, "a", { type: "toolCall", callId: "call", toolName: "apply_patch" }),
			row(3, "a", { type: "fileChange", callId: "call" }),
			row(4, "a", { type: "fileChange", callId: "call" }),
			row(5, "a", { type: "assistantMessage", text: "" }, "failed"),
			row(10, "b", { type: "userMessage" }),
			row(11, "b", { type: "commandExecution", callId: "call" }),
			row(12, "b", { type: "userMessage", entry: "steer" }),
		]
		store.set(itemsFamily(sessionId), items)
		store.set(nowAtom, base + 14000)
		expect(store.get(metrics).raw).toEqual({
			activeStartMs: base + 10000, workTimeMs: 8000, completedWorkTimeMs: 4000, avgExchangeTimeMs: 4000,
			exchangeCount: 2, userMessageCount: 3, assistantMessageCount: 1,
			errorCount: 1, retryCount: 1, toolCallCount: 2, toolBreakdown: { edit: 1, run: 1 },
			cacheEfficiency: null, avgExchangeCost: null, cost: null,
			tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
		})
		store.set(nowAtom, base + 15000)
		expect(store.get(metrics).workTime).toBe("9s")
		store.set(itemsFamily(sessionId), [...items, row(16, "b", { type: "assistantMessage", text: "done" })])
		store.set(sessionFamily(sessionId), { ...session, status: { type: "idle" } })
		store.set(nowAtom, base + 30000)
		expect([store.get(metrics).workTime, store.get(metrics).avgExchangeTime]).toEqual(["10s", "5s"])
		store.set(sessionFamily(sessionId), { ...session, session: { id: sessionId } })
		expect(store.get(metrics).workTime).toBe("10s")
		store.set(sessionActiveTurnFamily(sessionId), "c")
		store.set(sessionFamily(sessionId), session)
		expect(store.get(metrics).activeStartMs).toBeNull()
		store.set(itemsFamily(sessionId), [...store.get(itemsFamily(sessionId)), row(22, "c", { type: "userMessage" })])
		expect(store.get(metrics).workTime).toBe("18s")
	})
})
