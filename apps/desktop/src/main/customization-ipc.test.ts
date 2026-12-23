import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

let home = ""
let server = "local"
let choice = 0
let duringDialog = () => {}
const dialogs: Array<{ detail: string; defaultId: number; cancelId: number }> = []
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
mock.module("electron", () => ({
	ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) },
	dialog: {
		showOpenDialog: async () => ({ canceled: false, filePaths: [join(home, "pack")] }),
		showMessageBox: async (opts: (typeof dialogs)[number]) => {
			dialogs.push(opts)
			duringDialog()
			return { response: choice }
		},
	},
}))
mock.module("./settings-store", () => ({ getSettings: () => ({ servers: { activeServerId: server } }) }))
mock.module("./native-traffic-log", () => ({ findDevoHome: () => home }))

const { registerCustomizationHandlers } = await import("./customization-ipc")
registerCustomizationHandlers()
const invoke = (channel: string, ...args: unknown[]) => handlers.get(`customize:${channel}`)!({}, ...args)

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "devo-ipc-customize-"))
	server = "local"
	choice = 0
	dialogs.length = 0
	duringDialog = () => {}
})
afterEach(async () => {
	await rm(home, { recursive: true, force: true })
})

test("a plugin requires confirmation and may only be removed after confirming again", async () => {
	await mkdir(join(home, "pack"))
	await writeFile(join(home, "pack", "SKILL.md"), "---\nname: review\ndescription: Verify\n---\nCheck all changes.")
	expect(await invoke("plugin")).toBeNull()
	expect(dialogs[0]).toMatchObject({ defaultId: 0, cancelId: 0 })
	expect(dialogs[0].detail).toContain("$review")
	expect(await readdir(home)).toEqual(["pack"])
	choice = 1
	const row = await invoke("plugin")
	expect(await invoke("list", "plugins")).toEqual([row])
	choice = 0
	expect(await invoke("remove", "plugins", "plugin-pack")).toBeFalse()
	expect(await invoke("list", "plugins")).toEqual([row])
	choice = 1
	expect(await invoke("remove", "plugins", "plugin-pack")).toBeTrue()
	expect(await invoke("list", "plugins")).toEqual([])
})

test("hook confirmation shows the actual command and default cancellation never writes", async () => {
	const draft = { event: "PostToolUse", command: "Write-Output ok", shell: "powershell" }
	expect(await invoke("hook", draft)).toBeNull()
	expect(dialogs[0]).toMatchObject({ defaultId: 0, cancelId: 0 })
	expect(dialogs[0].detail).toContain("PowerShell (pwsh)\nWrite-Output ok")
	expect(await readdir(home)).toEqual([])
	choice = 1
	duringDialog = () => { server = "remote" }
	await expect(invoke("hook", draft)).rejects.toThrow("local server")
	expect(await readdir(home)).toEqual([])
	server = "local"
	duringDialog = () => {}
	const row = await invoke("hook", draft)
	expect(await invoke("list", "hooks")).toEqual([row])
	expect(await readFile(join(home, "config.toml"), "utf8")).toContain("Write-Output ok")
})

test("concurrent windows cannot overwrite a preset at the same name", async () => {
	const draft = { kind: "commands", name: "review", instructions: "Review only" }
	const result = await Promise.allSettled([
		invoke("preset", draft),
		invoke("preset", { ...draft, instructions: "Replace" }),
	])
	expect(result.map((entry) => entry.status)).toEqual(["fulfilled", "rejected"])
	expect(await readFile(join(home, "skills", "command-review", "SKILL.md"), "utf8")).toEndWith("Review only\n")
})
