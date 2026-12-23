import { atomFamily } from "jotai-family"
import { atomWithStorage } from "jotai/utils"
import {
	DEFAULT_SIDEBAR_PREFERENCES,
	type SidebarPreferences,
	type SidebarOrganization,
} from "./sidebar-data"

export const sidebarPreferencesAtom = atomWithStorage<SidebarPreferences>(
	"devo:sidebarPreferences",
	DEFAULT_SIDEBAR_PREFERENCES,
)

export const sidebarOrganizationFamily = atomFamily((serverId: string) =>
	atomWithStorage<SidebarOrganization>(`devo:sidebarOrganization:${serverId}`, {}),
)
