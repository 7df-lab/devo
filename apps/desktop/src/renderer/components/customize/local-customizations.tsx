import { Button } from "@devo/ui/components/button"
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@devo/ui/components/dialog"
import { Input } from "@devo/ui/components/input"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { CopyIcon, FolderOpenIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { useRef, useState } from "react"
import {
	HOOK_EVENTS,
	type Customization,
	type CustomizationAPI,
	type CustomizationKind,
	type HookDraft,
} from "../../../shared/customizations"
import { SettingsSection } from "../settings/settings-section"

const panels = {
	plugins: {
		title: "Local skill plugins",
		description: "Install a trusted folder with SKILL.md or skills/<name>/SKILL.md. Devo imports instructions and resources for explicit use only.",
		action: "Install plugin",
	},
	subagents: {
		title: "Delegation presets",
		description: "Save a worker’s instructions. Invoke the preset in chat to ask the agent to spawn a worker and collect its result using the Python kernel.",
		action: "Add preset",
	},
	commands: {
		title: "Reusable commands",
		description: "Save a prompt as a personal skill. In chat, type its $name or pick it with /skills and add the task.",
		action: "Add command",
	},
	hooks: {
		title: "Desktop-managed hooks",
		description: "Run a trusted shell command on a local event. Each command receives JSON on standard input and has a 30-second timeout.",
		action: "Add hook",
	},
}

interface Props {
	kind: CustomizationKind
	searchQuery: string
	api: CustomizationAPI
	refreshSkills: (expected: string[]) => Promise<void>
	openConfig: () => Promise<unknown>
	onCreated: () => void
}

function message(error: unknown) {
	return error instanceof Error ? error.message : String(error)
}

export function LocalCustomizations({ kind, searchQuery, api, refreshSkills, openConfig, onCreated }: Props) {
	const client = useQueryClient()
	const panel = panels[kind]
	const [editing, setEditing] = useState(false)
	const [pending, setPending] = useState(false)
	const [error, setError] = useState("")
	const [notice, setNotice] = useState("")
	const busy = useRef(false)
	const queryKey = ["desktop-customizations", kind]
	const list = useQuery({
		queryKey,
		queryFn: () => api.list(kind),
		retry: false,
	})
	const rows = (list.data ?? []).filter((row) =>
		[row.name, row.detail, ...row.skills].join(" ").toLowerCase().includes(searchQuery),
	)

	async function act(work: () => Promise<void>) {
		if (busy.current) return
		busy.current = true
		setPending(true)
		setError("")
		setNotice("")
		try {
			await work()
		} catch (err) {
			setError(message(err))
		} finally {
			setPending(false)
			busy.current = false
		}
	}

	async function sync(expected: string[]) {
		await client.invalidateQueries({ queryKey })
		if (kind === "hooks") {
			setNotice("Updated config.toml. Restart the local server to apply changes.")
			return
		}
		try {
			await refreshSkills(expected)
			setNotice("Local skills refreshed. Use /skills in chat to choose a skill.")
		} catch (err) {
			setNotice(`Saved locally. ${message(err)} Refresh after reconnecting or check the Skills tab.`)
		}
	}

	async function created(row: Customization | null) {
		if (!row) return
		setEditing(false)
		onCreated()
		await sync(row.skills)
	}

	function close() {
		if (busy.current) return
		setEditing(false)
		setError("")
	}

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-xs text-muted-foreground">On this device · All local projects</span>
				<div className="flex items-center gap-1">
					<Button type="button" variant="ghost" size="icon" aria-label="Refresh" disabled={pending || list.isFetching}
						onClick={() => void act(async () => {
							const result = await list.refetch()
							if (!result.error && kind !== "hooks") await refreshSkills([])
						})}>
						<RefreshCwIcon className="size-3.5 stroke-[1.5]" />
					</Button>
					<Button size="sm" disabled={pending} onClick={() => {
						if (kind === "plugins") void act(async () => created(await api.installPlugin()))
						else {
							setError("")
							setEditing(true)
						}
					}}>
						<PlusIcon className="size-3.5 stroke-[1.5]" />
						{panel.action}
					</Button>
				</div>
			</div>
			{!editing && error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
			{notice && <p role="status" className="text-xs leading-5 text-muted-foreground">{notice}</p>}
			<SettingsSection title={panel.title} description={panel.description}>
				{list.isLoading ? <p className="p-4 text-sm">Loading…</p>
					: list.error ? <div role="alert" className="space-y-2 p-4 text-sm">
						<p className="break-words">{message(list.error)}</p>
						<Button size="sm" variant="outline" onClick={() => void list.refetch()}>Retry</Button>
					</div>
					: rows.length === 0 ? <p className="px-4 py-6 text-sm text-muted-foreground">
						{searchQuery ? "No matches. Try another search." : `No ${panel.title.toLowerCase()} yet.`}
					</p>
					: rows.map((row) => (
						<div key={row.id} className="flex items-start gap-3 px-4 py-3">
							<div className="min-w-0 flex-1 space-y-1">
								<h4 className="break-words text-sm font-medium">{row.name}</h4>
								<p className="break-words text-xs leading-5 text-muted-foreground">{row.detail}</p>
								<div className="flex flex-wrap gap-1">
									{row.skills.map((skill) => (
										<button key={skill} type="button" aria-label={`Copy $${skill}`}
											className="inline-flex min-w-0 items-center gap-2 rounded-md bg-muted px-2 py-1 text-left font-mono text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
											onClick={() => void act(async () => {
												await navigator.clipboard.writeText(`$${skill} `)
												setNotice("Copied. Paste into chat and add your task.")
											})}>
											<span className="break-all">${skill}</span>
											<CopyIcon className="size-3.5 shrink-0 stroke-[1.5]" />
										</button>
									))}
								</div>
							</div>
							<Button variant="ghost" size="icon" aria-label={`Remove ${row.name}`} disabled={pending}
								onClick={() => void act(async () => {
									if (await api.remove(kind, row.id)) await sync([])
								})}>
								<Trash2Icon className="size-3.5 stroke-[1.5]" />
							</Button>
						</div>
					))}
			</SettingsSection>
			{kind === "hooks" && (
				<Button variant="outline" size="sm" onClick={() => void act(async () => { await openConfig() })}>
					<FolderOpenIcon className="size-3.5 stroke-[1.5]" />
					View all hooks in config.toml
				</Button>
			)}
			<Dialog open={editing} onOpenChange={(next) => { if (!next) close() }}>
				<DialogContent className="max-h-[90vh] overflow-y-auto" showCloseButton={!pending}>
					<DialogHeader>
						<DialogTitle>{panel.action}</DialogTitle>
						<DialogDescription>{panel.description}</DialogDescription>
					</DialogHeader>
					<form className="space-y-4" onSubmit={(event) => {
						event.preventDefault()
						const form = new FormData(event.currentTarget)
						const value = (key: string) => String(form.get(key) ?? "").trim()
						void act(async () => {
							if (kind === "hooks") {
								await created(await api.addHook({
									event: value("event") as HookDraft["event"],
									shell: value("shell") as HookDraft["shell"],
									command: value("command"),
								}))
							} else if (kind === "commands" || kind === "subagents") {
								await created(await api.createPreset({ kind, name: value("name"), instructions: value("instructions") }))
							}
						})
					}}>
						<fieldset disabled={pending} className="space-y-4">
							{kind === "hooks" ? <>
								<label className="grid gap-1.5">Event
									<select name="event" className="h-9 rounded-md border bg-background px-2">
										{HOOK_EVENTS.map((name) => <option key={name}>{name}</option>)}
									</select>
								</label>
								<label className="grid gap-1.5">Shell
									<select name="shell" className="h-9 rounded-md border bg-background px-2">
										<option value="bash">System shell (cmd.exe on Windows)</option>
										<option value="powershell">PowerShell (pwsh)</option>
									</select>
								</label>
								<label className="grid gap-1.5">Command
									<Input name="command" required maxLength={2048} spellCheck={false} className="font-mono" />
								</label>
								<p className="text-xs leading-5 text-muted-foreground">
									After activation, this runs automatically for all local projects. Only use commands you trust.
								</p>
							</> : <>
								<label className="grid gap-1.5">Name
									<Input name="name" required maxLength={48} spellCheck={false} placeholder="review-changes" />
								</label>
								<label className="grid gap-1.5">{kind === "commands" ? "Prompt" : "Worker instructions"}
									<textarea name="instructions" required maxLength={16000} rows={6}
										className="rounded-md border bg-background p-3 text-sm focus-visible:ring-2 focus-visible:ring-ring" />
								</label>
							</>}
						</fieldset>
						{error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
						<DialogFooter>
							<Button type="button" variant="ghost" disabled={pending} onClick={close}>Cancel</Button>
							<Button type="submit" disabled={pending}>
								{pending ? "Working…" : kind === "hooks" ? "Review hook" : "Save"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</div>
	)
}
