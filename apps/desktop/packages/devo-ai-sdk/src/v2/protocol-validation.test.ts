import { describe, expect, test } from "bun:test"
import {
	ProtocolValidationError,
	assertValidProtocolPayload,
	dropUnknownReplayEnvelopes,
	knownServerNotificationMethods,
} from "./protocol-validation"

describe("desktop protocol runtime validation", () => {
	test("recovery accepts exactly the session and request identity", () => {
		const command = { direction: "outgoingRequest", method: "session/recover" } as const
		const payload = { sessionId: "s1", idempotencyKey: "k1" }
		expect(assertValidProtocolPayload({ ...command, payload })).toBe(payload)
		for (const extra of [{ input: [{ type: "text", text: "old" }] }, { input: [] }, { message: "extra" }]) {
			expect(() => assertValidProtocolPayload({ ...command, payload: { ...payload, ...extra } })).toThrow(ProtocolValidationError)
		}
	})

	test("duplicate push and steering receipts use the same camelCase item ID whether delivered or removed", () => {
		for (const method of ["session/queue/push", "turn/steer"]) {
			for (const turnId of [null, "turn-1"]) {
				const payload = { outcome: "alreadyAccepted", queueItemId: "item-1", turnId }
				expect(assertValidProtocolPayload({ direction: "incomingResult", method, payload })).toBe(payload)
			}
		}
	})

	test("queue notifications separate delivery changes from dequeue and removal", () => {
		const notification = { direction: "incomingNotification", method: "queue/updated" } as const
		const snapshot = { sessionId: "s1", queueItemId: "item-1", revision: 3, queue: [] }
		for (const change of ["added", "updated", "removed", "dequeued"]) {
			const payload = { ...snapshot, change }
			expect(assertValidProtocolPayload({ ...notification, payload })).toBe(payload)
		}
		for (const change of ["promoted", "drained", "claimed"]) {
			expect(() => assertValidProtocolPayload({ ...notification, payload: { ...snapshot, change } })).toThrow(ProtocolValidationError)
		}
	})

	test("accepts valid Native session creation requests", () => {
		const payload = {
			cwd: "/repo",
			idempotencyKey: "new-session-1",
		}

		expect(
			assertValidProtocolPayload({
				direction: "outgoingRequest",
				method: "session/new",
				payload,
			}),
		).toBe(payload)
	})

	test("rejects malformed Native session creation requests", () => {
		expect(() =>
			assertValidProtocolPayload({
				direction: "outgoingRequest",
				method: "session/new",
				payload: { idempotencyKey: "missing-cwd" },
			}),
		).toThrow(ProtocolValidationError)
	})

	test("validates Native reverse approval request and response directions", () => {
		const request = {
			type: "approval",
			approvalId: "approval-1",
			targetItemId: null,
			actionSummary: "Run command",
			justification: "Needed for the task",
			resource: "ShellExec",
			availableScopes: ["once", "commandPrefixPersist"],
			commandPattern: ["cargo", "test"],
			commandPrefix: ["cargo", "test"],
			target: { kind: "command", command: "cargo test" },
			decision: null,
		}
		expect(
			assertValidProtocolPayload({
				direction: "incomingRequest",
				method: "approval/command/request",
				payload: request,
			}),
		).toBe(request)
		expect(() =>
			assertValidProtocolPayload({
				direction: "outgoingResponse",
				method: "approval/command/request",
				payload: { requestId: "approval-1" },
			}),
		).toThrow(ProtocolValidationError)
	})

	test("validates incoming Native results", () => {
		const payload = { data: [], nextCursor: null }

		expect(
			assertValidProtocolPayload({
				direction: "incomingResult",
				method: "session/list",
				payload,
			}),
		).toBe(payload)
		expect(() =>
			assertValidProtocolPayload({
				direction: "incomingResult",
				method: "session/list",
				payload: { sessions: [] },
			}),
		).toThrow(ProtocolValidationError)
	})

	/**
	 * The settings snapshot carries the raw reasoning-effort selection —
	 * including the toggle keywords toggle/variant-style models use — while
	 * the ModelBinding on `session.model` keeps the typed enum. Locks the
	 * regenerated schema so neither side regresses back to a shared enum.
	 */
	test("accepts toggle-keyword reasoning selections in session snapshots", () => {
		const baseSession = {
			id: "session-1",
			version: 1,
			cwd: "/repo",
			createdAt: "2026-08-30T00:00:00Z",
			lastActivityAt: "2026-08-30T00:00:00Z",
			status: "idle",
			flags: [],
			archived: false,
			ephemeral: false,
			queuedCount: 0,
			title: null,
			titleState: "unset",
			parent: null,
			forkFromId: null,
			atTurnId: null,
			preview: "",
			model: { provider: "test", model: "alt-model" },
			settings: {
				permissionProfile: "default",
				reasoningEffort: "enabled",
			},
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
				updatedAt: "2026-08-30T00:00:00Z",
			},
		}

		const payload = { session: baseSession }
		expect(
			assertValidProtocolPayload({
				direction: "incomingResult",
				method: "session/resume",
				payload,
			}),
		).toBe(payload)

		// The request-parameter slot on the binding is still the typed enum.
		expect(() =>
			assertValidProtocolPayload({
				direction: "incomingResult",
				method: "session/resume",
				payload: {
					session: {
						...baseSession,
						model: { provider: "test", model: "alt-model", reasoningEffort: "enabled" },
					},
				},
			}),
		).toThrow(ProtocolValidationError)
	})

	test("validates workspace changes read requests and results", () => {
		const requestPayload = {
			sessionId: "s1",
			scopes: ["turn"],
			turnId: "t1",
			diffDetail: "full",
			maxDiffBytes: 2_000_000,
		}
		const resultPayload = {
			views: [
				{
					scope: "turn",
					status: "ready",
					workspaceRoot: "/repo",
					base: {
						kind: "turn_checkpoint",
						turnId: "t1",
						checkpointId: "checkpoint-1",
						backend: "git_ghost_commit",
					},
					coverage: "git_visible",
					attribution: "workspace_net",
					changeSetStatus: "finalized",
					files: [
						{
							path: "src/main.rs",
							status: "modified",
							additions: 2,
							deletions: 1,
							binary: false,
							diffTruncated: false,
						},
					],
					stats: { filesChanged: 1, additions: 2, deletions: 1 },
					unifiedDiff: "diff --git a/src/main.rs b/src/main.rs\n",
					warnings: [],
					generatedAt: "2026-06-26T00:00:00Z",
				},
			],
		}

		expect(
			assertValidProtocolPayload({
				direction: "outgoingRequest",
				method: "workspace/changes/read",
				payload: requestPayload,
			}),
		).toBe(requestPayload)
		expect(
			assertValidProtocolPayload({
				direction: "incomingResult",
				method: "workspace/changes/read",
				payload: resultPayload,
			}),
		).toBe(resultPayload)
	})

	test("validates workspace changes updated notifications", () => {
		const payload = {
			sessionId: "s1",
			turnId: "t1",
			scope: "turn",
			status: "ready",
			coverage: "git_visible",
			changeSetStatus: "finalized",
			stats: { filesChanged: 1, additions: 2, deletions: 1 },
			version: 1,
			generatedAt: "2026-06-26T00:00:00Z",
		}

		expect(
			assertValidProtocolPayload({
				direction: "incomingNotification",
				method: "workspace/changes/updated",
				payload,
			}),
		).toBe(payload)
	})

	test("validates typed Native item notifications", () => {
		const payload = {
			item: {
				id: "item-1",
				sessionId: "session-1",
				turnId: "turn-1",
				seq: 1,
				revision: 1,
				createdAt: "2026-08-22T00:00:00Z",
				updatedAt: "2026-08-22T00:00:00Z",
				state: "running",
				item: { type: "assistantMessage", text: "hello" },
			},
		}

		expect(
			assertValidProtocolPayload({
				direction: "incomingNotification",
				method: "item/started",
				payload,
			}),
		).toBe(payload)
	})

	test("validates mcp tools requests and results", () => {
		const requestPayload = { name: "docs" }
		const resultPayload = {
			tools: [{ name: "get_time", description: "Current time" }],
		}
		expect(
			assertValidProtocolPayload({
				direction: "outgoingRequest",
				method: "mcp/tools",
				payload: requestPayload,
			}),
		).toBe(requestPayload)
		expect(
			assertValidProtocolPayload({
				direction: "incomingResult",
				method: "mcp/tools",
				payload: resultPayload,
			}),
		).toBe(resultPayload)
	})

	test("rejects unknown protocol methods", () => {
		expect(() =>
			assertValidProtocolPayload({
				direction: "outgoingRequest",
				method: "unknown/method",
				payload: {},
			}),
		).toThrow(/unknown protocol method/)
	})

	test("knows the canonical server notification methods", () => {
		const known = knownServerNotificationMethods()
		expect(known.has("session/metadataUpdated")).toBe(true)
		expect(known.has("item/completed")).toBe(true)
		expect(known.has("workspace/changes/updated")).toBe(true)
		expect(known.has("session/title/updated")).toBe(false)
	})

	test("drops replay envelopes with unknown notification methods only", () => {
		const validEnvelope = {
			event: { eventId: "e1", streamId: "session:s1", emittedAt: 0, persisted: true, schemaVersion: 1 },
			notification: { method: "item/completed", params: { item: {} } },
		}
		const unknownEnvelope = {
			event: { eventId: "e2", streamId: "session:s1", emittedAt: 1, persisted: true, schemaVersion: 1 },
			notification: { method: "session/title/updated", params: { session: {} } },
		}
		const payload = {
			subscriptionId: "sub_1",
			cursors: [],
			replay: [validEnvelope, unknownEnvelope, validEnvelope],
		}

		const { payload: sanitized, dropped } = dropUnknownReplayEnvelopes(payload)
		expect(dropped).toEqual([unknownEnvelope])
		expect((sanitized as { replay: unknown[] }).replay).toEqual([validEnvelope, validEnvelope])
		// Nothing dropped → same reference, no copy.
		const cleanPayload = { replay: [validEnvelope] }
		expect(dropUnknownReplayEnvelopes(cleanPayload).payload).toBe(cleanPayload)
	})

	test("leaves non-replay payloads untouched", () => {
		const payload = { data: [], nextCursor: null }
		const { payload: sanitized, dropped } = dropUnknownReplayEnvelopes(payload)
		expect(sanitized).toBe(payload)
		expect(dropped).toEqual([])
	})
})

test("atomic keptQueued validates nested host origin without dropping it", () => {
	const payload = {
		outcome: "keptQueued",
		entry: {
			queueItemId: "host-queue", position: 1, preview: "Host notice", enqueuedAt: "2026-11-09T00:00:00Z",
			input: [{ type: "text", text: "Host notice" }], recoveryRequired: true,
			origin: { eventId: "host-event", source: "agent", sender: "child", delivery: "followUp" },
		},
	}
	expect(assertValidProtocolPayload({ direction: "incomingResult", method: "session/queue/steer", payload })).toEqual(payload)
	for (const origin of [
		{ ...payload.entry.origin, source: "human" },
		{ ...payload.entry.origin, eventId: 123 },
		{ source: "agent", sender: "child", delivery: "followUp" },
	]) {
		expect(() => assertValidProtocolPayload({
			direction: "incomingResult", method: "session/queue/steer",
			payload: { ...payload, entry: { ...payload.entry, origin } },
		})).toThrow(ProtocolValidationError)
	}
})
