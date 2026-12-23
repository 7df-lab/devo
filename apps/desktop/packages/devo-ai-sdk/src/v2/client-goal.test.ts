import { describe, expect, test } from "bun:test"
import { createDevoClient, type DevoNativeTransport } from "./client"

const goal = {
	id: "one", sessionId: "session-1", status: "active", createdAt: "2026-12-21T00:00:00Z",
	updatedAt: "2026-12-21T00:00:00Z", tokensUsed: 0, timeUsedSeconds: 0,
}

function goalClient() {
	const requests: Array<{ method: string; params: unknown }> = []
	const transport: DevoNativeTransport = {
		connected: () => true,
		respond: async () => {},
		subscribe: () => () => {},
		async request(method, params) {
			requests.push({ method, params })
			if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
			if (method === "subscription/create") return { subscriptionId: "sub", snapshots: [], cursors: [] }
			if (method === "session/goal/set") return { goal: { ...goal, objective: "launch" } }
			if (method === "session/goal/read") return { goal: { ...goal, id: "replacement", objective: "new goal" } }
			if (/^session\/goal\/(pause|resume|cancel|complete|clear)$/.test(method)) {
				if ((params as { expectedGoalId: string }).expectedGoalId !== "replacement") throw new Error("stale control")
				return { goal: { ...goal, id: "replacement", objective: "new goal" } }
			}
			if (method === "session/goal/update") {
				if ((params as { expectedGoalId: string }).expectedGoalId !== "one") throw new Error("goal was replaced")
				return { goal: { ...goal, objective: "verify" } }
			}
			throw new Error(`Unexpected method ${method}`)
		},
	}
	return { client: createDevoClient({ directory: "/repo", transport }), requests }
}

describe("Native composer goals", () => {
	test("subscribes before creating and edits the displayed goal without a second turn", async () => {
		const { client, requests } = goalClient()
		const sessionId = "session-1"
		expect(await client.goal.set({ sessionId, objective: "launch" })).toEqual({
			data: { ...goal, objective: "launch" },
		})
		expect(await client.goal.update({ sessionId, objective: "verify", expectedGoalId: "one" })).toEqual({
			data: { ...goal, objective: "verify" },
		})
		expect(requests.filter(({ method }) => method !== "initialize")).toEqual([
			{ method: "subscription/create", params: expect.any(Object) },
			{ method: "session/goal/set", params: { sessionId, objective: "launch", ifExists: "replace", idempotencyKey: expect.any(String) } },
			{ method: "session/goal/update", params: { sessionId, expectedGoalId: "one", patch: { objective: "verify" }, idempotencyKey: expect.any(String) } },
		])
	})

	test("a stale edit cannot replace the new goal", async () => {
		const { client, requests } = goalClient()
		await expect(client.goal.update({ sessionId: "session-1", objective: "verify", expectedGoalId: "old" }))
			.rejects.toThrow("goal was replaced")
		expect(requests.map(({ method }) => method)).toEqual(["initialize", "subscription/create", "session/goal/update"])
	})

	test("a displayed goal ID goes straight to the server precondition on every transition", async () => {
		for (const action of ["pause", "resume", "cancel", "complete", "clear"] as const) {
			const { client, requests } = goalClient()
			const params = { sessionId: "session-1", expectedGoalId: "one" }
			await expect(client.goal[action](params)).rejects.toThrow("stale control")
			expect(requests.slice(1)).toEqual([{ method: `session/goal/${action}`, params }])
		}
	})
})
