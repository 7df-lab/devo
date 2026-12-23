/**
 * In-pane Customize gallery: search + pill tabs + content panel.
 * Shown in the main content area without replacing the sidebar or route.
 */

import { Input } from "@devo/ui/components/input"
import { cn } from "@devo/ui/lib/utils"
import { invocableSkills } from "@devo-ai/sdk/v2/skills"
import { useQueryClient } from "@tanstack/react-query"
import { useAtomValue, useStore } from "jotai"
import { SearchIcon } from "lucide-react"
import { useState } from "react"
import { activeServerIdAtom, serverConnectedAtom } from "../../atoms/connection"
import { discoveryAtom } from "../../atoms/discovery"
import { isMockModeAtom } from "../../atoms/mock-mode"
import { openMcpConfigFile } from "../../services/backend"
import { getBaseClient, getProjectClient } from "../../services/connection-manager"
import { LocalCustomizations } from "./local-customizations"
import { McpSettings } from "../settings/mcp-settings"
import { RuleSettings } from "../settings/rule-settings"
import { SkillSettings } from "../settings/skill-settings"

export type CustomizeTab =
	| "plugins"
	| "mcps"
	| "skills"
	| "subagents"
	| "rules"
	| "commands"
	| "hooks"

const TABS: { id: CustomizeTab; label: string }[] = [
	{ id: "plugins", label: "Plugins" },
	{ id: "mcps", label: "MCPs" },
	{ id: "skills", label: "Skills" },
	{ id: "subagents", label: "Subagents" },
	{ id: "rules", label: "Rules" },
	{ id: "commands", label: "Commands" },
	{ id: "hooks", label: "Hooks" },
]

export function CustomizeView() {
	const [query, setQuery] = useState("")
	const [tab, setTab] = useState<CustomizeTab>("plugins")
	const normalizedQuery = query.trim().toLowerCase()

	return (
		<div className="flex h-full flex-col overflow-hidden bg-background">
			<div className="mx-auto flex h-full w-full max-w-5xl flex-col px-4 py-6 sm:px-10 sm:py-8">
				<label className="relative block">
					<span className="sr-only">Search this category</span>
					<SearchIcon
						aria-hidden="true"
						className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 stroke-[1.5] text-muted-foreground"
					/>
					<Input
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						placeholder="Search this category..."
						className="h-9 rounded-lg border-border/50 bg-muted/40 pr-3 pl-9 shadow-none md:text-sm"
					/>
				</label>

				<div className="mt-4 flex flex-wrap gap-1" role="tablist" aria-label="Customize">
					{TABS.map((item) => (
						<button
							key={item.id}
							type="button"
							role="tab"
							aria-selected={tab === item.id}
							onClick={() => setTab(item.id)}
							className={cn(
								"h-7 rounded-md px-2.5 text-[13px] transition-colors",
								tab === item.id
									? "bg-muted font-medium text-foreground"
									: "bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
							)}
						>
							{item.label}
						</button>
					))}
				</div>

				{/* Flat content — no nested panel framing around SettingsSection cards */}
				<div className="mt-6 min-h-0 flex-1 overflow-y-auto">
					<CustomizePanel key={tab} tab={tab} searchQuery={normalizedQuery} onCreated={() => setQuery("")} />
				</div>
			</div>
		</div>
	)
}

function CustomizePanel({ tab, searchQuery, onCreated }: {
	tab: CustomizeTab
	searchQuery: string
	onCreated: () => void
}) {
	const queryClient = useQueryClient()
	const server = useAtomValue(activeServerIdAtom)
	const demo = useAtomValue(isMockModeAtom)
	const store = useStore()
	if (tab === "mcps") {
		return <McpSettings embedded searchQuery={searchQuery} />
	}
	if (tab === "skills") {
		return <SkillSettings embedded searchQuery={searchQuery} />
	}
	if (tab === "rules") {
		return <RuleSettings embedded searchQuery={searchQuery} />
	}

	if (server !== "local" || demo || typeof window === "undefined" || !window.devo?.customize) {
		return (
			<p className="text-sm text-muted-foreground">
				{demo ? "Turn off Demo Mode to manage local files." : "Choose the local server in Devo Desktop to manage these files."}
			</p>
		)
	}

	async function refreshSkills(expected: string[]) {
		const directory = store.get(discoveryAtom).projects[0]?.worktree
		if (!store.get(serverConnectedAtom) || store.get(activeServerIdAtom) !== "local") {
			throw new Error("The local server is offline.")
		}
		const client = (directory && getProjectClient(directory)) || getBaseClient()
		if (!client) throw new Error("The local server is offline.")
		const { data } = await client.app.skills({ forceReload: true })
		await Promise.all(["skills", "skills-settings", "agents", "commands"].map((key) =>
			queryClient.invalidateQueries({ queryKey: [key] }),
		))
		const available = invocableSkills(data ?? [])
		const missing = expected.filter((name) => !available.some((skill) => skill.name === name && skill.enabled !== false))
		if (missing.length) throw new Error(`Missing, disabled or ambiguous in this workspace: ${missing.join(", ")}.`)
	}

	return (
		<LocalCustomizations
			api={window.devo.customize}
			kind={tab}
			searchQuery={searchQuery}
			openConfig={openMcpConfigFile}
			refreshSkills={refreshSkills}
			onCreated={onCreated}
		/>
	)
}
