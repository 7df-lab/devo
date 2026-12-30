/**
 * First-party composer slash commands shared by the new-session and
 * in-session composers. Parsing lives here so both surfaces agree on
 * names; each surface decides what it can actually execute.
 */

import { parseSkillPrompt } from "@devo-ai/sdk/v2/skills"

export type ComposerSlashName =
	| "model"
	| "compact"
	| "recover"
	| "fork"
	| "side"
	| "goal"
	| "plan"
	| "skills"
	| "research"

export type ParsedComposerSlash = {
	name: ComposerSlashName
	args: string
}

const FIRST_PARTY_NAMES = new Set<string>([
	"model",
	"compact",
	"recover",
	"fork",
	"side",
	"btw",
	"goal",
	"plan",
	"skills",
	"research",
])

export function parseComposerSlash(text: string): ParsedComposerSlash | null {
	const trimmed = text.trim()
	if (!trimmed.startsWith("/")) return null
	const spaceIndex = trimmed.search(/\s/)
	const rawName = (spaceIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIndex)).toLowerCase()
	if (!FIRST_PARTY_NAMES.has(rawName)) return null
	const args = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim()
	const name: ComposerSlashName = rawName === "btw" ? "side" : (rawName as ComposerSlashName)
	return { name, args }
}

export function requiresExistingSession(name: ComposerSlashName): boolean {
	return name === "compact" || name === "fork" || name === "side"
}

export type GoalTransition = "pause" | "resume" | "cancel" | "complete" | "clear"

type ComposerSubmission = {
	kind: "command" | "prompt" | "goal"
	text: string
} | { kind: "skill"; name: string; text: string } | { kind: "transition"; action: GoalTransition }

/** A skill applies only to the submission that selected it. */
export function resolveComposerSubmission(
	text: string,
	options: { session: "new" | "existing"; goal?: boolean; hasAttachments?: boolean },
): ComposerSubmission {
	const skill = parseSkillPrompt(text)
	if (skill) return { kind: "skill", ...skill }
	const command = options.goal ? null : parseComposerSlash(text)
	if (command?.name === "recover" && (command.args || options.hasAttachments)) {
		throw new Error("/recover does not accept arguments or attachments.")
	}
	if (options.session === "new" && command && requiresExistingSession(command.name)) {
		throw new Error(`/${command.name} requires an existing conversation. Open a chat first.`)
	}
	if (options.goal || (command?.name === "goal" && command.args)) {
		if (options.hasAttachments) throw new Error("Goals accept text only. Remove attachments or send them as a message first.")
		const action = command?.args.toLowerCase()
		if (action === "pause" || action === "resume" || action === "cancel" || action === "complete" || action === "clear") {
			if (options.session === "new") throw new Error(`/goal ${action} requires an existing conversation.`)
			return { kind: "transition", action }
		}
		return { kind: "goal", text: command?.args ?? text.trim() }
	}
	if (!command || command.name === "research") return { kind: "prompt", text }
	if (options.hasAttachments) throw new Error("Send attachments as a message before running this command.")
	return { kind: "command", text }
}
