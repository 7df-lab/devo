import {
	type ComposerPermissionProfile,
	stashComposerPermissionForSession,
} from "./chat/composer-permission"

type LaunchSettings = {
	sessionId: string
	mode: "build" | "plan"
	permissionProfile?: ComposerPermissionProfile
	goal?: { objective: string; modelID?: string; reasoningEffort?: string }
}

type LaunchSettingsClient = {
	session?: {
		updateSettings?: (settings: Omit<LaunchSettings, "goal"> & { modelID?: string; reasoningEffort?: string }) => Promise<unknown>
	}
	goal?: {
		set: (params: { sessionId: string; objective: string }) => Promise<unknown>
	}
}

/** Apply explicit composer choices without replacing the server's inherited policy. */
export async function persistNewChatLaunchSettings(
	client: LaunchSettingsClient | null | undefined,
	{ sessionId, mode, permissionProfile, goal }: LaunchSettings,
): Promise<void> {
	if (!client?.session?.updateSettings) {
		if (goal) throw new Error("Cannot start the goal without session settings")
		if (permissionProfile !== undefined) {
			throw new Error("Cannot apply the selected permission profile: session settings are unavailable")
		}
		return
	}
	try {
		await client.session.updateSettings({
			sessionId,
			mode,
			...(permissionProfile !== undefined ? { permissionProfile } : {}),
			...(goal?.modelID ? { modelID: goal.modelID } : {}),
			...(goal?.reasoningEffort ? { reasoningEffort: goal.reasoningEffort } : {}),
		})
	} catch (err) {
		// Never launch under a potentially more permissive inherited policy.
		if (permissionProfile !== undefined || goal) throw err
		console.error("Failed to persist launch session settings:", err)
	}
	// Native goal creation schedules the continuation. Do not send a duplicate turn.
	if (goal) {
		if (!client.goal) throw new Error("The connected runtime does not support goals")
		await client.goal.set({ sessionId, objective: goal.objective })
	}
	if (permissionProfile !== undefined) {
		stashComposerPermissionForSession(sessionId, permissionProfile)
	}
}
