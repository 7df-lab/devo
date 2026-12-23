import { Button } from "@devo/ui/components/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@devo/ui/components/dialog"
import { Input } from "@devo/ui/components/input"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { sessionFamily } from "../../atoms/sessions"
import { appStore } from "../../atoms/store"
import type { SidebarProject } from "../../lib/types"
import { getBaseClient } from "../../services/connection-manager"
import { createWorktree, randomWorktreeName, type WorktreeResult } from "../../services/worktree-service"
import { listArchiveChats, type ArchiveChat } from "./sidebar-archive"

export type OrganizeAction =
	| { type: "rename" | "create-worktree"; project: SidebarProject }
	| { type: "archive" | "restore"; directories: string[]; project?: SidebarProject }

export type SaveSidebarFolder = (directory: string, name: string, renamedProject?: SidebarProject) => Promise<void>

export function ProjectNameDialog({ action, onSave, onClose }: {
	action: Extract<OrganizeAction, { type: "rename" | "create-worktree" }>
	onSave: SaveSidebarFolder
	onClose: () => void
}) {
	const { project } = action
	const rename = action.type === "rename"
	const [name, setName] = useState(() => rename ? project.name : randomWorktreeName())
	const [error, setError] = useState("")
	const [pending, setPending] = useState(false)
	const [created, setCreated] = useState<WorktreeResult>()
	const trimmed = name.trim()
	const valid = rename ? trimmed.length > 0 && !/[\\/]/.test(trimmed) : /^[\w-]{1,64}$/.test(trimmed)
	const submit = async () => {
		if (pending || !valid) return
		setPending(true)
		setError("")
		try {
			if (rename) {
				await onSave(project.directory, trimmed, project)
			} else {
				// A folder-settings failure after Git succeeds must never create a second tree on retry.
				const tree = created ?? await createWorktree(project.directory, project.directory, trimmed)
				setCreated(tree)
				await onSave(tree.worktreeWorkspace, trimmed)
				toast.success(`Created ${tree.branchName}`, { description: tree.worktreeWorkspace })
			}
			onClose()
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Unable to save the project.")
		} finally {
			setPending(false)
		}
	}
	return (
		<Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
			<DialogContent className="sm:max-w-md" showCloseButton={false}>
				<DialogTitle>{rename ? "Rename project" : "Create permanent worktree"}</DialogTitle>
				<DialogDescription className="break-words">
					{rename ? `Change the display name of ${project.directory}. The folder stays in place.`
						: created ? `Worktree created at ${created.worktreeWorkspace}. Retry adding it to Projects.`
						: `Create a new Git branch from the current commit of ${project.name} and keep its worktree in Projects.`}
				</DialogDescription>
				<form className="grid gap-4" onSubmit={event => { event.preventDefault(); void submit() }}>
					<label className="grid gap-2 text-sm">
						{rename ? "Project name" : "Worktree name"}
						<Input value={name} disabled={pending || !!created} autoFocus maxLength={rename ? 120 : 64}
							onFocus={event => event.target.select()} onChange={event => setName(event.target.value)} />
					</label>
					{!valid && trimmed && <p className="text-sm text-muted-foreground">
						{rename ? "Remove slashes from the name." : "Use letters, numbers, hyphens or underscores."}
					</p>}
					{error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
					<DialogFooter>
						<Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
						<Button type="submit" disabled={!valid || pending}>
							{pending ? "Saving…" : rename ? "Rename" : created ? "Add to projects" : "Create worktree"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}

export function ArchiveDialog({ action, onClose }: {
	action: Extract<OrganizeAction, { type: "archive" | "restore" }>
	onClose: () => void
}) {
	const archive = action.type === "archive"
	const [chats, setChats] = useState<ArchiveChat[]>()
	const [error, setError] = useState("")
	const [pending, setPending] = useState(false)
	const [progress, setProgress] = useState("")
	const [client] = useState(getBaseClient)
	const mounted = useRef(true)
	useEffect(() => {
		let cancelled = false
		mounted.current = true
		if (!client) setError("Connect to Devo to manage chats.")
		else listArchiveChats(client.session.roster, action.directories, action.type)
			.then(rows => { if (!cancelled) setChats(rows) })
			.catch(cause => { if (!cancelled) setError(String(cause)) })
		return () => { cancelled = true; mounted.current = false }
	}, [client, action])

	const apply = async (selection: ArchiveChat[]) => {
		if (!client || !selection.length || pending) return
		setPending(true)
		setError("")
		const saved = new Set<string>()
		let failure = ""
		try {
			for (const chat of selection) {
				if (!mounted.current || getBaseClient() !== client) throw new Error("Connection changed. Reopen this dialog.")
				const state = appStore.get(sessionFamily(chat.id))
				if (archive && state && (state.status.type === "busy" || state.status.type === "retry" ||
					state.questions.length || state.permissions.length)) {
					failure = "A chat became active. Try again when it finishes."
					continue
				}
				setProgress(`${saved.size + 1} of ${selection.length}`)
				try {
					await client.session.setArchived({ sessionId: chat.id, archived: archive })
					saved.add(chat.id)
				} catch (cause) {
					failure = cause instanceof Error ? cause.message : "Unable to update a chat."
				}
			}
			if (failure) setError(`Updated ${saved.size} of ${selection.length}. ${failure}`)
			else if (archive) {
				toast.success(`Archived ${saved.size} ${saved.size === 1 ? "chat" : "chats"}`)
				onClose()
			} else toast.success("Chat restored")
		} catch (cause) {
			setError(String(cause))
		} finally {
			setChats(rows => rows?.filter(row => !saved.has(row.id)))
			setPending(false)
		}
	}
	return (
		<Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
			<DialogContent showCloseButton={false} className="sm:max-w-lg">
				<DialogTitle>{archive ? action.project ? `Archive chats in ${action.project.name}?` : "Archive all chats?" : "Archived chats"}</DialogTitle>
				<DialogDescription>
					{archive ? "Only idle chats listed below will be archived. You can restore them from Sidebar options → Archived chats."
						: "Restore a chat to its project without changing its messages."}
				</DialogDescription>
				{!chats && !error && <p role="status">Loading chats…</p>}
				{chats?.length === 0 && <p role="status" className="text-sm text-muted-foreground">
					{archive ? "No idle chats to archive." : "No archived chats."}
				</p>}
				{chats && chats.length > 0 && (
					<ul className="max-h-[45vh] min-w-0 space-y-1 overflow-auto">
						{chats.map(chat => (
							<li key={chat.id} className="flex min-w-0 items-center gap-3 rounded-md bg-muted/45 px-3 py-2">
								<div className="min-w-0 flex-1">
									<p className="truncate text-sm" title={chat.title || "New chat"}>{chat.title || "New chat"}</p>
									<p className="truncate text-xs text-muted-foreground" title={chat.cwd}>{chat.cwd}</p>
								</div>
								{!archive && <Button size="sm" variant="outline" disabled={pending} aria-label={`Restore ${chat.title || "New chat"}`}
									onClick={() => void apply([chat])}>Restore</Button>}
							</li>
						))}
					</ul>
				)}
				{error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
				<DialogFooter>
					<Button variant="outline" disabled={pending} onClick={onClose}>{archive ? "Cancel" : "Done"}</Button>
					{archive && !!chats?.length && <Button disabled={pending} onClick={() => void apply(chats)}>
						{pending ? `Archiving ${progress}…` : `Archive ${chats.length} ${chats.length === 1 ? "chat" : "chats"}`}
					</Button>}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
