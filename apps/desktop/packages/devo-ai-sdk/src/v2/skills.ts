import type { UserInput } from "./generated/native"

/** Native resolves a name before checking enablement, so disabled duplicates still conflict. */
export function invocableSkills<T extends { name: string; enabled?: boolean }>(skills: T[]): T[] {
	const names = new Map<string, number>()
	for (const skill of skills) names.set(skill.name, (names.get(skill.name) ?? 0) + 1)
	return skills.filter(skill => skill.enabled !== false && skill.name && names.get(skill.name) === 1)
}

/** Resolve a slash alias before sending a prompt, including text from the history editor. */
export function parseSkillPrompt(text: string) {
	const match = /^\s*\/plan(?:\s+([\s\S]*))?$/iu.exec(text)
	if (!match) return null
	const task = match[1]?.trim()
	if (!task) throw new Error("Usage: /plan <task>")
	return { name: "plan", text: task }
}

export function promptInputs(text: string, skill?: string): UserInput[] {
	const input: UserInput[] = [{ type: "text", text }]
	if (skill) input.push({ type: "skill", name: skill })
	return input
}

/** Use the composer syntax for selectors so copied or edited requests keep their intent. */
export function userInputText(parts: unknown[]): string {
	const skills = new Set<string>()
	const texts: string[] = []
	for (const part of parts) {
		if (!part || typeof part !== "object") continue
		const input = part as Record<string, unknown>
		if (input.type === "skill" && typeof input.name === "string" && input.name) skills.add(input.name)
		if (input.type === "text") texts.push(String(input.text ?? ""))
	}
	const text = texts.join("\n")
	if (!skills.size) return text
	const selectors = skills.delete("plan") ? ["/plan"] : []
	for (const name of skills) selectors.push(`$${name}`)
	if (text) selectors.push(text)
	return selectors.join(" ")
}
