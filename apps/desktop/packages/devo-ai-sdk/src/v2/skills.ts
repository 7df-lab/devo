/** Native resolves a name before checking enablement, so disabled duplicates still conflict. */
export function invocableSkills<T extends { name: string; enabled?: boolean }>(skills: T[]): T[] {
	const names = new Map<string, number>()
	for (const skill of skills) names.set(skill.name, (names.get(skill.name) ?? 0) + 1)
	return skills.filter(skill => skill.enabled !== false && skill.name && names.get(skill.name) === 1)
}
