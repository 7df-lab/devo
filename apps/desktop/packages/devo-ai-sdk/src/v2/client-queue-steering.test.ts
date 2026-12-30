import { describe, expect, test } from "bun:test"
import { createDevoClient, type DevoNativeTransport, type DevoNativeTransportEvent } from "./client"

const nativeSession = {
	id: "session-1",
	version: 1,
	cwd: "/repo",
	title: "Native session",
	parent: null,
	createdAt: "2026-08-22T00:00:00Z",
	lastActivityAt: "2026-08-22T00:00:00Z",
	status: "idle",
	flags: [],
	archived: false,
	ephemeral: false,
	model: { provider: "test", model: "test-model" },
	settings: { permissionProfile: "default" },
	preview: "",
	queuedCount: 0,
	usage: {
		total: {
			inputTokens: 0,
			outputTokens: 0,
			cacheCreationInputTokens: 0,
			cacheReadInputTokens: 0,
			reasoningTokens: 0,
			totalTokens: 0,
			callCount: 0,
			meteredCallCount: 0,
			failedCallCount: 0,
			cancelledCallCount: 0,
		},
		byPurpose: [],
		updatedAt: "2026-08-22T00:00:00Z",
	},
}

const nativeTurnInProgress = {
	id: "turn-1",
	sessionId: nativeSession.id,
	sequence: 1,
	kind: "regular",
	status: "inProgress",
	model: nativeSession.model,
	startedAt: "2026-08-24T00:00:00Z",
}


const queuedInput = [
	{ type: "text", text: "Review these references" },
	{ type: "image", uri: "data:image/png;base64,aGVsbG8=", mimeType: "image/png", detail: "high" },
	{ type: "localImage", path: "/repo/screenshot.png", detail: "auto" },
	{ type: "audio", uri: "data:audio/wav;base64,aGVsbG8=", mimeType: "audio/wav" },
	{ type: "skill", name: "review" },
	{ type: "mention", uri: "file:///repo/notes.md" },
]
const entry = {
	queueItemId: "queue-1",
	position: 1,
	preview: "Review these references",
	enqueuedAt: "2026-08-24T00:00:00Z",
	input: queuedInput,
}
class QueueTransport implements DevoNativeTransport {
	requests: Array<{ method: string; params: unknown }> = []
	duplicate = false
	failSteer = false
	keptQueued = false
	keptEntry: typeof entry & { recoveryRequired?: boolean } = { ...entry, recoveryRequired: true }
	held = false
	steerGate?: Promise<void>
	failList = false
	listRevision?: number
	listGate?: Promise<void>
	onList?: () => void
	mutationGate?: Promise<void>
	onMutation?: () => void
	listener?: (event: DevoNativeTransportEvent) => void
	async request(method: string, params?: unknown): Promise<unknown> {
		this.requests.push({ method, params })
		switch (method) {
			case "initialize": return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
			case "session/new": return { session: nativeSession }
			case "skill/list": return { skills: [
				{ name: "delegate-check", description: "Delegate checks", enabled: true, source: "User" },
				{ name: "command-draft", description: "Write a draft", enabled: true, source: "User" },
				{ name: "delegate-other", enabled: false, source: "User" },
				{ name: "delegate-unsafe", enabled: true, source: "User" },
				{ name: "delegate-conflict", enabled: true, source: "User" },
				{ name: "delegate-conflict", enabled: false, source: { Workspace: { cwd: "/repo" } } },
				{ name: "delegate-unsafe", enabled: true, source: { Workspace: { cwd: "/repo" } } },
			].map((item, index) => ({
				...item, id: String(index), path: "/skills/" + item.name,
				description: item.description ?? item.name, scope: item.source === "User" ? "user" : "repo",
			})) }
			case "subscription/create": return { subscriptionId: "sub-1", cursors: [] }
			case "subscription/ack": return { serverTimeMs: 1 }
			case "session/queue/list": {
				if (this.failList) throw new Error("Queue refresh unavailable")
				const entries = [{ ...entry, ...(this.held ? { recoveryRequired: true } : {}) }]
				const revision = this.listRevision
				this.onList?.()
				await this.listGate
				return { entries, revision }
			}
			case "session/queue/update":
			case "session/queue/push":
				if (method === "session/queue/push" && this.duplicate) {
					return { outcome: "alreadyAccepted", queueItemId: entry.queueItemId, turnId: "turn-1" }
				}
				this.onMutation?.()
				await this.mutationGate
				return method === "session/queue/push" ? { outcome: "queued", entry } : { entry }
			case "session/queue/steer":
				await this.steerGate
				if (this.failSteer) throw new Error("Unsupported or response lost")
				return this.keptQueued ? { outcome: "keptQueued", entry: this.keptEntry } : { outcome: "accepted", queueItemId: entry.queueItemId, turnId: "turn-1" }
			case "session/queue/retry": throw new Error("Queue retry is no longer supported")
			case "turn/steer": return { outcome: "injected", itemId: "steered-1" }
			default: throw new Error(`Unexpected method: ${method}`)
		}
	}
	async respond() {}
	subscribe(listener: (event: DevoNativeTransportEvent) => void) {
		this.listener = listener
		return () => { this.listener = undefined }
	}
	connected() { return true }
}
async function setup(active = true) {
	const transport = new QueueTransport()
	const client = createDevoClient({ directory: "/repo", transport })
	await client.session.create()
	if (active) transport.listener?.({ type: "notification", method: "turn/started", params: { turn: nativeTurnInProgress } })
	return { client, transport }
}

describe("Native queued steering", () => {
	test("a duplicate receipt cannot start a new turn, mark it busy or resurrect a waiting message", async () => {
		const { client, transport } = await setup(false)
		const { stream } = await client.event.subscribe()
		try {
			transport.duplicate = true
			expect((await client.session.queue.push({
				sessionId: nativeSession.id, parts: [{ type: "text", text: "retry" }],
			})).data).toEqual({ outcome: "alreadyAccepted", queueItemId: entry.queueItemId, turnId: "turn-1" })
			client.dispose()
			const changes = []
			for await (const event of stream) {
				if (["session.status", "session.activeTurn", "session.queue.updated"].includes(event.payload.type)) changes.push(event.payload)
			}
			expect(changes).toEqual([])
		} finally { client.dispose() }
	})

	test("the same human admission can be retried across push and steering without changing its identity", async () => {
		const { client, transport } = await setup()
		try {
			const input = {
				sessionId: nativeSession.id, parts: [{ type: "text", text: "retry" }], clientUserMessageId: "client-id",
			}
			await client.session.promptAsync(input)
			await client.session.queue.push(input)
			await client.session.steer(input)
			expect(transport.requests.filter(({ method }) => ["session/queue/push", "turn/steer"].includes(method))
				.map(({ method, params }) => [method, (params as { clientUserMessageId?: string }).clientUserMessageId]))
				.toEqual([["session/queue/push", "client-id"], ["session/queue/push", "client-id"], ["turn/steer", "client-id"]])
		} finally { client.dispose() }
	})

	test("enabled personal agents and commands carry structured skills to the queue", async () => {
		const { client, transport } = await setup()
		expect((await client.app.agents()).data.map(a => a.name)).toEqual(["build", "delegate-check"])
		expect((await client.command.list()).data.map(c => c.name)).toEqual(["compact", "command-draft"])
		const sessionId = nativeSession.id
		const parts = [{ type: "text", text: "Inspect" }]
		await client.session.promptAsync({ sessionId, parts, agent: "delegate-check" })
		await client.session.command({ sessionId, command: "command-draft", arguments: "Notes" })
		for (const agent of ["delegate-other", "delegate-unsafe", "delegate-deleted", "delegate-conflict"]) {
			await expect(client.session.promptAsync({ sessionId, parts, agent })).rejects.toThrow("unavailable")
		}
		expect(transport.requests.filter(r => r.method === "session/queue/push")
			.map(r => (r.params as { input: unknown }).input)).toEqual([
			[{ type: "text", text: "Inspect" }, { type: "skill", name: "delegate-check" }],
			[{ type: "text", text: "Notes" }, { type: "skill", name: "command-draft" }],
		])
	})

	test("steers atomically by identity without resubmitting Native attachments", async () => {
		const { client, transport } = await setup()
		try {
			await client.session.queue.list({ sessionId: nativeSession.id })
			const params = { sessionId: nativeSession.id, queueItemId: entry.queueItemId, expectedTurnId: "turn-1" }
			expect((await client.session.queue.steer(params)).data).toEqual({ outcome: "accepted", queueItemId: "queue-1", turnId: "turn-1" })
			await client.session.queue.steer(params)
			expect(transport.requests.filter(({ method }) => method.includes("steer") || method.includes("remove"))).toEqual([
				{ method: "session/queue/steer", params }, { method: "session/queue/steer", params },
			])
		} finally { client.dispose() }
	})

	test("empty caches and a fresh client do not prevent receipt retries", async () => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const { client, transport } = await setup()
			try {
				await client.session.steer({ sessionId: nativeSession.id, queueItemId: "queue-1" })
				expect(transport.requests.find(({ method }) => method === "session/queue/steer")).toEqual({ method: "session/queue/steer", params: { sessionId: nativeSession.id, queueItemId: "queue-1", expectedTurnId: "turn-1" } })
			} finally { client.dispose() }
		}
	})

	test("receipt recovery works without an active turn cache", async () => {
		const { client, transport } = await setup(false)
		try {
			await client.session.steer({ sessionId: nativeSession.id, queueItemId: "queue-1" })
			expect(transport.requests.find(({ method }) => method === "session/queue/steer")).toEqual({ method: "session/queue/steer", params: { sessionId: nativeSession.id, queueItemId: "queue-1", expectedTurnId: "" } })
		} finally { client.dispose() }
	})

	test("a delayed accepted response cannot erase a newer held notification", async () => {
		const { client, transport } = await setup()
		const { stream } = await client.event.subscribe()
		try {
			let release!: () => void
			transport.steerGate = new Promise((resolve) => { release = resolve })
			const pending = client.session.queue.steer({ sessionId: nativeSession.id, queueItemId: "queue-1", expectedTurnId: "turn-1" })
			transport.held = true
			const held = { ...entry, recoveryRequired: true }
			transport.listener?.({ type: "notification", method: "queue/updated", params: {
				sessionId: nativeSession.id, change: "updated", queueItemId: entry.queueItemId, queue: [held],
			} })
			release()
			await pending
			client.dispose()
			const queues = []
			for await (const event of stream) {
				if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
			}
			expect(queues).toEqual([[held], [held]])
		} finally { client.dispose() }
	})

	test("an old acceptance receipt preserves held input when refresh fails", async () => {
		const { client, transport } = await setup(false)
		const { stream } = await client.event.subscribe()
		try {
			transport.held = true
			const held = { ...entry, recoveryRequired: true }
			await client.session.queue.list({ sessionId: nativeSession.id })
			transport.failList = true
			expect((await client.session.steer({ sessionId: nativeSession.id, queueItemId: "queue-1" })).data.outcome).toBe("accepted")
			client.dispose()
			const queues = []
			for await (const event of stream) {
				if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
			}
			expect(queues).toEqual([[held]])
			expect(transport.requests.filter(({ method }) => method === "session/queue/list").length).toBe(2)
		} finally { client.dispose() }
	})

	test("a stale keptQueued response cannot downgrade a newer held notification", async () => {
		const { client, transport } = await setup()
		const { stream } = await client.event.subscribe()
		try {
			let release!: () => void
			transport.keptQueued = true
			transport.keptEntry = entry
			transport.steerGate = new Promise((resolve) => { release = resolve })
			const pending = client.session.queue.steer({ sessionId: nativeSession.id, queueItemId: "queue-1", expectedTurnId: "stale" })
			transport.held = true
			const held = { ...entry, recoveryRequired: true }
			transport.listener?.({ type: "notification", method: "queue/updated", params: {
				sessionId: nativeSession.id, change: "updated", queueItemId: entry.queueItemId, queue: [held],
			} })
			release()
			await pending
			client.dispose()
			const queues = []
			for await (const event of stream) {
				if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
			}
			expect(queues).toEqual([[held], [held]])
		} finally { client.dispose() }
	})

	test("a delayed list response remains available to its caller without hiding a newer held notification", async () => {
		const { client, transport } = await setup()
		const { stream } = await client.event.subscribe()
		try {
			let release!: () => void
			transport.listGate = new Promise((resolve) => { release = resolve })
			const started = new Promise<void>((resolve) => { transport.onList = resolve })
			const pending = client.session.queue.list({ sessionId: nativeSession.id })
			await started
			const held = { ...entry, recoveryRequired: true }
			transport.listener?.({ type: "notification", method: "queue/updated", params: {
				sessionId: nativeSession.id, change: "updated", queueItemId: entry.queueItemId, queue: [held],
			} })
			release()
			expect((await pending).data.entries).toEqual([entry])
			client.dispose()
			const queues = []
			for await (const event of stream) {
				if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
			}
			expect(queues).toEqual([[held]])
		} finally { client.dispose() }
	})

	test("older server snapshots cannot resurrect an already dequeued item", async () => {
		const { client, transport } = await setup()
		const { stream } = await client.event.subscribe()
		try {
			const owner = { sessionId: nativeSession.id, queueItemId: entry.queueItemId }
			transport.listener?.({ type: "notification", method: "queue/updated", params: {
				...owner, revision: 10, change: "dequeued", queue: [],
			} })
			transport.listener?.({ type: "notification", method: "queue/updated", params: {
				...owner, revision: 9, change: "updated", queue: [entry],
			} })
			transport.listRevision = 8
			await client.session.queue.list({ sessionId: nativeSession.id })
			client.dispose()
			const queues = []
			for await (const event of stream) {
				if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
			}
			expect(queues).toEqual([[]])
		} finally { client.dispose() }
	})

	test("a later server revision wins even when an older notification arrives during the read", async () => {
		const { client, transport } = await setup()
		const { stream } = await client.event.subscribe()
		try {
			transport.listRevision = 12
			transport.onList = () => transport.listener?.({ type: "notification", method: "queue/updated", params: {
				sessionId: nativeSession.id, queueItemId: "previous", revision: 11, change: "removed", queue: [],
			} })
			await client.session.queue.list({ sessionId: nativeSession.id })
			client.dispose()
			const queues = []
			for await (const event of stream) {
				if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
			}
			expect(queues).toEqual([[], [entry]])
		} finally { client.dispose() }
	})

	test("an older list cannot overwrite a newer completed list", async () => {
		const { client, transport } = await setup()
		const { stream } = await client.event.subscribe()
		try {
			let release!: () => void
			transport.listGate = new Promise((resolve) => { release = resolve })
			const started = new Promise<void>((resolve) => { transport.onList = resolve })
			const older = client.session.queue.list({ sessionId: nativeSession.id })
			await started
			transport.listGate = undefined
			transport.held = true
			await client.session.queue.list({ sessionId: nativeSession.id })
			release()
			expect((await older).data.entries).toEqual([entry])
			client.dispose()
			const queues = []
			for await (const event of stream) {
				if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
			}
			expect(queues).toEqual([[{ ...entry, recoveryRequired: true }]])
		} finally { client.dispose() }
	})

	for (const operation of ["update", "push"] as const) {
		for (const change of ["added", "dequeued", "removed", "updated"] as const) {
			test(`a delayed queue ${operation} response preserves newer ${change} state`, async () => {
				const { client, transport } = await setup()
				const { stream } = await client.event.subscribe()
				try {
					let release!: () => void
					transport.mutationGate = new Promise((resolve) => { release = resolve })
					const started = new Promise<void>((resolve) => { transport.onMutation = resolve })
					const pending = operation === "update"
						? client.session.queue.update({ sessionId: nativeSession.id, queueItemId: "queue-1", parts: [{ type: "text", text: "edited" }] })
						: client.session.queue.push({ sessionId: nativeSession.id, parts: [{ type: "text", text: "queued" }] })
					await started
					const authoritative = change === "updated" ? [{ ...entry, recoveryRequired: true }] : change === "added" ? [entry] : []
					transport.listener?.({ type: "notification", method: "queue/updated", params: {
						sessionId: nativeSession.id, change, queueItemId: entry.queueItemId, queue: authoritative,
					} })
					release()
					expect((await pending).data).toEqual(operation === "update" ? { entry } : { outcome: "queued", queueItemId: entry.queueItemId })
					client.dispose()
					const queues = []
					for await (const event of stream) {
						if (event.payload.type === "session.queue.updated") queues.push(event.payload.properties.entries)
					}
					expect(queues).toEqual([authoritative])
				} finally { client.dispose() }
			})
		}
	}

	test("unsupported or lost responses never fall back to raw steer or removal", async () => {
		const { client, transport } = await setup()
		try {
			transport.failSteer = true
			const params = { sessionId: nativeSession.id, queueItemId: "queue-1", expectedTurnId: "turn-1" }
			await expect(client.session.queue.steer(params)).rejects.toThrow()
			transport.failSteer = false
			await client.session.queue.steer(params)
			expect(transport.requests.filter(({ method }) => method === "turn/steer" || method === "session/queue/remove")).toEqual([])
		} finally { client.dispose() }
	})

	test("a rejected legacy retry leaves the held identity intact without resubmission", async () => {
		const { client, transport } = await setup()
		try {
			transport.keptQueued = true
			const result = await client.session.queue.steer({ sessionId: nativeSession.id, queueItemId: "queue-1", expectedTurnId: "stale-turn" })
			expect(result.data).toEqual({ outcome: "keptQueued", entry: { ...entry, recoveryRequired: true } })
			transport.held = true
			await expect(client.session.queue.retry({ sessionId: nativeSession.id, queueItemId: "queue-1" })).rejects.toThrow("no longer supported")
			expect((await client.session.queue.list({ sessionId: nativeSession.id })).data.entries).toEqual([{ ...entry, recoveryRequired: true }])
			expect(transport.requests.filter(({ method }) => ["session/queue/push", "turn/steer"].includes(method))).toEqual([])
			expect(transport.requests.find(({ method }) => method === "session/queue/retry")).toEqual({ method: "session/queue/retry", params: { sessionId: nativeSession.id, queueItemId: "queue-1" } })
		} finally { client.dispose() }
	})

	test("existing direct-text steering keeps its request shape", async () => {
		const { client, transport } = await setup()
		try {
			await client.session.steer({ sessionId: nativeSession.id, parts: [{ type: "text", text: "Direct steer" }] })
			expect(transport.requests.find(({ method }) => method === "turn/steer")?.params).toEqual({
				sessionId: nativeSession.id, expectedTurnId: nativeTurnInProgress.id,
				input: [{ type: "text", text: "Direct steer" }], idempotencyKey: expect.any(String),
			})
		} finally { client.dispose() }
	})
})


test("queue recovery preserves host provenance and complete Native input together", async () => {
 const { client, transport } = await setup()
 try {
  const origin = { eventId: "host-event", source: "agent" as const, sender: "child", delivery: "followUp" as const }
  transport.keptQueued = true
  transport.keptEntry = { ...entry, recoveryRequired: true, ...{ origin } }
  const result = await client.session.queue.steer({ sessionId: nativeSession.id, queueItemId: entry.queueItemId, expectedTurnId: "stale" })
  expect(result.data).toEqual({ outcome: "keptQueued", entry: { ...entry, recoveryRequired: true, origin } })
 } finally { client.dispose() }
})
