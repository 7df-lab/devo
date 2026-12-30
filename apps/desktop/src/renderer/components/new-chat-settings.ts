import {
	type ComposerPermissionProfile,
	stashComposerPermissionForSession,
} from "./chat/composer-permission"

type LaunchSettings = {
	sessionId: string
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
	{ sessionId, permissionProfile, goal }: LaunchSettings,
): Promise<void> {
	if (permissionProfile !== undefined || goal?.modelID || goal?.reasoningEffort) {
		if (!client?.session?.updateSettings) {
			throw new Error("Cannot apply the selected options: session settings are unavailable")
		}
		// Never launch under a potentially more permissive inherited policy.
		await client.session.updateSettings({
			sessionId,
			...(permissionProfile !== undefined ? { permissionProfile } : {}),
			...(goal?.modelID ? { modelID: goal.modelID } : {}),
			...(goal?.reasoningEffort ? { reasoningEffort: goal.reasoningEffort } : {}),
		})
	}
	// Native goal creation schedules the continuation. Do not send a duplicate turn.
	if (goal) {
		if (!client?.goal) throw new Error("The connected runtime does not support goals")
		await client.goal.set({ sessionId, objective: goal.objective })
	}
	if (permissionProfile !== undefined) {
		stashComposerPermissionForSession(sessionId, permissionProfile)
	}
}
