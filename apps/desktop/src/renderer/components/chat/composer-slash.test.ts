import { describe, expect, test } from "bun:test"
import { parseComposerSlash, resolveComposerSubmission, requiresExistingSession } from "./composer-slash"

describe("composer slash parsing", () => {
	test("recognizes first-party commands and aliases", () => {
		expect(parseComposerSlash("/model")).toEqual({ name: "model", args: "" })
		expect(parseComposerSlash("/plan")).toEqual({ name: "plan", args: "" })
		expect(parseComposerSlash("/goal write tests")).toEqual({
			name: "goal",
			args: "write tests",
		})
		expect(parseComposerSlash("/btw what is this")).toEqual({
			name: "side",
			args: "what is this",
		})
		expect(parseComposerSlash("/compact")).toEqual({ name: "compact", args: "" })
		expect(parseComposerSlash("hello")).toBeNull()
		expect(parseComposerSlash("/unknown")).toBeNull()
	})

	for (const session of ["new", "existing"] as const) {
		test(`preserves inline text and mode in a ${session} session`, () => {
			expect(resolveComposerSubmission("/plan write tests", { session })).toEqual({ kind: "plan", text: "write tests" })
			expect(resolveComposerSubmission("/plan\nbuild\nverify", { session })).toEqual({ kind: "plan", text: "build\nverify" })
			expect(resolveComposerSubmission("/goal ship the api", { session })).toEqual({ kind: "goal", text: "ship the api" })
			expect(resolveComposerSubmission("ship the api", { session, goal: true })).toEqual({ kind: "goal", text: "ship the api" })
			expect(resolveComposerSubmission("/plan", { session })).toEqual({ kind: "command", text: "/plan" })
			expect(resolveComposerSubmission("/goal", { session })).toEqual({ kind: "command", text: "/goal" })
			expect(resolveComposerSubmission("/research Topic", { session })).toEqual({ kind: "prompt", text: "/research Topic" })
			expect(resolveComposerSubmission("ordinary prompt", { session })).toEqual({ kind: "prompt", text: "ordinary prompt" })
		})

		test(`rejects unsupported attachments before clearing a ${session} draft`, () => {
			expect(() => resolveComposerSubmission("/goal ship", { session, hasAttachments: true })).toThrow("attachments")
			expect(() => resolveComposerSubmission("ship", { session, goal: true, hasAttachments: true })).toThrow("attachments")
			expect(resolveComposerSubmission("/plan ship", { session, hasAttachments: true })).toEqual({ kind: "plan", text: "ship" })
		})
	}

	test("new chats exclude session-only commands and reject typed equivalents without consuming text", () => {
		for (const text of ["/fork", "/side question", "/btw question", "/compact"]) {
			expect(requiresExistingSession(parseComposerSlash(text)!.name)).toBe(true)
			expect(() => resolveComposerSubmission(text, { session: "new" })).toThrow("existing conversation")
			expect(resolveComposerSubmission(text, { session: "existing" })).toEqual({ kind: "command", text })
		}
		for (const name of ["model", "plan", "goal", "skills", "research"] as const) {
			expect(requiresExistingSession(name)).toBe(false)
		}
	})

	test("goal lifecycle commands cannot accidentally overwrite the objective", () => {
		for (const action of ["pause", "resume", "clear", "complete", "cancel"] as const) {
			const text = `/goal ${action.toUpperCase()}`
			expect(resolveComposerSubmission(text, { session: "existing" })).toEqual({ kind: "transition", action })
			expect(() => resolveComposerSubmission(text, { session: "new" })).toThrow("existing conversation")
		}
		expect(resolveComposerSubmission("pause", { session: "existing", goal: true })).toEqual({ kind: "goal", text: "pause" })
		expect(resolveComposerSubmission("/goal complete tests", { session: "existing" })).toEqual({ kind: "goal", text: "complete tests" })
	})
})
