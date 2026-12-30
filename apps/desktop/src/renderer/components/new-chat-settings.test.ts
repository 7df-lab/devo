import { describe, expect, mock, test } from "bun:test"
import {
	COMPOSER_PERMISSION_PROFILES,
	takeComposerPermissionForSession,
} from "./chat/composer-permission"
import { persistNewChatLaunchSettings } from "./new-chat-settings"

describe("new-chat launch settings", () => {
	test("applies session settings before a Native goal starts its own continuation", async () => {
		const calls: unknown[] = []
		const sessionId = "launch-goal"
		const client = {
			session: { updateSettings: async (input: unknown) => calls.push(input) },
			goal: { set: async (input: unknown) => calls.push(input) },
		}
		await persistNewChatLaunchSettings(client, {
			sessionId, goal: { objective: "publish", modelID: "chosen", reasoningEffort: "high" },
		})
		expect(calls).toEqual([
			{ sessionId, modelID: "chosen", reasoningEffort: "high" },
			{ sessionId, objective: "publish" },
		])
	})

	test("a failed settings write cannot start a goal with different settings", async () => {
		const set = mock(async () => {})
		await expect(persistNewChatLaunchSettings({
			session: { updateSettings: async () => { throw new Error("unavailable") } },
			goal: { set },
		}, { sessionId: "blocked", goal: { objective: "publish", modelID: "chosen" } })).rejects.toThrow("unavailable")
		expect(set).not.toHaveBeenCalled()
	})

	test("inherits project permissions without writing settings or stashing a fallback", async () => {
		const sessionId = "inherited"
		const updateSettings = mock(async () => {})
		await persistNewChatLaunchSettings({ session: { updateSettings } }, { sessionId })
		expect(updateSettings).not.toHaveBeenCalled()
		expect(takeComposerPermissionForSession(sessionId)).toBeUndefined()
		await persistNewChatLaunchSettings(null, { sessionId })
	})

	for (const { id: permissionProfile } of COMPOSER_PERMISSION_PROFILES) {
		test(`persists and stashes explicit ${permissionProfile}`, async () => {
			const sessionId = `explicit-${permissionProfile}`
			const updateSettings = mock(async (_settings: Parameters<typeof persistNewChatLaunchSettings>[1]) => {})
			const settings = { sessionId, permissionProfile }
			await persistNewChatLaunchSettings({ session: { updateSettings } }, settings)
			expect(updateSettings.mock.calls).toEqual([[settings]])
			expect([
				takeComposerPermissionForSession(sessionId),
				takeComposerPermissionForSession(sessionId),
			]).toEqual([permissionProfile, undefined])
		})

		test(`rejects ${permissionProfile} without an available settings writer`, async () => {
			for (const client of [null, undefined, {}, { session: {} }]) {
				await expect(persistNewChatLaunchSettings(client, {
					sessionId: "no-client",
					permissionProfile,
				})).rejects.toThrow("session settings are unavailable")
				expect(takeComposerPermissionForSession("no-client")).toBeUndefined()
			}
		})

		test(`rejects a failed ${permissionProfile} write without stashing the unconfirmed choice`, async () => {
			const error = new Error("Settings unavailable")
			const updateSettings = mock(async () => { throw error })
			await expect(persistNewChatLaunchSettings({ session: { updateSettings } }, {
				sessionId: "failed-write",
				permissionProfile,
			})).rejects.toThrow(error)
			expect(takeComposerPermissionForSession("failed-write")).toBeUndefined()
		})
	}

	test("does not resolve or stash the explicit choice before the write is acknowledged", async () => {
		let acknowledge!: () => void
		const acknowledged = new Promise<void>((resolve) => { acknowledge = resolve })
		const updateSettings = mock(() => acknowledged)
		let finished = false
		const pending = persistNewChatLaunchSettings({ session: { updateSettings } }, {
			sessionId: "pending-write",
			permissionProfile: "default",
		}).then(() => { finished = true })
		await Promise.resolve()
		expect([finished, takeComposerPermissionForSession("pending-write")]).toEqual([false, undefined])
		acknowledge()
		await pending
		expect([finished, takeComposerPermissionForSession("pending-write")]).toEqual([true, "default"])
	})
})
