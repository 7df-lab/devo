import { userMessageText } from "./native-item"
import { promptInputs } from "./skills"
import { sessionUsageFromProtocol } from "./native-usage"
import { describe, expect, test } from "bun:test"
import { buildAutomationPromptParts } from "../../../../src/main/automation/prompt"
import {
	DESKTOP_INITIALIZE_PARAMS,
	createDevoClient,
	type DevoNativeTransport,
	type DevoNativeTransportEvent,
} from "./client"

class FakeNativeTransport implements DevoNativeTransport {
	readonly requests: Array<{ method: string; params: unknown; directory?: string }> = []
	readonly responses: Array<{ id: string | number; result: unknown }> = []
	private listeners: Array<(event: DevoNativeTransportEvent) => void> = []
	subscriptionCreateHook?: () => void
	beforePushResponse?: () => void
	pendingControlRequests: unknown[] = []
	subscriptionCursors: Array<{ streamId: string; seq: number }> = []
	subscriptionSnapshots: unknown[] = []
	subscriptionReplay: unknown[] = []
	sessionItems: unknown[] = []
	resumeSession?: unknown
	resumeRecovery?: unknown

	async request(method: string, params?: unknown, directory?: string): Promise<unknown> {
		this.requests.push({ method, params, directory })
		switch (method) {
			case "initialize":
				return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
			case "session/archive":
				return { session: { ...nativeSession, status: "idle", archived: (params as { archived: boolean }).archived } }
			case "session/new":
				return { session: nativeSession }
			case "session/list":
				return { data: [nativeSession], nextCursor: null }
			case "subscription/create":
				this.subscriptionCreateHook?.()
				return {
					subscriptionId: `sub-${this.requests.length}`,
					cursors: this.subscriptionCursors,
					pendingControlRequests: this.pendingControlRequests,
					snapshots: this.subscriptionSnapshots,
					replay: this.subscriptionReplay,
				}
			case "subscription/ack":
				return { serverTimeMs: 1 }
			case "skill/list":
				return { skills: [nativeSkill] }
			case "skill/set_enabled":
				return { skills: [{ ...nativeSkill, enabled: false }] }
			case "mcp/list":
				return { servers: [{ name: "docs", status: "connected", toolCount: 2 }] }
			case "mcp/tools":
				return {
					tools: [{ name: "get_time", description: "Current time" }],
				}
			case "workspace/changes/read":
				return { views: [nativeWorkspaceView] }
			case "turn/start":
				return { turn: nativeTurnInProgress }
			case "session/recover":
				return { disposition: "resumed", turn: nativeTurnInProgress }
			case "turn/recovery/read":
				return { recovery: this.resumeRecovery ?? null }
			case "session/interrupt":
				return { interrupted: true }
			case "session/queue/push":
				if (
					typeof (params as { input?: Array<{ text?: string }> })?.input?.[0]?.text ===
						"string" &&
					(params as { input: Array<{ text: string }> }).input[0]?.text === "queue me"
				) {
					return {
						outcome: "queued",
						entry: {
							queueItemId: "queue-1",
							position: 0,
							preview: "queue me",
							input: [{ type: "text", text: "queue me" }],
							enqueuedAt: "2026-08-22T00:00:00Z",
						},
					}
				}
				this.beforePushResponse?.()
				return { outcome: "started", turn: nativeTurnInProgress }
			case "session/queue/list":
				return { entries: [] }
			case "session/queue/update":
				return {
					entry: {
						queueItemId: "queue-1",
						position: 0,
						preview: "updated",
						input: [{ type: "text", text: "updated" }],
						enqueuedAt: "2026-08-22T00:00:00Z",
					},
				}
			case "session/queue/remove":
				return {}
			case "turn/steer":
				return { outcome: "injected", itemId: "item-steer-1" }
			case "session/message/edit":
				return editedMessageResult
			case "session/resume":
				return {
					session: this.resumeSession ?? nativeSession,
					lastContextOccupancy: nativeOccupancy,
					...(this.resumeRecovery ? { recovery: this.resumeRecovery } : {}),
				}
			case "session/items/list":
				return { data: this.sessionItems, nextCursor: null }
			case "context/usage/read":
				return { occupancy: nativeOccupancy }
			default:
				throw new Error(`unexpected request ${method}`)
		}
	}

	async respond(id: string | number, result: unknown): Promise<void> {
		this.responses.push({ id, result })
	}

	subscribe(listener: (event: DevoNativeTransportEvent) => void): () => void {
		this.listeners.push(listener)
		return () => {
			this.listeners = this.listeners.filter((candidate) => candidate !== listener)
		}
	}

	connected(): boolean {
		return true
	}

	emit(event: DevoNativeTransportEvent): void {
		for (const listener of this.listeners) listener(event)
	}
}

const nativeSkill = {
	id: "review",
	name: "review",
	description: "Review code",
	path: "/skills/review",
	enabled: true,
	source: "User",
	scope: "user",
}

const nativeWorkspaceView = {
	scope: "uncommitted",
	status: "ready",
	workspaceRoot: "/repo",
	base: { kind: "branch", baseBranch: "main", mergeBase: "abc123", head: "def456" },
	coverage: "git_visible",
	attribution: "git_working_tree",
	changeSetStatus: "finalized",
	files: [
		{
			path: "a",
			status: "modified",
			additions: 1,
			deletions: 1,
			binary: false,
			diffTruncated: false,
			oldText: "old\n",
			newText: "new\n",
		},
	],
	stats: { filesChanged: 1, additions: 1, deletions: 1 },
	unifiedDiff: "diff --git a/a b/a\n",
	warnings: [],
	generatedAt: "2026-08-22T00:00:00Z",
}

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

const nativeTurnCompleted = {
	...nativeTurnInProgress,
	status: "completed",
	completedAt: "2026-08-24T00:00:08Z",
}

const editedMessageResult = {
	editState: "accepted",
	replacementTurnId: "turn-2",
	item: {
		id: "item-user-edited",
		sessionId: nativeSession.id,
		turnId: "turn-2",
		revision: 2,
		seq: 1,
		state: "completed",
		createdAt: "2026-08-24T00:00:10.000Z",
		updatedAt: "2026-08-24T00:00:10.000Z",
		item: {
			type: "userMessage",
			content: [{ type: "text", text: "edited" }],
			entry: "turnStart",
		},
	},
}

const nativeOccupancy = {
	totalTokens: 100_000,
	contextWindowTokens: 200_000,
	categories: [
		{ id: "base", tokens: 10_000, shareBps: 1000 },
		{ id: "skills", tokens: 5_000, shareBps: 500 },
		{ id: "toolsBuiltin", tokens: 20_000, shareBps: 2000 },
		{ id: "toolsMcp", tokens: 15_000, shareBps: 1500 },
		{ id: "conversation", tokens: 50_000, shareBps: 5000 },
	],
}

const approvalItem = {
	type: "approval",
	approvalId: "approval-1",
	actionSummary: "Run cargo test",
	justification: "Verify the change",
	resource: "process",
	availableScopes: ["once", "session", "commandPrefixPersist"],
	commandPattern: ["cargo", "test", "*"],
	commandPrefix: ["cargo", "test"],
	target: { kind: "command", command: "cargo test -p devo-server" },
}

const approvalEnvelope = {
	id: "item-approval-1",
	sessionId: "session-1",
	turnId: "turn-1",
	revision: 1,
	seq: 1,
	state: "waiting",
	createdAt: "2026-08-22T00:00:01Z",
	updatedAt: "2026-08-22T00:00:01Z",
	item: approvalItem,
}

const userInputItem = {
	type: "userInputRequest",
	requestId: "input-1",
	questions: [
		{
			id: "environment",
			header: "Environment",
			question: "Where should this run?",
			isOther: false,
			isSecret: false,
			options: [{ label: "Local", description: "Use this machine" }],
		},
	],
}

const userInputEnvelope = {
	id: "item-input-1",
	sessionId: "session-1",
	turnId: "turn-1",
	revision: 1,
	seq: 1,
	state: "waiting",
	createdAt: "2026-08-22T00:00:02Z",
	updatedAt: "2026-08-22T00:00:02Z",
	item: userInputItem,
}

async function nextPayloadOfType(stream: AsyncIterator<any>, type: string): Promise<any> {
	const deadline = Date.now() + 1_000
	while (Date.now() < deadline) {
		const result = await Promise.race([
			stream.next(),
			new Promise<IteratorResult<any>>((resolve) =>
				setTimeout(() => resolve({ done: false, value: { payload: { type: "timeout" } } }), 25),
			),
		])
		if (result.value?.payload?.type === type) return result.value.payload
	}
	throw new Error(`timed out waiting for ${type}`)
}

describe("Native desktop SDK interactions", () => {
	test("only argument-free recovery calls session/recover", async () => {
		const transport = new FakeNativeTransport()
		const recovery = { turnId: nativeTurnInProgress.id, revision: 4, attempt: 1, reason: "Provider unavailable" }
		transport.resumeRecovery = recovery
		const client = createDevoClient({ transport })
		expect(await client.turnRecovery.read(nativeSession.id)).toEqual({ recovery })
		// JavaScript callers may bypass the typed SDK signature.
		await expect(Reflect.apply(client.turnRecovery.recover, client.turnRecovery,
			[nativeSession.id, "recover-key", [{ type: "text", text: "unexpected" }]])).rejects.toThrow("does not accept arguments")
		await client.turnRecovery.recover(nativeSession.id, "waiting-key")
		await client.session.promptAsync({ sessionId: nativeSession.id, parts: promptInputs("Fresh request") })
		expect(transport.requests.filter(({ method }) =>
			["session/recover", "session/queue/push", "turn/resume", "session/interrupt"].includes(method))
			.map(({ method, params }) => ({ method, params }))).toEqual([
			{ method: "session/recover", params: { sessionId: nativeSession.id, idempotencyKey: "waiting-key" } },
			{ method: "session/queue/push", params: {
				sessionId: nativeSession.id, idempotencyKey: expect.any(String),
				input: [{ type: "text", text: "Fresh request" }],
			} },
		])
		client.dispose()
	})

	test("project event consumers subscribe to a lightweight Native folder roster", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })

		await client.event.subscribe()

		expect(transport.requests).toEqual([
			{ method: "initialize", params: DESKTOP_INITIALIZE_PARAMS, directory: "/repo" },
			{
				method: "subscription/create",
				params: {
					selectors: [{ kind: "sessionsByCwd", cwd: "/repo" }],
					includeSnapshot: true,
					replay: "snapshotOnly",
					after: [],
				},
				directory: "/repo",
			},
		])
	})

	test("initializes and uses Native session RPC wire shapes", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })

		const created = await client.session.create()
		const listed = await client.session.list({ limit: 10 })

		expect(created.data.id).toBe("session-1")
		expect(listed.data.map((session: any) => session.id)).toEqual(["session-1"])
		expect(transport.requests).toEqual([
			{ method: "initialize", params: DESKTOP_INITIALIZE_PARAMS, directory: "/repo" },
			{
				method: "session/new",
				params: { cwd: "/repo", idempotencyKey: expect.any(String) },
				directory: "/repo",
			},
			{
				method: "subscription/create",
				params: {
					selectors: [{ kind: "session", sessionId: "session-1" }],
					includeSnapshot: true,
					replay: "snapshotOnly",
					after: [],
				},
				directory: "/repo",
			},
			{
				method: "session/list",
				params: { cwds: ["/repo"], limit: 10 },
				directory: "/repo",
			},
		])
	})

	test("explicit skill refresh bypasses the cached catalog for this workspace", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		expect(await client.app.skills({ forceReload: true })).toEqual({ data: [nativeSkill] })
		expect(transport.requests.at(-1)).toEqual({
			method: "skill/list", params: { cwd: "/repo", forceReload: true }, directory: "/repo",
		})
	})

	test("uses Native skill, MCP, and workspace diff RPCs", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })

		expect((await client.app.skills()).data).toEqual([nativeSkill])
		expect((await client.mcp.list()).data).toEqual([
			{ name: "docs", status: "connected", toolCount: 2 },
		])
		expect((await client.mcp.tools({ name: "docs" })).data).toEqual([
			{ name: "get_time", description: "Current time" },
		])
		expect((await client.app.setSkillEnabled({ path: "/skills/review", enabled: false })).data).toEqual([
			{ ...nativeSkill, enabled: false },
		])
		expect((await client.session.diff({ sessionId: "session-1" })).data).toEqual([
			{ diff: "diff --git a/a b/a\n" },
		])
		expect(transport.requests.slice(1)).toEqual([
			{
				method: "skill/list",
				params: { cwd: "/repo", forceReload: false },
				directory: "/repo",
			},
			{ method: "mcp/list", params: {}, directory: "/repo" },
			{ method: "mcp/tools", params: { name: "docs" }, directory: "/repo" },
			{
				method: "skill/set_enabled",
				params: { path: "/skills/review", enabled: false, cwd: "/repo" },
				directory: "/repo",
			},
			{
				method: "workspace/changes/read",
				params: {
					sessionId: "session-1",
					scopes: ["uncommitted"],
					diffDetail: "full",
					maxDiffBytes: 2_000_000,
				},
				directory: "/repo",
			},
		])
	})

	test("returns canonical camelCase workspace views without reshaping", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })

		const result = await client.workspace.changes.read({
			sessionId: "session-1",
			scopes: ["uncommitted"],
		})

		expect(result.data).toEqual({ views: [nativeWorkspaceView] })
	})

	test("registers approval before the item event and responds to its JSON-RPC id", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		transport.emit({
			type: "request",
			id: 41,
			method: "approval/command/request",
			params: approvalItem,
		})
		transport.emit({
			type: "notification",
			method: "item/started",
			params: { item: approvalEnvelope },
		})

		const asked = await nextPayloadOfType(stream, "permission.asked")
		expect(asked.properties).toEqual({
			id: "approval-1",
			sessionId: "session-1",
			permission: "Run cargo test",
			metadata: {
				tool: "process",
				command: "cargo test -p devo-server",
				path: undefined,
				host: undefined,
				justification: "Verify the change",
				resource: "process",
				target: "cargo test -p devo-server",
				availableScopes: ["once", "session", "commandPrefixPersist"],
				commandPattern: ["cargo", "test", "*"],
				commandPrefix: ["cargo", "test"],
				answerable: true,
			},
		})

		await client.permission.reply({
			requestId: "approval-1",
			reply: "commandPrefixPersist",
		})
		expect(transport.responses).toEqual([
			{
				id: 41,
				result: {
					requestId: "approval-1",
					decision: {
						decision: "approved",
						scope: "commandPrefixPersist",
						decisionSource: "user",
						decidedAt: expect.any(String),
					},
				},
			},
		])
	})

	test("registers user input before the item event and returns matching answers", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		transport.emit({ type: "request", id: "rpc-input", method: "userInput/request", params: userInputItem })
		transport.emit({
			type: "notification",
			method: "item/started",
			params: { item: userInputEnvelope },
		})

		const asked = await nextPayloadOfType(stream, "question.asked")
		expect(asked.properties).toEqual({
			id: "input-1",
			sessionId: "session-1",
			questions: [
				{
					id: "environment",
					header: "Environment",
					question: "Where should this run?",
					isOther: false,
					isSecret: false,
					options: [{ label: "Local", description: "Use this machine" }],
				},
			],
		})

		await client.question.reply({ requestId: "input-1", answers: [["Local"]] })
		expect(transport.responses).toEqual([
			{
				id: "rpc-input",
				result: {
					requestId: "input-1",
					answers: { environment: { answers: ["Local"] } },
				},
			},
		])
	})

	test("closes user input when another controller completes its item", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		transport.emit({ type: "request", id: 51, method: "userInput/request", params: userInputItem })
		transport.emit({ type: "notification", method: "item/started", params: { item: userInputEnvelope } })
		await nextPayloadOfType(stream, "question.asked")
		transport.emit({
			type: "notification",
			method: "item/completed",
			params: {
				item: {
					...userInputEnvelope,
					revision: 2,
					state: "completed",
					item: { ...userInputItem, answers: { environment: { answers: ["Local"] } } },
				},
			},
		})

		expect((await nextPayloadOfType(stream, "question.replied")).properties).toEqual({
			sessionId: "session-1",
			requestId: "input-1",
		})
		await client.question.reply({ requestId: "input-1", answers: [["Local"]] })
		expect(transport.responses).toEqual([])
	})

	test("restores an answerable pending approval during subscription creation", async () => {
		const transport = new FakeNativeTransport()
		transport.pendingControlRequests = [
			{ requestId: "approval-1", kind: "approvalCommand", item: approvalEnvelope },
		]
		transport.subscriptionCreateHook = () => {
			transport.emit({
				type: "request",
				id: "reissued-approval",
				method: "approval/command/request",
				params: approvalItem,
			})
		}
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		await client.session.create()
		const asked = await nextPayloadOfType(stream, "permission.asked")
		expect(asked.properties.id).toBe("approval-1")
		expect(asked.properties.metadata.answerable).toBe(true)
		await client.permission.reply({ requestId: "approval-1", reply: "once" })
		expect(transport.responses[0]?.id).toBe("reissued-approval")
	})

	test("reconnects a live user-input request during subscription creation", async () => {
		const transport = new FakeNativeTransport()
		transport.pendingControlRequests = [
			{ requestId: "input-1", kind: "userInput", item: userInputEnvelope },
		]
		transport.subscriptionCreateHook = () => {
			transport.emit({
				type: "request",
				id: "reissued-input",
				method: "userInput/request",
				params: userInputItem,
			})
		}
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		await client.session.create()
		const asked = await nextPayloadOfType(stream, "question.asked")
		expect(asked.properties).toEqual({
			id: "input-1",
			sessionId: "session-1",
			questions: [
				{
					id: "environment",
					header: "Environment",
					question: "Where should this run?",
					isOther: false,
					isSecret: false,
					options: [{ label: "Local", description: "Use this machine" }],
				},
			],
		})
		await client.question.reply({ requestId: "input-1", answers: [["Local"]] })
		expect(transport.responses[0]?.id).toBe("reissued-input")
	})

	test("reconnects a waiting approval only with a live reverse RPC", async () => {
		const transport = new FakeNativeTransport()
		transport.sessionItems = [approvalEnvelope]
		transport.pendingControlRequests = [
			{ requestId: "approval-1", kind: "approvalCommand", item: approvalEnvelope },
		]
		transport.subscriptionCreateHook = () => {
			transport.emit({
				type: "request",
				id: "reissued-approval",
				method: "approval/command/request",
				params: approvalItem,
			})
		}
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		await client.session.messages({ sessionId: "session-1" })
		const asked = await nextPayloadOfType(stream, "permission.asked")
		expect(asked.properties.id).toBe("approval-1")
		expect(asked.properties.sessionId).toBe("session-1")
		expect(asked.properties.metadata.availableScopes).toEqual([
			"once",
			"session",
			"commandPrefixPersist",
		])
		expect(asked.properties.metadata.answerable).toBe(true)
		await client.permission.reply({ requestId: "approval-1", reply: "once" })
		expect(transport.responses[0]?.id).toBe("reissued-approval")
	})

	test("ignores non-canonical snake_case approval scopes on live requests", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		transport.emit({ type: "request", id: 12, method: "approval/command/request", params: approvalItem })
		transport.emit({ type: "notification", method: "item/started", params: { item: {
			...approvalEnvelope,
			item: { ...approvalItem, availableScopes: ["once", "path_prefix", "command_prefix_persist"] },
		} } })
		const asked = await nextPayloadOfType(stream, "permission.asked")
		expect(asked.properties.metadata.availableScopes).toEqual(["once"])
	})

	test("historical interactions without live channels never prompt after restart", async () => {
		const transport = new FakeNativeTransport()
		transport.sessionItems = [approvalEnvelope, userInputEnvelope].flatMap(item => [
			item, { ...item, revision: 2, state: "interrupted" },
		])
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.messages({ sessionId: "session-1" })
		transport.emit({ type: "notification", method: "session/statusChanged", params: { sessionId: "session-1", status: "idle" } })
		const seen: string[] = []
		for (;;) {
			const { value, done } = await stream.next()
			if (done || value.payload.type === "session.status") break
			if (value.payload.type.endsWith(".asked")) seen.push(value.payload.type)
		}
		expect(seen).toEqual([])
		await client.permission.reply({ requestId: "approval-1", reply: "once" })
		await client.question.reply({ requestId: "input-1", answers: [["Local"]] })
		expect(transport.responses).toEqual([])
		client.dispose()
	})

	test("a question waits for its channel and interrupted controls reject late responses", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		transport.emit({ type: "notification", method: "item/started", params: { item: userInputEnvelope } })
		transport.emit({ type: "request", id: 1, method: "userInput/request", params: userInputItem })
		await nextPayloadOfType(stream, "question.asked")
		transport.emit({ type: "request", id: 2, method: "approval/command/request", params: approvalItem })
		transport.emit({ type: "notification", method: "item/started", params: { item: approvalEnvelope } })
		await nextPayloadOfType(stream, "permission.asked")
		for (const item of [userInputEnvelope, approvalEnvelope]) {
			transport.emit({ type: "notification", method: "item/completed", params: {
				item: { ...item, revision: 2, state: "interrupted" },
			} })
		}
		expect((await nextPayloadOfType(stream, "question.replied")).properties.requestId).toBe("input-1")
		expect((await nextPayloadOfType(stream, "permission.replied")).properties.requestId).toBe("approval-1")
		await client.permission.reply({ requestId: "approval-1", reply: "once" })
		await client.question.reply({ requestId: "input-1", answers: [["Local"]] })
		expect(transport.responses).toEqual([])
		client.dispose()
	})

	for (const reason of ["resolved", "disconnect", "terminal"]) {
		test("live controls disappear on " + reason + " without deciding", async () => {
			const transport = new FakeNativeTransport()
			const client = createDevoClient({ directory: "/repo", transport })
			const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
			transport.emit({ type: "request", id: 22, method: "approval/command/request", params: approvalItem })
			transport.emit({ type: "notification", method: "item/started", params: { item: approvalEnvelope } })
			await nextPayloadOfType(stream, "permission.asked")
			if (reason === "resolved") {
				transport.emit({ type: "notification", method: "serverRequest/resolved", params: {
					sessionId: "session-1", requestId: "approval-1", turnId: "turn-1",
				} })
			} else if (reason === "terminal") {
				transport.emit({ type: "notification", method: "turn/completed", params: { turn: nativeTurnCompleted } })
			} else {
				transport.emit({ type: "closed", error: "transport stopped" })
			}
			const sent = transport.responses.length
			await client.permission.reply({ requestId: "approval-1", reply: "once" })
			expect(transport.responses).toHaveLength(sent)
			if (reason !== "disconnect") transport.emit({ type: "closed", error: "end test" })
			expect((await nextPayloadOfType(stream, "permission.replied")).properties).toEqual({
				sessionId: "session-1", requestId: "approval-1",
			})
			client.dispose()
		})
	}

	test("disconnect clears stale interactions and creates a fresh event stream", async () => {
		const transport = new FakeNativeTransport()
		transport.subscriptionCursors = [{ streamId: "session:session-1", seq: 7 }]
		const client = createDevoClient({ directory: "/repo", transport })
		const oldStream = (await client.global.event()).stream[Symbol.asyncIterator]()
		transport.emit({ type: "request", id: 9, method: "approval/permission/request", params: approvalItem })

		transport.emit({ type: "closed", error: "transport stopped" })
		expect((await oldStream.next()).done).toBe(true)
		await client.permission.reply({ requestId: "approval-1", reply: "once" })
		expect(transport.responses).toEqual([])

		const newStream = (await client.global.event()).stream[Symbol.asyncIterator]()
		expect(newStream).not.toBe(oldStream)
		expect(transport.requests.filter((request) => request.method === "initialize")).toHaveLength(2)
		expect(
			transport.requests.filter((request) => request.method === "subscription/create").at(-1)?.params,
		).toEqual({
			selectors: [{ kind: "sessionsByCwd", cwd: "/repo" }],
			includeSnapshot: true,
			replay: "snapshotOnly",
			after: [],
		})
	})

	test("does not duplicate user message text across item started and completed", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		const text = "让我们聊会天，随便聊会。"
		const envelope = {
			id: "item-user-1",
			sessionId: "session-1",
			turnId: "turn-1",
			revision: 1,
			seq: 1,
			state: "running",
			createdAt: "2026-08-22T00:00:03Z",
			updatedAt: "2026-08-22T00:00:03Z",
			item: {
				type: "userMessage",
				content: [{ type: "text", text }],
				entry: "turnStart",
			},
		}

		transport.emit({
			type: "notification",
			method: "item/started",
			params: { item: envelope },
		})
		transport.emit({
			type: "notification",
			method: "item/completed",
			params: { item: { ...envelope, revision: 2, state: "completed" } },
		})

		const texts: string[] = []
		const deadline = Date.now() + 1_000
		while (Date.now() < deadline) {
			const result = await Promise.race([
				stream.next(),
				new Promise<IteratorResult<any>>((resolve) =>
					setTimeout(() => resolve({ done: false, value: { payload: { type: "timeout" } } }), 25),
				),
			])
			if (result.value?.payload?.type === "item.updated") {
				const info = result.value.payload.properties.info
				const content = info?.item?.content
				const partText = Array.isArray(content)
					? content.map((part: any) => part?.text ?? "").join("\n")
					: ""
				if (partText) texts.push(partText)
			}
			if (result.value?.payload?.type === "timeout" && texts.length > 0) break
		}

		expect(texts.at(-1)).toBe(text)
		expect(texts.some((part) => part === `${text}${text}`)).toBe(false)
	})

	test("completes a write tool when the matching FileChange item finishes", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		const callId = "write-1"
		transport.emit({
			type: "notification",
			method: "item/started",
			params: {
				item: {
					id: "item-write-call",
					sessionId: "session-1",
					turnId: "turn-1",
					revision: 1,
					seq: 2,
					state: "running",
					item: {
						type: "toolCall",
						callId,
						toolName: "write",
						source: "builtin",
						input: { path: "C:/Users/lenovo/Desktop/from-devo.txt", content: "hi" },
					},
				},
			},
		})
		transport.emit({
			type: "notification",
			method: "item/completed",
			params: {
				item: {
					id: "item-write-change",
					sessionId: "session-1",
					turnId: "turn-1",
					revision: 1,
					seq: 3,
					state: "completed",
					item: {
						type: "fileChange",
						callId,
						changes: [
							{
								path: "C:/Users/lenovo/Desktop/from-devo.txt",
								change: { type: "add", content: "hi" },
							},
						],
					},
				},
			},
		})

		let status = ""
		const deadline = Date.now() + 1_000
		while (Date.now() < deadline) {
			const result = await Promise.race([
				stream.next(),
				new Promise<IteratorResult<any>>((resolve) =>
					setTimeout(() => resolve({ done: false, value: { payload: { type: "timeout" } } }), 25),
				),
			])
			const payload = result.value?.payload
			if (payload?.type === "item.updated") {
				const info = payload.properties.info
				if (info?.item?.type === "fileChange" && info?.item?.callId === callId) {
					status = info.state ?? ""
					if (status === "completed") break
				}
			}
			if (payload?.type === "timeout" && status) break
		}

		expect(status).toBe("completed")
	})

	test("maps a FileChange Update completion to edit with unifiedDiff", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		const callId = "edit-update-1"
		const unifiedDiff = [
			"diff --git a/src/lib.rs b/src/lib.rs",
			"--- a/src/lib.rs",
			"+++ b/src/lib.rs",
			"@@ -1 +1,2 @@",
			" keep",
			"+added",
		].join("\n")

		transport.emit({
			type: "notification",
			method: "item/completed",
			params: {
				item: {
					id: "item-edit-change",
					sessionId: "session-1",
					turnId: "turn-1",
					revision: 1,
					seq: 2,
					state: "completed",
					item: {
						type: "fileChange",
						callId,
						changes: [
							{
								path: "/repo/src/lib.rs",
								change: { type: "update", unifiedDiff },
							},
						],
					},
				},
			},
		})

		let info: any
		const deadline = Date.now() + 1_000
		while (Date.now() < deadline) {
			const result = await Promise.race([
				stream.next(),
				new Promise<IteratorResult<any>>((resolve) =>
					setTimeout(() => resolve({ done: false, value: { payload: { type: "timeout" } } }), 25),
				),
			])
			const payload = result.value?.payload
			if (payload?.type === "item.updated") {
				const next = payload.properties.info
				if (next?.item?.callId === callId && next?.item?.type === "fileChange") {
					info = next
					if (next.state === "completed") break
				}
			}
			if (payload?.type === "timeout" && info) break
		}

		expect({
			type: info?.item?.type,
			status: info?.state,
			path: info?.item?.changes?.[0]?.path,
			changeType: info?.item?.changes?.[0]?.change?.type,
			unifiedDiff: info?.item?.changes?.[0]?.change?.unifiedDiff,
		}).toEqual({
			type: "fileChange",
			status: "completed",
			path: "/repo/src/lib.rs",
			changeType: "update",
			unifiedDiff,
		})
	})

	test("preserves edit oldString/newString when FileChange Update completes", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		const callId = "edit-merge-1"
		const unifiedDiff = "@@\n-old\n+new\n"

		transport.emit({
			type: "notification",
			method: "item/started",
			params: {
				item: {
					id: "item-edit-call",
					sessionId: "session-1",
					turnId: "turn-1",
					revision: 1,
					seq: 2,
					state: "running",
					item: {
						type: "toolCall",
						callId,
						toolName: "edit",
						source: "builtin",
						input: {
							path: "/repo/a.ts",
							oldString: "old",
							newString: "new",
						},
					},
				},
			},
		})
		transport.emit({
			type: "notification",
			method: "item/completed",
			params: {
				item: {
					id: "item-edit-change",
					sessionId: "session-1",
					turnId: "turn-1",
					revision: 1,
					seq: 3,
					state: "completed",
					item: {
						type: "fileChange",
						callId,
						changes: [
							{
								path: "/repo/a.ts",
								change: { type: "update", unifiedDiff },
							},
						],
					},
				},
			},
		})

		let callInfo: any
		let changeInfo: any
		const deadline = Date.now() + 1_000
		while (Date.now() < deadline) {
			const result = await Promise.race([
				stream.next(),
				new Promise<IteratorResult<any>>((resolve) =>
					setTimeout(() => resolve({ done: false, value: { payload: { type: "timeout" } } }), 25),
				),
			])
			const payload = result.value?.payload
			if (payload?.type === "item.updated") {
				const next = payload.properties.info
				if (next?.item?.callId === callId && next?.item?.type === "toolCall") callInfo = next
				if (next?.item?.callId === callId && next?.item?.type === "fileChange") {
					changeInfo = next
					if (next.state === "completed") break
				}
			}
			if (payload?.type === "timeout" && changeInfo) break
		}

		expect({
			tool: callInfo?.item?.toolName,
			oldString: callInfo?.item?.input?.oldString,
			newString: callInfo?.item?.input?.newString,
			unifiedDiff: changeInfo?.item?.changes?.[0]?.change?.unifiedDiff,
			changeType: changeInfo?.item?.changes?.[0]?.change?.type,
		}).toEqual({
			tool: "edit",
			oldString: "old",
			newString: "new",
			unifiedDiff,
			changeType: "update",
		})
	})

	test("projects history ToolResult files/diff metadata into an edit tool part", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		const callId = "history-edit-1"
		const unifiedDiff = [
			"diff --git a/hello.py b/hello.py",
			"--- a/hello.py",
			"+++ b/hello.py",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n")

		transport.emit({
			type: "notification",
			method: "item/completed",
			params: {
				item: {
					id: "item-history-edit",
					sessionId: "session-1",
					turnId: "turn-1",
					revision: 1,
					seq: 2,
					state: "completed",
					item: {
						type: "toolResult",
						callId,
						isError: false,
						truncated: false,
						output: {
							diff: unifiedDiff,
							files: [
								{
									filePath: "C:/Users/lenovo/Desktop/hello.py",
									kind: "update",
									additions: 1,
									deletions: 1,
									oldContent: "old\n",
									preContent: "old\n",
									postContent: "new\n",
									content: "new\n",
								},
							],
						},
					},
				},
			},
		})

		let info: any
		const deadline = Date.now() + 1_000
		while (Date.now() < deadline) {
			const result = await Promise.race([
				stream.next(),
				new Promise<IteratorResult<any>>((resolve) =>
					setTimeout(() => resolve({ done: false, value: { payload: { type: "timeout" } } }), 25),
				),
			])
			const payload = result.value?.payload
			if (payload?.type === "item.updated") {
				const next = payload.properties.info
				if (next?.item?.callId === callId && next?.item?.type === "toolResult") {
					info = next
					if (next.state === "completed") break
				}
			}
			if (payload?.type === "timeout" && info) break
		}

		expect({
			type: info?.item?.type,
			callId: info?.item?.callId,
			diff: info?.item?.output?.diff,
			filePath: info?.item?.output?.files?.[0]?.filePath,
		}).toEqual({
			type: "toolResult",
			callId,
			diff: unifiedDiff,
			filePath: "C:/Users/lenovo/Desktop/hello.py",
		})
	})

	test("uses displayContent for read ToolResult instead of stringifying Mixed output", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		const callId = "read-1"
		const displayContent = "<path>hello.py</path>\n<content>\n1: def main():\n2:    pass\n</content>"

		transport.emit({
			type: "notification",
			method: "item/completed",
			params: {
				item: {
					id: "item-read",
					sessionId: "session-1",
					turnId: "turn-1",
					revision: 1,
					seq: 2,
					state: "completed",
					item: {
						type: "toolResult",
						callId,
						isError: false,
						truncated: false,
						displayContent,
						output: {
							output: displayContent,
							preview: "def main",
							truncated: false,
						},
					},
				},
			},
		})

		let info: any
		const deadline = Date.now() + 1_000
		while (Date.now() < deadline) {
			const result = await Promise.race([
				stream.next(),
				new Promise<IteratorResult<any>>((resolve) =>
					setTimeout(() => resolve({ done: false, value: { payload: { type: "timeout" } } }), 25),
				),
			])
			const payload = result.value?.payload
			if (payload?.type === "item.updated") {
				const next = payload.properties.info
				if (next?.item?.callId === callId && next?.item?.type === "toolResult") {
					info = next
					if (next.state === "completed") break
				}
			}
			if (payload?.type === "timeout" && info) break
		}

		expect({
			output: info?.item?.displayContent,
			hasRealNewline: typeof info?.item?.displayContent === "string" && info.item.displayContent.includes("\n"),
			notJsonBlob:
				typeof info?.item?.displayContent === "string" && !info.item.displayContent.trim().startsWith("{"),
		}).toEqual({
			output: displayContent,
			hasRealNewline: true,
			notJsonBlob: true,
		})
	})

	test("a planning request retains its selector in history and edits without attaching it to recovery or the next prompt", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const sessionId = nativeSession.id
		await client.session.create()
		const parts = promptInputs("Modify the config", "plan")
		const text = userMessageText({
			...editedMessageResult.item,
			item: { type: "userMessage", content: parts, entry: "turnStart" },
		})
		expect(text).toBe("/plan Modify the config")
		await client.session.promptAsync({ sessionId, parts })
		await client.session.editMessage({ sessionId, itemId: "item-user-1", text: text + " safely" })
		await client.turnRecovery.recover(sessionId, "recover")
		await client.session.promptAsync({ sessionId, parts: promptInputs("Implement it") })
		const inputs = transport.requests
			.filter(({ method }) => ["session/queue/push", "session/message/edit", "session/recover", "session/metadata/update"].includes(method))
			.map(({ method, params }) => {
				const request = params as { input?: unknown; content?: unknown }
				return [method, request.input ?? request.content]
			})
		const skill = { type: "skill", name: "plan" }
		expect(inputs).toEqual([
			["session/queue/push", [{ type: "text", text: "Modify the config" }, skill]],
			["session/message/edit", [{ type: "text", text: "Modify the config safely" }, skill]],
			["session/recover", undefined],
			["session/queue/push", [{ type: "text", text: "Implement it" }]],
		])
	})

	test("a disabled skill rejection never retries the task as plain text", async () => {
		const transport = new FakeNativeTransport()
		transport.beforePushResponse = () => { throw new Error("Skill disabled") }
		const client = createDevoClient({ directory: "/repo", transport })
		await client.session.create()
		await expect(client.session.promptAsync({
			sessionId: nativeSession.id,
			parts: promptInputs("Rewrite the config", "plan"),
		})).rejects.toThrow("Skill disabled")
		expect(transport.requests.filter(({ method }) => method === "session/queue/push")).toHaveLength(1)
	})

	test("delivers automation run guidance and task through the Native queue", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		await client.session.create()
		const parts = buildAutomationPromptParts("Review today's changes", "Daily review", "memory.md")

		await client.session.promptAsync({ sessionId: "session-1", parts })

		const requests = transport.requests.filter((request) => request.method === "session/queue/push")
		expect(requests).toEqual([{
			method: "session/queue/push",
			params: {
				sessionId: "session-1",
				input: [{ type: "text", text: `${parts[0].text}\nReview today's changes` }],
				idempotencyKey: expect.any(String),
			},
			directory: "/repo",
		}])
	})

	test("archive and restore persist through Native and emit updated chat metadata", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.create()
		for (const archived of [true, false]) {
			const params = { sessionId: nativeSession.id, archived }
			const result = await client.session.setArchived(params)
			expect(transport.requests.at(-1)).toEqual({ method: "session/archive", params, directory: "/repo" })
			expect(result.data).toMatchObject({ id: nativeSession.id, archived, title: nativeSession.title })
			expect((await nextPayloadOfType(stream, "session.updated")).properties.info).toEqual(result.data)
		}
		client.dispose()
	})

	test("only a live successful completion identifies a turn for a follow-up", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.create()
		for (const status of ["interrupted", "failed", "completed"]) {
			transport.emit({ type: "notification", method: "turn/started", params: { turn: nativeTurnInProgress } })
			let active = await nextPayloadOfType(stream, "session.activeTurn")
			if (!active.properties.turnId) active = await nextPayloadOfType(stream, "session.activeTurn")
			expect(active.properties.turnId).toBe(nativeTurnInProgress.id)
			transport.emit({ type: "notification", method: "turn/completed", params: { turn: { ...nativeTurnCompleted, status } } })
			const terminal = await nextPayloadOfType(stream, "session.activeTurn")
			expect(terminal.properties).toEqual({
				sessionId: nativeSession.id,
				turnId: null,
				...(status === "completed" ? { completedTurnId: nativeTurnCompleted.id } : {}),
			})
		}
		transport.emit({ type: "notification", method: "turn/completed", params: { turn: nativeTurnCompleted } })
		const duplicate = await nextPayloadOfType(stream, "session.activeTurn")
		expect(duplicate.properties).toEqual({ sessionId: nativeSession.id, turnId: null })
	})

	test("a late completion cannot retire a newer active turn or consume its follow-up", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.create()
		const sessionId = nativeSession.id
		const previous = { ...nativeTurnInProgress, id: "previous" }
		transport.emit({ type: "notification", method: "turn/started", params: { turn: previous } })
		expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({
			sessionId, turnId: previous.id,
		})
		transport.emit({
			type: "notification", method: "turn/statusChanged",
			params: { turnId: previous.id, status: "completed" },
		})
		expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({ sessionId, turnId: null })
		transport.emit({ type: "notification", method: "turn/started", params: { turn: nativeTurnInProgress } })
		expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({
			sessionId, turnId: nativeTurnInProgress.id,
		})

		transport.emit({
			type: "notification", method: "turn/completed",
			params: { turn: { ...nativeTurnCompleted, id: previous.id } },
		})
		expect((await client.session.status()).data[sessionId]).toEqual({ type: "busy" })
		transport.emit({ type: "notification", method: "turn/completed", params: { turn: nativeTurnCompleted } })
		expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({
			sessionId, turnId: null, completedTurnId: nativeTurnCompleted.id,
		})
	})

	for (const status of ["completed", "interrupted", "failed"]) {
		test(`turn/statusChanged ${status} ends steering and only a live success can offer one follow-up`, async () => {
			const transport = new FakeNativeTransport()
			const client = createDevoClient({ directory: "/repo", transport })
			const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
			await client.session.create()
			const sessionId = nativeSession.id
			const turnId = nativeTurnInProgress.id
			await client.session.promptAsync({ sessionId, parts: [{ type: "text", text: "Check this" }] })
			expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({ sessionId, turnId })

			transport.emit({ type: "notification", method: "turn/statusChanged", params: { turnId, status } })
			expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({ sessionId, turnId: null })
			expect((await client.session.status()).data[sessionId]).toEqual({ type: "idle" })
			await expect(client.session.steer({ sessionId, parts: [{ type: "text", text: "Wait" }] }))
				.rejects.toThrow("No active turn to steer")

			transport.emit({ type: "notification", method: "turn/completed", params: { turn: nativeTurnCompleted } })
			expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({
				sessionId, turnId: null, ...(status === "completed" ? { completedTurnId: turnId } : {}),
			})
			transport.emit({ type: "notification", method: "turn/completed", params: { turn: nativeTurnCompleted } })
			expect((await nextPayloadOfType(stream, "session.activeTurn")).properties).toEqual({ sessionId, turnId: null })
		})
	}

	for (const successor of [false, true]) {
		test(`late queue push reply cannot ${successor ? "replace a newer turn" : "revive a completed turn"}`, async () => {
			const transport = new FakeNativeTransport()
			const client = createDevoClient({ directory: "/repo", transport })
			const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
			await client.session.create()
			const sessionId = nativeSession.id
			const prompt = { sessionId, parts: [{ type: "text" as const, text: "Check this" }] }
			const next = { ...nativeTurnInProgress, id: "turn-2", sequence: 2 }
			transport.beforePushResponse = () => {
				transport.emit({ type: "notification", method: "turn/started", params: { turn: nativeTurnInProgress } })
				transport.emit({ type: "notification", method: "turn/completed", params: { turn: nativeTurnCompleted } })
				if (successor) transport.emit({ type: "notification", method: "turn/started", params: { turn: next } })
			}

			expect((await client.session.promptAsync(prompt)).data).toEqual({ outcome: "started", turnId: nativeTurnInProgress.id })
			const activeTurn = async () => (await nextPayloadOfType(stream, "session.activeTurn")).properties
			expect(await activeTurn()).toEqual({ sessionId, turnId: nativeTurnInProgress.id })
			expect(await activeTurn()).toEqual({ sessionId, turnId: null, completedTurnId: nativeTurnCompleted.id })
			if (successor) {
				expect(await activeTurn()).toEqual({ sessionId, turnId: next.id })
				expect((await client.session.status()).data[sessionId]).toEqual({ type: "busy" })
				await client.session.steer(prompt)
				expect(transport.requests.at(-1)).toMatchObject({ method: "turn/steer", params: { expectedTurnId: next.id } })
				transport.emit({ type: "notification", method: "turn/completed", params: { turn: { ...next, status: "completed" } } })
				expect(await activeTurn()).toEqual({ sessionId, turnId: null, completedTurnId: next.id })
			}
			expect((await client.session.status()).data[sessionId]).toEqual({ type: "idle" })
			await expect(client.session.steer(prompt)).rejects.toThrow("No active turn to steer")
		})
	}

	test("keeps the session busy after turn/start until turn/completed", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		await client.session.create()

		const result = await client.session.promptAsync({
			sessionId: "session-1",
			parts: [{ type: "text", text: "hello" }],
		})
		expect(result.data).toEqual({ outcome: "started", turnId: nativeTurnInProgress.id })

		expect(transport.requests.some((request) => request.method === "session/queue/push")).toBe(
			true,
		)
		expect((await client.session.status()).data["session-1"]).toEqual({ type: "busy" })

		transport.emit({
			type: "notification",
			method: "turn/completed",
			params: { turn: nativeTurnCompleted },
		})

		expect((await client.session.status()).data["session-1"]).toEqual({ type: "idle" })
	})

	test("turn/completed with turn.error emits session.error for Desktop UI", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.create()

		await client.session.promptAsync({
			sessionId: "session-1",
			parts: [{ type: "text", text: "hello" }],
		})

		transport.emit({
			type: "notification",
			method: "item/assistantMessage/delta",
			params: {
				sessionId: nativeSession.id,
				itemId: "item-assistant-1",
				delta: "partial",
			},
		})
		await nextPayloadOfType(stream, "item.updated")

		transport.emit({
			type: "notification",
			method: "turn/completed",
			params: {
				turn: {
					...nativeTurnInProgress,
					status: "failed",
					completedAt: "2026-08-24T00:00:08Z",
					error: {
						errorCode: "PROVIDER_TEMPORARY_FAILURE",
						message: "HTTP 429: rate limit exceeded",
						retryable: true,
					},
				},
			},
		})

		const errorEvent = await nextPayloadOfType(stream, "session.error")
		expect(errorEvent.properties).toEqual({
			sessionId: nativeSession.id,
			turnId: nativeTurnInProgress.id,
			error: {
				name: "PROVIDER_TEMPORARY_FAILURE",
				data: {
					message: "HTTP 429: rate limit exceeded",
					code: "PROVIDER_TEMPORARY_FAILURE",
				},
			},
		})

		const updated = await nextPayloadOfType(stream, "item.updated")
		expect(updated.properties.info.item?.type).toBe("assistantMessage")
		expect(updated.properties.info.state).toBe("failed")
		expect(updated.properties.info.item?.error).toEqual({
			name: "PROVIDER_TEMPORARY_FAILURE",
			data: {
				message: "HTTP 429: rate limit exceeded",
				code: "PROVIDER_TEMPORARY_FAILURE",
			},
		})

		// Follow-up completed projection without error must not wipe the failure.
		transport.emit({
			type: "notification",
			method: "turn/completed",
			params: {
				turn: {
					...nativeTurnInProgress,
					status: "failed",
					completedAt: "2026-08-24T00:00:08Z",
				},
			},
		})
		expect((await client.session.status()).data["session-1"]).toEqual({ type: "idle" })
	})

	test("queues follow-up input without forcing idle when a turn is already active", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.create()

		await client.session.promptAsync({
			sessionId: "session-1",
			parts: [{ type: "text", text: "hello" }],
		})
		expect((await client.session.status()).data["session-1"]).toEqual({ type: "busy" })

		await client.session.promptAsync({
			sessionId: "session-1",
			parts: [{ type: "text", text: "queue me" }],
		})

		expect((await client.session.status()).data["session-1"]).toEqual({ type: "busy" })
		const queueEvent = await nextPayloadOfType(stream, "session.queue.updated")
		expect(queueEvent.properties.entries).toEqual([
			expect.objectContaining({ queueItemId: "queue-1", preview: "queue me" }),
		])
	})

	test("subscription snapshot seeds queue and active turn state", async () => {
		const transport = new FakeNativeTransport()
		transport.subscriptionSnapshots = [
			{
				streamId: "session:session-1",
				barrierSeq: 1,
				data: {
					kind: "session",
					session: nativeSession,
					queue: [
						{
							queueItemId: "queue-snap-1",
							position: 1,
							preview: "queued from snapshot",
							input: [{ type: "text", text: "queued from snapshot" }],
							enqueuedAt: "2026-08-22T00:00:00Z",
						},
					],
					activeTurn: nativeTurnInProgress,
				},
			},
		]
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		await client.session.create()

		const queueEvent = await nextPayloadOfType(stream, "session.queue.updated")
		expect(queueEvent.properties).toEqual(
			expect.objectContaining({
				sessionId: "session-1",
				change: "sync",
				entries: [
					expect.objectContaining({
						queueItemId: "queue-snap-1",
						preview: "queued from snapshot",
					}),
				],
			}),
		)
		const activeTurnEvent = await nextPayloadOfType(stream, "session.activeTurn")
		expect(activeTurnEvent.properties).toEqual({
			sessionId: "session-1",
			turnId: nativeTurnInProgress.id,
		})
		expect((await client.session.status()).data["session-1"]).toEqual({ type: "busy" })
	})

	test("subscription replay of turn/started does not busy idle snapshot", async () => {
		const transport = new FakeNativeTransport()
		transport.subscriptionSnapshots = [
			{
				streamId: "session:session-1",
				barrierSeq: 2,
				data: {
					kind: "session",
					session: { ...nativeSession, status: "idle", activeTurnId: null },
					queue: [],
					activeTurn: null,
				},
			},
		]
		transport.subscriptionReplay = [
			{
				event: {
					eventId: "evt_orphan_started",
					streamId: "session:session-1",
					seq: 1,
					emittedAt: "2026-08-30T07:00:00.000Z",
					persisted: true,
					schemaVersion: 1,
				},
				notification: {
					method: "turn/started",
					params: {
						turn: {
							...nativeTurnInProgress,
							sessionId: "session-1",
						},
					},
				},
			},
		]
		const client = createDevoClient({ directory: "/repo", transport })
		await client.session.create()

		expect((await client.session.status()).data["session-1"]).toEqual({ type: "idle" })
	})

	test("session/list does not clear busy status while a turn is in flight", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		await client.session.create()

		await client.session.promptAsync({
			sessionId: "session-1",
			parts: [{ type: "text", text: "hello" }],
		})
		expect((await client.session.status()).data["session-1"]).toEqual({ type: "busy" })

		// Delete-refill and sidebar pagination re-list; durable snapshots stay Idle.
		await client.session.list({ limit: 5, roots: true })

		expect((await client.session.status()).data["session-1"]).toEqual({ type: "busy" })
	})

	test("projects context occupancy from context/usageUpdated", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		transport.emit({
			type: "notification",
			method: "context/usageUpdated",
			params: { sessionId: nativeSession.id, occupancy: nativeOccupancy },
		})

		expect(await nextPayloadOfType(stream, "context.usage.updated")).toEqual({
			type: "context.usage.updated",
			properties: {
				sessionId: nativeSession.id,
				occupancy: nativeOccupancy,
			},
		})
	})

	test("projects last-query display total from turn/usage/updated", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		transport.emit({
			type: "notification",
			method: "turn/usage/updated",
			params: {
				sessionId: nativeSession.id,
				turnId: "turn-1",
				usage: {
					query: {
						totalTokens: 48_000,
						inputTokens: 40_000,
						outputTokens: 8_000,
					},
					overhead: { totalTokens: 0 },
				},
				lastQueryInputTokens: 40_000,
				contextWindow: 190_000,
			},
		})

		expect(await nextPayloadOfType(stream, "context.tokens.updated")).toEqual({
			type: "context.tokens.updated",
			properties: {
				sessionId: nativeSession.id,
				used: 48_000,
				size: 190_000,
			},
		})
	})

	test("reads context occupancy through context/usage/read", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()

		const result = await client.context.usage.read({ sessionId: nativeSession.id })
		expect(result.data).toEqual(nativeOccupancy)
		expect(transport.requests.some((request) => request.method === "context/usage/read")).toBe(true)
		expect(await nextPayloadOfType(stream, "context.usage.updated")).toEqual({
			type: "context.usage.updated",
			properties: {
				sessionId: nativeSession.id,
				occupancy: nativeOccupancy,
			},
		})
	})

	test("preserves turn duration timestamps when loading session history", async () => {
		const transport = new FakeNativeTransport()
		transport.sessionItems = [
			{
				id: "item-user-1",
				sessionId: nativeSession.id,
				turnId: "turn-1",
				seq: 1,
				revision: 1,
				createdAt: "2026-08-24T00:00:00.000Z",
				updatedAt: "2026-08-24T00:00:00.000Z",
				state: "completed",
				item: {
					type: "userMessage",
					content: [{ type: "text", text: "hello" }],
					entry: "turnStart",
				},
			},
			{
				id: "item-assistant-1",
				sessionId: nativeSession.id,
				turnId: "turn-1",
				seq: 2,
				revision: 1,
				createdAt: "2026-08-24T00:00:02.000Z",
				updatedAt: "2026-08-24T00:00:14.000Z",
				state: "completed",
				item: {
					type: "assistantMessage",
					text: "world",
				},
			},
		]
		const client = createDevoClient({ directory: "/repo", transport })
		const { data } = await client.session.messages({ sessionId: nativeSession.id })
		const user = data.find((entry) => entry.info.item?.type === "userMessage")
		const assistant = data.find((entry) => entry.info.item?.type === "assistantMessage")
		expect(Date.parse(String(user?.info.createdAt))).toBe(Date.parse("2026-08-24T00:00:00.000Z"))
		expect(Date.parse(String(assistant?.info.createdAt))).toBe(Date.parse("2026-08-24T00:00:02.000Z"))
		expect(Date.parse(String(assistant?.info.updatedAt))).toBe(Date.parse("2026-08-24T00:00:14.000Z"))
		expect(
			Date.parse(String(assistant?.info.updatedAt)) - Date.parse(String(user?.info.createdAt)),
		).toBe(14_000)
	})

	test("preserves reasoning part duration when loading session history", async () => {
		const transport = new FakeNativeTransport()
		transport.sessionItems = [
			{
				id: "item-user-2",
				sessionId: nativeSession.id,
				turnId: "turn-2",
				seq: 1,
				revision: 1,
				createdAt: "2026-08-24T01:00:00.000Z",
				updatedAt: "2026-08-24T01:00:00.000Z",
				state: "completed",
				item: {
					type: "userMessage",
					content: [{ type: "text", text: "think" }],
					entry: "turnStart",
				},
			},
			{
				id: "item-reasoning-1",
				sessionId: nativeSession.id,
				turnId: "turn-2",
				seq: 2,
				revision: 1,
				createdAt: "2026-08-24T01:00:01.000Z",
				updatedAt: "2026-08-24T01:00:15.000Z",
				state: "completed",
				item: {
					type: "reasoning",
					text: "careful analysis",
				},
			},
		]
		const client = createDevoClient({ directory: "/repo", transport })
		const { data } = await client.session.messages({ sessionId: nativeSession.id })
		const reasoning = data.find((entry) => entry.info.item?.type === "reasoning")
		expect(Date.parse(String(reasoning?.info.createdAt))).toBe(Date.parse("2026-08-24T01:00:01.000Z"))
		expect(Date.parse(String(reasoning?.info.updatedAt))).toBe(Date.parse("2026-08-24T01:00:15.000Z"))
		expect(
			Date.parse(String(reasoning?.info.updatedAt)) - Date.parse(String(reasoning?.info.createdAt)),
		).toBe(14_000)
	})

	test("closes reasoning part interval from live started to completed", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		await client.session.create()

		transport.emit({
			type: "notification",
			method: "item/started",
			params: {
				item: {
					id: "item-reasoning-live",
					sessionId: nativeSession.id,
					turnId: "turn-1",
					seq: 1,
					revision: 1,
					createdAt: "2026-08-24T02:00:00.000Z",
					updatedAt: "2026-08-24T02:00:00.000Z",
					state: "running",
					item: { type: "reasoning", text: "" },
				},
			},
		})
		transport.emit({
			type: "notification",
			method: "item/completed",
			params: {
				item: {
					id: "item-reasoning-live",
					sessionId: nativeSession.id,
					turnId: "turn-1",
					seq: 1,
					revision: 2,
					createdAt: "2026-08-24T02:00:00.000Z",
					updatedAt: "2026-08-24T02:00:08.000Z",
					state: "completed",
					item: { type: "reasoning", text: "done thinking" },
				},
			},
		})

		const { data } = await client.session.messages({ sessionId: nativeSession.id })
		const reasoning = data.find((entry) => entry.info.id === "item-reasoning-live")
		expect(reasoning?.info.item?.text).toBe("done thinking")
		expect(Date.parse(String(reasoning?.info.createdAt))).toBe(Date.parse("2026-08-24T02:00:00.000Z"))
		expect(Date.parse(String(reasoning?.info.updatedAt))).toBe(Date.parse("2026-08-24T02:00:08.000Z"))
		expect(reasoning?.info.state).toBe("completed")
	})

	test("turn start/complete bumps lastActivity and emits session.updated for sidebar sync", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.create()

		const before = (await client.session.get({ sessionId: nativeSession.id })).data
		expect(before?.time.lastActivity).toBe(Date.parse("2026-08-22T00:00:00Z"))

		transport.emit({
			type: "notification",
			method: "turn/started",
			params: { turn: nativeTurnInProgress },
		})
		const startedUpdate = await nextPayloadOfType(stream, "session.updated")
		expect(startedUpdate.properties.info.time.lastActivity).toBe(
			Date.parse("2026-08-24T00:00:00Z"),
		)

		transport.emit({
			type: "notification",
			method: "turn/completed",
			params: { turn: nativeTurnCompleted },
		})
		const completedUpdate = await nextPayloadOfType(stream, "session.updated")
		expect(completedUpdate.properties.info.time.lastActivity).toBe(
			Date.parse("2026-08-24T00:00:08Z"),
		)

		const after = (await client.session.get({ sessionId: nativeSession.id })).data
		expect(after?.time.lastActivity).toBe(Date.parse("2026-08-24T00:00:08Z"))
		expect(after?.time.updated).toBe(Date.parse("2026-08-24T00:00:08Z"))
	})

	test("loading session history emits the resume-enriched snapshot as session.updated", async () => {
		const transport = new FakeNativeTransport()
		transport.resumeSession = {
			...nativeSession,
			model: { provider: "test", model: "alt-model" },
			settings: { ...nativeSession.settings, reasoningEffort: "enabled" },
		}
		const client = createDevoClient({ directory: "/repo", transport })
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		await client.session.messages({ sessionId: nativeSession.id })

		// The cold session/list snapshot carries the base model; resume is
		// authoritative for persisted per-session selections, so its enriched
		// snapshot must reach renderer session stores (they re-seed the
		// composer from session.updated) instead of staying client-internal.
		const update = await nextPayloadOfType(stream, "session.updated")
		expect(update.properties.session.model?.model).toBe("alt-model")
		expect(update.properties.session.settings?.reasoningEffort).toBe("enabled")
	})

	test("session/message/edit sends canonical params", async () => {
		const transport = new FakeNativeTransport()
		const client = createDevoClient({ directory: "/repo", transport })
		await client.session.create()
		await client.session.editMessage({
			sessionId: nativeSession.id,
			itemId: "item-user-1",
			text: "edited",
		})
		const request = transport.requests.find((entry) => entry.method === "session/message/edit")
		const params = (request?.params ?? {}) as {
			sessionId?: string
			itemId?: string
			expectedRevision?: number
			content?: unknown
			idempotencyKey?: string
		}
		expect({
			method: request?.method,
			sessionId: params.sessionId,
			itemId: params.itemId,
			expectedRevision: params.expectedRevision,
			content: params.content,
			hasIdempotencyKey: typeof params.idempotencyKey === "string" && params.idempotencyKey.length > 0,
		}).toEqual({
			method: "session/message/edit",
			sessionId: nativeSession.id,
			itemId: "item-user-1",
			expectedRevision: 0,
			content: [{ type: "text", text: "edited" }],
			hasIdempotencyKey: true,
		})
	})

	test("turn/superseded removes messages from the replaced turn", async () => {
		const transport = new FakeNativeTransport()
		transport.sessionItems = [
			{
				id: "item-user-1",
				sessionId: nativeSession.id,
				turnId: "turn-1",
				seq: 1,
				revision: 1,
				createdAt: "2026-08-24T00:00:00.000Z",
				updatedAt: "2026-08-24T00:00:00.000Z",
				state: "completed",
				item: {
					type: "userMessage",
					content: [{ type: "text", text: "hello" }],
					entry: "turnStart",
				},
			},
			{
				id: "item-assistant-1",
				sessionId: nativeSession.id,
				turnId: "turn-1",
				seq: 2,
				revision: 1,
				createdAt: "2026-08-24T00:00:02.000Z",
				updatedAt: "2026-08-24T00:00:14.000Z",
				state: "completed",
				item: {
					type: "assistantMessage",
					text: "world",
				},
			},
		]
		const client = createDevoClient({ directory: "/repo", transport })
		const loaded = await client.session.messages({ sessionId: nativeSession.id })
		expect(loaded.data.map((entry) => entry.info.id).sort()).toEqual([
			"item-assistant-1",
			"item-user-1",
		])
		const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
		// Native history reads exclude the superseded branch.
		transport.sessionItems = []
		transport.emit({
			type: "notification",
			method: "turn/superseded",
			params: {
				sessionId: nativeSession.id,
				supersededTurnId: "turn-1",
				replacementTurnId: "turn-2",
				editId: "edit-1",
				reason: "message_edit_previous",
			},
		})
		expect(await nextPayloadOfType(stream, "item.removed")).toEqual({
			type: "item.removed",
			properties: { sessionId: nativeSession.id, itemId: "item-user-1" },
		})
		expect(await nextPayloadOfType(stream, "item.removed")).toEqual({
			type: "item.removed",
			properties: { sessionId: nativeSession.id, itemId: "item-assistant-1" },
		})
		const remaining = await client.session.messages({ sessionId: nativeSession.id })
		expect(remaining.data).toEqual([])
	})
})


const usageTotalsForTest = {
	totalTokens: 350, inputTokens: 300, outputTokens: 50, reasoningTokens: 0,
	cacheReadInputTokens: 100, cacheCreationInputTokens: 40, callCount: 2, meteredCallCount: 2, unreportedFields: [],
	failedCallCount: 0, cancelledCallCount: 0,
}

test("completed model request publishes cumulative spend separately from latest context before turn completes", async () => {
	const transport = new FakeNativeTransport()
	const client = createDevoClient({ directory: "/repo", transport })
	const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
	transport.emit({ type: "notification", method: "turn/usage/updated", params: {
		sessionId: nativeSession.id, turnId: "turn-1", contextWindow: 1000, lastQueryInputTokens: 200,
		usage: { query: { ...usageTotalsForTest, totalTokens: 230, inputTokens: 200, outputTokens: 30 }, overhead: { totalTokens: 0 } },
		sessionTotals: usageTotalsForTest,
	} })
	expect(await nextPayloadOfType(stream, "context.tokens.updated")).toEqual({ type: "context.tokens.updated", properties: { sessionId: nativeSession.id, used: 230, size: 1000, sessionTotals: sessionUsageFromProtocol(usageTotalsForTest) } })
	expect(await nextPayloadOfType(stream, "session.usage.updated")).toEqual({ type: "session.usage.updated", properties: { sessionId: nativeSession.id, usage: sessionUsageFromProtocol(usageTotalsForTest) } })
})

test("canonical session usage reads usage.total and does not emit a context reset", async () => {
	const transport = new FakeNativeTransport()
	const client = createDevoClient({ directory: "/repo", transport })
	const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
	transport.emit({ type: "notification", method: "session/usage/updated", params: {
		sessionId: nativeSession.id, usage: { total: usageTotalsForTest, byPurpose: [], updatedAt: "2026-11-10T00:00:00Z" },
	} })
	const event = await stream.next()
	expect(event.value?.payload).toEqual({ type: "session.usage.updated", properties: { sessionId: nativeSession.id, usage: sessionUsageFromProtocol(usageTotalsForTest) } })
})

test("session resume restores cumulative metering from the session snapshot", async () => {
	const transport = new FakeNativeTransport()
	transport.resumeSession = { ...nativeSession, usage: { total: usageTotalsForTest, byPurpose: [], updatedAt: "2026-11-10T00:00:00Z" } }
	const client = createDevoClient({ directory: "/repo", transport })
	const stream = (await client.global.event()).stream[Symbol.asyncIterator]()
	await client.session.messages({ sessionId: nativeSession.id })
	expect(await nextPayloadOfType(stream, "session.usage.updated")).toEqual({ type: "session.usage.updated", properties: { sessionId: nativeSession.id, usage: sessionUsageFromProtocol(usageTotalsForTest) } })
})

for (const method of ["context/usage/read", "session/resume"] as const) {
	for (const live of [false, true]) {
		test(`${method} ${live ? "cannot publish stale occupancy after live context" : "restores occupancy when no newer context arrived"}`, async () => {
			const transport = new FakeNativeTransport()
			const originalRequest = transport.request.bind(transport)
			let release!: (result: unknown) => void
			let markStarted!: () => void
			const started = new Promise<void>((resolve) => { markStarted = resolve })
			transport.request = async (next, params, directory) => {
				if (next !== method) return originalRequest(next, params, directory)
				transport.requests.push({ method: next, params, directory })
				markStarted()
				return new Promise((resolve) => { release = resolve })
			}
			const client = createDevoClient({ directory: "/repo", transport })
			const stream = (await client.global.event()).stream
			const pending = method === "context/usage/read"
				? client.context.usage.read({ sessionId: nativeSession.id })
				: client.session.messages({ sessionId: nativeSession.id })
			await started
			if (live) transport.emit({ type: "notification", method: "turn/usage/updated", params: {
				sessionId: nativeSession.id, turnId: "turn-usage-race", contextWindow: 1000,
				usage: { query: { totalTokens: 230 }, overhead: { totalTokens: 0 } },
				sessionTotals: usageTotalsForTest,
			} })
			const occupancy = { ...nativeOccupancy, totalTokens: 100, contextWindowTokens: 1000, categories: [] }
			release(method === "context/usage/read" ? { occupancy } : {
				session: { ...nativeSession, usage: { total: { ...usageTotalsForTest, totalTokens: 120, callCount: 1, meteredCallCount: 1 }, byPurpose: [], updatedAt: "2026-11-10T00:00:00Z" } },
				lastContextOccupancy: occupancy,
			})
			await pending
			client.dispose()
			const events: any[] = []
			for await (const event of stream) events.push(event.payload)
			const occupancyEvents = events.filter((event) => event.type === "context.usage.updated")
			expect(occupancyEvents).toEqual(live ? [] : [{ type: "context.usage.updated", properties: { sessionId: nativeSession.id, occupancy } }])
			if (live) expect(events.find((event) => event.type === "context.tokens.updated")?.properties.used).toBe(230)
		})
	}
}
