export type SidebarRowActionVariant = "default" | "destructive"
export type SessionRowActionId = "rename" | "fork" | "delete" | "move-up" | "move-down"
export type ProjectRowActionId =
	| "pin"
	| "reveal"
	| "create-worktree"
	| "rename"
	| "archive-chats"
	| "remove"

export interface SidebarRowAction<TId extends string = string> {
	id: TId
	label: string
	variant: SidebarRowActionVariant
	disabled?: boolean
}

export interface BuildSessionRowActionsArgs {
	canRename: boolean
	canFork: boolean
	canDelete: boolean
	canMoveUp?: boolean
	canMoveDown?: boolean
}

export interface BuildProjectRowActionsArgs {
	canRevealInFinder: boolean
	platform?: string
	pinned?: boolean
	unavailable?: boolean
}

export function buildSessionRowActions({
	canRename,
	canFork,
	canDelete,
	canMoveUp,
	canMoveDown,
}: BuildSessionRowActionsArgs): SidebarRowAction<SessionRowActionId>[] {
	const actions: SidebarRowAction<SessionRowActionId>[] = []
	if (canRename) actions.push({ id: "rename", label: "Rename", variant: "default" })
	if (canFork) actions.push({ id: "fork", label: "Fork", variant: "default" })
	if (canMoveUp) actions.push({ id: "move-up", label: "Move up", variant: "default" })
	if (canMoveDown) actions.push({ id: "move-down", label: "Move down", variant: "default" })
	if (canDelete) actions.push({ id: "delete", label: "Delete", variant: "destructive" })
	return actions
}

export function buildProjectRowActions({
	canRevealInFinder,
	platform,
	pinned,
	unavailable,
}: BuildProjectRowActionsArgs): SidebarRowAction<ProjectRowActionId>[] {
	return [
		{ id: "pin", label: pinned ? "Unpin project" : "Pin project", variant: "default" },
		{
			id: "reveal",
			label:
				platform === "win32"
					? "Show in Explorer"
					: platform === "darwin"
						? "Reveal in Finder"
						: "Show in file manager",
			variant: "default",
			disabled: !canRevealInFinder,
		},
		{
			id: "create-worktree",
			label: "Create permanent worktree",
			variant: "default",
			disabled: Boolean(unavailable),
		},
		{ id: "rename", label: "Rename project", variant: "default" },
		{ id: "archive-chats", label: "Archive chats", variant: "default" },
		{ id: "remove", label: "Remove", variant: "default", disabled: false },
	]
}
