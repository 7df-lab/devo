import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "smol-toml"
import { addHook, listHooks, removeHook } from "./customization-hooks"
import { installPackage, listPackages, pluginPackage, presetPackage, removePackage } from "./customization-skills"

let home: string
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "devo-customize-"))
})
afterEach(async () => {
	await rm(home, { recursive: true, force: true })
})

describe("Desktop customizations", () => {
	test("commands and delegation presets are explicit, persisted Native skills", async () => {
		const instructions = 'Inspect "pending" items.\nReport unknowns.'
		const command = await installPackage(home, presetPackage({ kind: "commands", name: "review", instructions }))
		const worker = await installPackage(home, presetPackage({ kind: "subagents", name: "review", instructions }))
		expect(await listPackages(home)).toEqual([command, worker])
		for (const id of ["command-review", "delegate-review"]) {
			const root = join(home, "skills", id)
			expect(await readFile(join(root, "agents", "openai.yaml"), "utf8"))
				.toBe("policy:\n  allow_implicit_invocation: false\n")
			const text = await readFile(join(root, "SKILL.md"), "utf8")
			expect(text).toStartWith(`---\nname: ${id}\n`)
			if (id === "command-review") expect(text).toEndWith(`\n\n${instructions}\n`)
			else {
				expect(text).toContain(`instructions = ${JSON.stringify(instructions)}`)
				expect(text).toContain("await rlm.spawn(")
				expect(text).toContain("await rlm.collect(worker, timeout_ms=30000)")
			}
		}
		await expect(installPackage(home, presetPackage({ kind: "commands", name: "review", instructions: "overwrite" })))
			.rejects.toThrow("already exists")
		await removePackage(home, "commands", command.id)
		expect(await listPackages(home)).toEqual([worker])
		const backup = (await readdir(join(home, "skills"))).find((entry) => entry.startsWith(".removed-command-review-"))
		expect(await readFile(join(home, "skills", backup!, "SKILL.md"), "utf8")).toContain(instructions)
	})

	test("manual skills and linked roots cannot be replaced or removed", async () => {
		const root = join(home, "skills")
		const existing = join(root, "command-manual")
		await mkdir(existing, { recursive: true })
		await writeFile(join(existing, "SKILL.md"), "original")
		await expect(removePackage(home, "commands", "command-manual")).rejects.toThrow("changed")
		await expect(removePackage(home, "commands", "../manual")).rejects.toThrow("changed")
		expect(await readFile(join(existing, "SKILL.md"), "utf8")).toBe("original")
		expect(() => presetPackage({ kind: "commands", name: "../a", instructions: "test" })).toThrow("letters")
		const redirected = join(home, "other")
		await mkdir(redirected)
		await symlink(root, join(redirected, "skills"), process.platform === "win32" ? "junction" : "dir")
		await expect(listPackages(redirected)).rejects.toThrow("regular directory")
	})

	test("plugin import preserves resources, drops hooks and refuses linked resources", async () => {
		const source = join(home, "tools")
		const skill = join(source, "skills", "check")
		await mkdir(join(skill, "references"), { recursive: true })
		await writeFile(join(skill, "SKILL.md"), "---\nname: check\ndescription: Verify\n---\nUse the checklist.")
		await writeFile(join(skill, "references", "check.md"), "test")
		await writeFile(join(skill, "config.toml"), "[hooks]")
		await writeFile(join(skill, ".env"), "private")
		const plugin = await pluginPackage(source)
		await writeFile(join(skill, "references", "check.md"), "changed after preview")
		const installed = await installPackage(home, plugin)
		expect(installed.skills).toEqual(["check"])
		const target = join(home, "skills", "plugin-tools", "check")
		expect((await readdir(target)).sort()).toEqual(["SKILL.md", "agents", "references"])
		expect(await readFile(join(target, "references", "check.md"), "utf8")).toBe("test")
		await symlink(home, join(skill, "assets"), process.platform === "win32" ? "junction" : "dir")
		await expect(pluginPackage(source)).rejects.toThrow("Linked")
		await removePackage(home, "plugins", installed.id)
		expect(await listPackages(home)).toEqual([])
	})

	test("real command hook TOML survives quotes, preserves existing settings and removes only owned blocks", async () => {
		const path = join(home, "config.toml")
		const original = '# Preserve comments\r\n[logging]\r\njson = true\r\n[[hooks.PreToolUse]]\r\nmatcher = "bash"\r\nhooks = [{type="command", command="check"}]\r\n'
		await writeFile(path, original)
		const draft = { event: "PreToolUse", shell: "powershell", command: 'Write-Output "A\\B"' } as const
		const row = await addHook(home, draft)
		expect(await listHooks(home)).toEqual([row])
		expect(parse(await readFile(path, "utf8"))).toEqual({
			logging: { json: true },
			hooks: { PreToolUse: [
				{ matcher: "bash", hooks: [{ type: "command", command: "check" }] },
				{ hooks: [{ type: "command", shell: "powershell", command: draft.command, timeout: 30,
					statusMessage: `Devo Desktop hook ${row.id}` }] },
			] },
		})
		await expect(addHook(home, draft)).rejects.toThrow("already runs")
		await removeHook(home, row.id)
		expect(await readFile(path, "utf8")).toBe(original)
	})

	test("invalid hook inputs never mutate malformed or unrelated configuration", async () => {
		const path = join(home, "config.toml")
		const existing = "invalid = 'unclosed"
		await writeFile(path, existing)
		const draft = { event: "SubagentStart", command: "check", shell: "bash" } as const
		await expect(addHook(home, draft)).rejects.toThrow("config.toml")
		await expect(addHook(home, { ...draft, command: "check\n[[hooks.Stop]]" })).rejects.toThrow("single command")
		await expect(addHook(home, { ...draft, event: "Invalid" as never })).rejects.toThrow("supported")
		expect(await readFile(path, "utf8")).toBe(existing)
	})

	test("Native reformatting keeps the managed hook removable and preserves new skill settings", async () => {
		const path = join(home, "config.toml")
		const row = await addHook(home, { event: "SessionStart", command: "echo test", shell: "bash" })
		const settings = '[[skills.config]]\nenabled = false\npath = "workflow/SKILL.md"\n'
		const saved = await readFile(path, "utf8")
		await writeFile(path, saved.replace('"echo test"', "'echo test'") + "\n" + settings)
		expect(await listHooks(home)).toEqual([row])
		await removeHook(home, row.id)
		expect(await readFile(path, "utf8")).toBe("\n" + settings)
	})
})
