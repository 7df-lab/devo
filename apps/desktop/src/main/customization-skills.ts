import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { parse } from "yaml"
import type { Customization, PresetDraft } from "../shared/customizations"

const MANIFEST = ".devo-desktop.json"
const EXPLICIT = "policy:\n  allow_implicit_invocation: false\n"
const ID = /^(command|delegate|plugin)-[a-z0-9][a-z0-9-]{0,47}$/
const KINDS = { command: "commands", delegate: "subagents", plugin: "plugins" } as const

function slug(value: string) {
	const name = value.trim().toLowerCase()
	if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)) {
		throw new Error("Use 1–48 letters, numbers or hyphens. Start with a letter or number.")
	}
	return name
}

interface Package {
	row: Customization
	files: Map<string, string | Buffer>
}

export function presetPackage(draft: PresetDraft): Package {
	if (draft.kind !== "commands" && draft.kind !== "subagents") throw new Error("Unknown preset type.")
	const name = slug(draft.name)
	const instructions = draft.instructions.trim()
	if (!instructions || instructions.length > 16000 || instructions.includes("\0")) {
		throw new Error("Enter instructions of up to 16,000 characters.")
	}
	const delegate = draft.kind === "subagents"
	const id = `${delegate ? "delegate" : "command"}-${name}`
	const detail = instructions.replace(/\s+/g, " ").slice(0, 220)
	const description = delegate ? `Delegate to a ${name} worker. ${detail}` : detail
	const body = delegate ? `Use only when the user explicitly invokes $${id}. Delegate the task to a new worker.
Set task to the user's request after the skill mention, as a Python string. Then run this in the Python kernel.

~~~python
import rlm, uuid
instructions = ${JSON.stringify(instructions)}
worker = await rlm.spawn(instructions + "\\n\\nTask:\\n" + task, name="${name.slice(0, 24)}-" + uuid.uuid4().hex[:8])
result = (await rlm.collect(worker, timeout_ms=30000))[0]
print(result)
~~~

If the result is pending, collect the same worker again. Report errors or required recovery.
Review the worker's answer before replying. Never claim it ran if the tool was unavailable.` : instructions
	const skill = `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`
	return {
		row: { id, name, kind: draft.kind, detail, skills: [id] },
		files: new Map([
			["SKILL.md", skill],
			[join("agents", "openai.yaml"), EXPLICIT],
		]),
	}
}

async function existing(path: string) {
	try {
		return await lstat(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
}

/** Read an explicitly chosen local skill pack once. The bytes confirmed are the bytes installed. */
export async function pluginPackage(root: string): Promise<Package> {
	const name = slug(basename(root).replace(/\s+/g, "-"))
	if (!(await lstat(root)).isDirectory()) throw new Error("Choose a local folder without links.")
	const single = await existing(join(root, "SKILL.md"))
	const nested = join(root, "skills")
	const paths = single ? [root] : (await existing(nested))?.isDirectory()
		? (await readdir(nested)).filter((n) => !n.startsWith(".")).map((n) => join(nested, n))
		: []
	if (!paths.length || paths.length > 24) {
		throw new Error("Choose a folder with SKILL.md or up to 24 skills under skills/<name>/SKILL.md.")
	}
	const files = new Map<string, string | Buffer>()
	const skills: string[] = []
	let size = 0
	async function read(path: string) {
		const info = await lstat(path)
		size += info.size
		if (!info.isFile() || size > 10_000_000 || files.size >= 256) {
			throw new Error("Plugins must use regular files only, up to 256 files and 10 MB.")
		}
		return readFile(path)
	}
	async function resources(source: string, target: string, depth: number) {
		const dir = await existing(source)
		if (!dir) return
		if (!dir.isDirectory() || depth > 5) throw new Error("Linked or deeply nested folders are unsupported.")
		for (const item of await readdir(source, { withFileTypes: true })) {
			if (item.name.startsWith(".")) continue
			if (item.name.toLowerCase() === "skill.md") throw new Error("Unexpected nested SKILL.md.")
			const from = join(source, item.name)
			const to = join(target, item.name)
			if (item.isDirectory()) await resources(from, to, depth + 1)
			else files.set(to, await read(from))
		}
	}
	for (const path of paths) {
		if (!(await lstat(path)).isDirectory()) throw new Error("Every skill must be a regular directory.")
		const markdown = (await read(join(path, "SKILL.md"))).toString("utf8")
		const match = /^---\r?\n([\s\S]+?)\r?\n---(?:\r?\n|$)/.exec(markdown)
		if (!match || !markdown.slice(match[0].length).trim()) throw new Error("Each SKILL.md needs YAML frontmatter and instructions.")
		const meta = parse(match[1], { maxAliasCount: 0 }) as { name?: string; description?: string }
		if (typeof meta?.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(meta.name)
			|| typeof meta.description !== "string" || !meta.description.trim() || meta.description.length > 1024) {
			throw new Error("Each SKILL.md needs a lowercase skill name and a short description.")
		}
		if (skills.includes(meta.name)) throw new Error(`Duplicate skill name: ${meta.name}`)
		skills.push(meta.name)
		files.set(join(meta.name, "SKILL.md"), markdown)
		// Only import instructions and their resources. Never import hooks,
		// credentials, environment files, or plugin metadata that can auto-run.
		files.set(join(meta.name, "agents", "openai.yaml"), EXPLICIT)
		for (const dir of ["references", "assets", "scripts"]) {
			await resources(join(path, dir), join(meta.name, dir), 0)
		}
	}
	return {
		row: {
			id: `plugin-${name}`, name, kind: "plugins", skills,
			detail: `${skills.length} ${skills.length === 1 ? "skill" : "skills"} · ${files.size} files`,
		},
		files,
	}
}

async function skillRoot(home: string) {
	const root = join(home, "skills")
	const info = await existing(root)
	if (info && !info.isDirectory()) throw new Error("The user skills folder must be a regular directory.")
	return root
}

async function readPackage(root: string, id: string) {
	const prefix = ID.exec(id)?.[1] as keyof typeof KINDS | undefined
	if (!prefix || !(await existing(join(root, id)))?.isDirectory()) return null
	const manifest = join(root, id, MANIFEST)
	if (!(await existing(manifest))?.isFile()) return null
	const row = JSON.parse(await readFile(manifest, "utf8")) as Customization
	if (row.id !== id || row.kind !== KINDS[prefix] || typeof row.name !== "string"
		|| typeof row.detail !== "string" || !Array.isArray(row.skills)
		|| !row.skills.every((skill) => typeof skill === "string" && /^[a-z0-9-]+$/.test(skill))) {
		throw new Error(`Invalid Desktop manifest in ${id}. Check its files.`)
	}
	return row
}

export async function listPackages(home: string) {
	const root = await skillRoot(home)
	if (!(await existing(root))) return []
	const rows = await Promise.all((await readdir(root)).filter((id) => ID.test(id))
		.map((id) => readPackage(root, id)))
	return rows.filter((row): row is Customization => row !== null)
}

export async function installPackage(home: string, pkg: Package) {
	const root = await skillRoot(home)
	await mkdir(root, { recursive: true })
	const target = join(root, pkg.row.id)
	const installed = await listPackages(home)
	for (const name of pkg.row.skills) {
		if (installed.some((row) => row.skills.includes(name))
			|| await existing(join(root, name)) || await existing(join(root, ".system", name))) {
			throw new Error(`A skill named ${name} already exists. Choose another name.`)
		}
	}
	const staging = join(root, `.install-${randomUUID()}`)
	await mkdir(staging)
	try {
		for (const [file, content] of pkg.files) {
			const path = resolve(staging, file)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, content, { flag: "wx", mode: 0o600 })
		}
		await writeFile(join(staging, MANIFEST), JSON.stringify(pkg.row), { flag: "wx", mode: 0o600 })
		if (await existing(target)) throw new Error("This name already exists. Choose another name.")
		await rename(staging, target)
	} catch (error) {
		await rm(staging, { recursive: true, force: true })
		throw error
	}
	return pkg.row
}

export async function removePackage(home: string, kind: Customization["kind"], id: string) {
	const root = await skillRoot(home)
	const row = await readPackage(root, id)
	if (row?.kind !== kind) throw new Error("This item changed. Refresh before removing it.")
	// Hidden folders are skipped by Native. Keep any manually edited files recoverable.
	await rename(join(root, id), join(root, `.removed-${id}-${randomUUID()}`))
}
