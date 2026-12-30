import type { SkillInfo, SkillListResult } from "./generated/protocol/native.js";

const officeSkills = new Map([
  ["word", "Word (.docx)"],
  ["excel", "Excel (.xlsx)"],
  ["powerpoint", "PowerPoint (.pptx)"],
]);

// Native resolves names across the entire catalog before checking enabled state.
function ambiguousNames(skills: SkillInfo[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of skills) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}

export function invocableSkills(skills: SkillInfo[]) {
  const ambiguous = ambiguousNames(skills);
  return skills.filter(skill => skill.enabled !== false && !ambiguous.has(skill.name));
}

/** Desktop can send the task before its skill. The editable slash command needs the selector first. */
export function skillSelectorFirst<T extends { type?: unknown }>(input: T[]): T[] {
  return input.length === 2 && input[0]?.type === "text" && input[1]?.type === "skill"
    ? [input[1], input[0]]
    : input;
}

/** Use the server's explicit selector. A missing or disabled skill must not silently run as ordinary text. */
export function skillPromptInput(message: string) {
  const plan = /^\s*\/plan(?:\s+([\s\S]*))?$/iu.exec(message);
  if (plan && !plan[1]?.trim()) throw new Error("Usage: /plan <task to plan>");
  if (plan) message = `/skill:plan ${plan[1]}`;
  const match = /^\/skill:(\S+)(?:\s+([\s\S]*))?$/u.exec(message);
  if (!match) {
    if (/^\/skill:(?:\s|$)/u.test(message)) throw new Error("Usage: /skill:<name> <task>. Find a skill with /skills.");
    return [{ type: "text", text: message }];
  }
  return [
    { type: "skill", name: match[1] },
    ...(match[2] ? [{ type: "text", text: match[2] }] : []),
  ];
}

function skillSummary(skill: SkillInfo): string {
  const office = skill.scope === "system" && officeSkills.get(skill.name);
  const summary = office || skill.shortDescription || skill.description || skill.scope;
  // Skill metadata can originate from the current repository.
  return String(summary).replace(/[\p{Cc}\s]+/gu, " ").trim();
}

export async function runSkillsCommand(
  args: string,
  cwd: string,
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<string> {
  const { skills } = await request("skill/list", { cwd, forceReload: true }) as SkillListResult;
  const action = /^(enable|disable)(?:\s+(.+))?$/iu.exec(args);
  if (action) {
    const name = action[2]?.trim().replace(/^\/skill:/u, "");
    if (!name || /\s/u.test(name)) throw new Error("Usage: /skills enable <name> or /skills disable <name>");
    const matches = skills.filter(skill => skill.name === name);
    if (matches.length === 0) throw new Error(`No skill named ${name}. Use /skills to see available skills.`);
    if (matches.length > 1) throw new Error(`Multiple skills named ${name}. Resolve the duplicate before changing it.`);
    const skill = matches[0]!;
    const enabled = action[1]!.toLowerCase() === "enable";
    if (skill.enabled !== enabled) {
      const updated = await request("skill/set_enabled", { path: skill.path, cwd, enabled }) as SkillListResult;
      if (!updated.skills.some(item => item.path === skill.path && item.enabled === enabled)) {
        throw new Error(`Unable to change ${name}. Run /skills to check its current state.`);
      }
    }
    return `${enabled ? "Enabled" : "Disabled"} /skill:${name}`;
  }

  const query = args.toLowerCase();
  const ambiguous = ambiguousNames(skills);
  const matchingNames = new Set(skills.filter(skill =>
    (query === "office" && skill.scope === "system" && officeSkills.has(skill.name)) ||
    [skill.name, skillSummary(skill), skill.description].some(field => field?.toLowerCase().includes(query)),
  ).map(skill => skill.name));
  const visible = skills.filter(skill => matchingNames.has(skill.name));
  if (!visible.length) return query ? "No matching skills. Use /skills to list all skills." : "No skills found.";
  return [
    `Skills (${visible.length})`,
    ...(visible.some(skill => ambiguous.has(skill.name))
      ? ["Rename or remove duplicate skills before using them. Disabled copies also count."]
      : []),
    ...visible.map(skill => {
      if (ambiguous.has(skill.name)) {
        const origin = String(skill.path || skill.scope).replace(/[\p{Cc}]+/gu, " ");
        return `${skill.name} [duplicate${skill.enabled ? "" : ", disabled"}]  ${origin}`;
      }
      const command = `/skill:${skill.name}${skill.enabled ? "" : " [disabled]"}`;
      const summary = skillSummary(skill);
      const limit = Math.max(16, 72 - command.length);
      const hint = !query && summary.length > limit ? `${summary.slice(0, limit - 1).trimEnd()}…` : summary;
      return `${command}  ${hint}`;
    }),
    "Use /skill:<name> <task> or /skills enable|disable <name>.",
  ].join("\n");
}
