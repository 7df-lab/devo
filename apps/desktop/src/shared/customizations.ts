/** Local Desktop customizations backed by Native skills and command hooks. */
export type PresetKind = "commands" | "subagents"
export type CustomizationKind = PresetKind | "plugins" | "hooks"

export const HOOK_EVENTS = [
	"UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
	"SubagentStart", "SubagentStop", "SessionStart", "SessionEnd", "Stop", "StopFailure",
	"PreCompact", "PostCompact", "PermissionRequest", "PermissionDenied",
] as const

export interface HookDraft {
	event: (typeof HOOK_EVENTS)[number]
	command: string
	shell: "bash" | "powershell"
}

export interface PresetDraft {
	kind: PresetKind
	name: string
	instructions: string
}

export interface Customization {
	kind: CustomizationKind
	id: string
	name: string
	detail: string
	skills: string[]
}

export interface CustomizationAPI {
	list: (kind: CustomizationKind) => Promise<Customization[]>
	createPreset: (draft: PresetDraft) => Promise<Customization>
	installPlugin: () => Promise<Customization | null>
	addHook: (draft: HookDraft) => Promise<Customization | null>
	remove: (kind: CustomizationKind, id: string) => Promise<boolean>
}
