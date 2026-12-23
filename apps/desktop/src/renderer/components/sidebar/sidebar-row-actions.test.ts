import { describe, expect, test } from "bun:test"
import { buildProjectRowActions, buildSessionRowActions } from "./sidebar-row-actions"

describe("sidebar row actions", () => {
	test("session actions expose rename and fork before the destructive delete action", () => {
		expect(
			buildSessionRowActions({
				canRename: true,
				canFork: true,
				canDelete: true,
			}),
		).toEqual([
			{ id: "rename", label: "Rename", variant: "default" },
			{ id: "fork", label: "Fork", variant: "default" },
			{ id: "delete", label: "Delete", variant: "destructive" },
		])
	})

	test("session actions omit unavailable callbacks", () => {
		expect(
			buildSessionRowActions({
				canRename: false,
				canFork: true,
				canDelete: false,
			}),
		).toEqual([{ id: "fork", label: "Fork", variant: "default" }])
	})

	test("project actions enable organization, worktrees and removal", () => {
		expect(buildProjectRowActions({ canRevealInFinder: true, platform: "darwin" })).toEqual([
			{ id: "pin", label: "Pin project", variant: "default" },
			{ id: "reveal", label: "Reveal in Finder", variant: "default", disabled: false },
			{
				id: "create-worktree",
				label: "Create permanent worktree",
				variant: "default",
				disabled: false,
			},
			{ id: "rename", label: "Rename project", variant: "default" },
			{ id: "archive-chats", label: "Archive chats", variant: "default" },
			{ id: "remove", label: "Remove", variant: "default", disabled: false },
		])
	})

	test("manual row actions respect list boundaries and unavailable folders", () => {
		expect(buildSessionRowActions({ canRename: false, canFork: false, canDelete: false, canMoveDown: true }))
			.toEqual([{ id: "move-down", label: "Move down", variant: "default" }])
		const actions = buildProjectRowActions({ canRevealInFinder: false, pinned: true, unavailable: true })
		expect(actions[0].label).toBe("Unpin project")
		expect(actions.filter(action => action.disabled).map(action => action.id)).toEqual(["reveal", "create-worktree"])
	})

	test("folder reveal labels match the desktop platform", () => {
		expect(
			["win32", "darwin", "linux", undefined].map((platform) =>
				buildProjectRowActions({ canRevealInFinder: true, platform }).filter(
					(action) => action.id === "reveal",
				),
			),
		).toEqual([
			[{ id: "reveal", label: "Show in Explorer", variant: "default", disabled: false }],
			[{ id: "reveal", label: "Reveal in Finder", variant: "default", disabled: false }],
			[{ id: "reveal", label: "Show in file manager", variant: "default", disabled: false }],
			[{ id: "reveal", label: "Show in file manager", variant: "default", disabled: false }],
		])
	})
})
