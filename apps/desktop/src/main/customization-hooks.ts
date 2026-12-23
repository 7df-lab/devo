import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { HOOK_EVENTS, type Customization, type HookDraft } from "../shared/customizations"

// Native rewrites user TOML when skills, defaults or MCP settings change.
// A supported statusMessage survives those rewrites. Comments would be lost.
const managedId = /^Devo Desktop hook ([0-9a-f-]{36})$/
const managedBlock = /^\[\[hooks\.([A-Za-z]+)\]\]\r?\n(?:\r?\n)?\[\[hooks\.\1\.hooks\]\]\r?\n(?:(?:command|shell|statusMessage|timeout|type) = [^\r\n]+(?:\r?\n|$)){5}/gm
type Command = HookDraft & { statusMessage?: string; type?: string }

export function validateHook(draft: HookDraft): HookDraft {
	if (!HOOK_EVENTS.includes(draft.event)) throw new Error("Choose a supported hook event.")
	if (draft.shell !== "bash" && draft.shell !== "powershell") throw new Error("Choose a supported shell.")
	const command = draft.command.trim()
	if (!command || command.length > 2048 || /[\x00-\x1f\x7f]/.test(command)) {
		throw new Error("Enter a single command of up to 2,048 characters.")
	}
	return { event: draft.event, shell: draft.shell, command }
}

function hookBlock(id: string, draft: HookDraft) {
	return `[[hooks.${draft.event}]]

[[hooks.${draft.event}.hooks]]
command = ${JSON.stringify(draft.command)}
shell = "${draft.shell}"
statusMessage = "Devo Desktop hook ${id}"
timeout = 30
type = "command"`
}

function readHooks(source: string) {
	try {
		const hooks = parse(source).hooks ?? {}
		if (Array.isArray(hooks) || typeof hooks !== "object") throw new Error()
		return hooks as Record<string, { hooks?: Command[] }[]>
	} catch {
		// TOML diagnostics may contain credentials from the user's config.
		throw new Error("Could not read hooks in config.toml. Check the file before trying again.")
	}
}

async function config(home: string) {
	const path = join(home, "config.toml")
	try {
		const info = await lstat(path)
		if (!info.isFile() || info.size > 4 * 1024 * 1024) {
			throw new Error("Only regular config.toml files up to 4 MB can be edited here.")
		}
		return await readFile(path, "utf8")
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
		throw error
	}
}

/** Restrict removal to app-authored blocks that are also real TOML entries. */
function managedHooks(source: string) {
	const hooks = readHooks(source)
	const rows = []
	for (const match of source.matchAll(managedBlock)) {
		const event = match[1]
		const draft = readHooks(match[0])[event]?.[0]?.hooks?.[0]
		const id = managedId.exec(draft?.statusMessage ?? "")?.[1]
		if (!id || draft?.type !== "command" || !Array.isArray(hooks[event])) continue
		const spec = validateHook({ ...draft, event: event as HookDraft["event"] })
		const index = hooks[event].findIndex((group) =>
			group.hooks?.length === 1 && isDeepStrictEqual(group.hooks[0], draft),
		)
		if (index < 0) continue
		const row: Customization = {
			kind: "hooks", id, name: event,
			detail: `${spec.shell === "powershell" ? "PowerShell" : "System shell"} · ${spec.command}`,
			skills: [],
		}
		rows.push({ row, index, start: match.index, end: match.index + match[0].length })
	}
	return rows
}

export async function listHooks(home: string): Promise<Customization[]> {
	return managedHooks(await config(home)).map(({ row }) => row)
}

async function save(home: string, previous: string, next: string) {
	readHooks(next)
	await mkdir(home, { recursive: true })
	const path = join(home, "config.toml")
	const temp = join(home, `.config-${randomUUID()}.tmp`)
	await writeFile(temp, next, { flag: "wx", mode: 0o600 })
	try {
		if ((await config(home)) !== previous) throw new Error("config.toml changed. Refresh and try again.")
		await rename(temp, path)
	} finally {
		await unlink(temp).catch(() => undefined)
	}
}

export async function addHook(home: string, draft: HookDraft) {
	const spec = validateHook(draft)
	const previous = await config(home)
	const configured = readHooks(previous)[spec.event] ?? []
	if (configured.some((group) => group.hooks?.some(
		(hook) => hook.command === spec.command && (hook.shell ?? "bash") === spec.shell,
	))) throw new Error("That command already runs for this event.")
	const id = randomUUID()
	const next = `${previous}${previous && !previous.endsWith("\n") ? "\n" : ""}${hookBlock(id, spec)}\n`
	const installed = managedHooks(next).find(({ row }) => row.id === id)
	if (!installed) throw new Error("Could not safely append this hook. Check config.toml.")
	await save(home, previous, next)
	return installed.row
}

export async function removeHook(home: string, id: string) {
	const previous = await config(home)
	const target = managedHooks(previous).find(({ row }) => row.id === id)
	if (!target) throw new Error("This hook changed outside Desktop. Refresh before removing it.")
	const next = previous.slice(0, target.start) + previous.slice(target.end)
	const expected = readHooks(previous)
	const event = target.row.name
	expected[event].splice(target.index, 1)
	if (!expected[event].length) delete expected[event]
	if (!isDeepStrictEqual({ ...expected }, { ...readHooks(next) })) {
		throw new Error("Hook configuration changed. Check config.toml before removing it.")
	}
	await save(home, previous, next)
}
