import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router"
import { Provider, useAtomValue } from "jotai"
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { appStore } from "../src/renderer/atoms/store"
import { AppSidebarContent } from "../src/renderer/components/sidebar"
import { archivedIds, chats } from "./sidebar-data"
import "./fixture.css"

function Fixture() {
	const hidden = useAtomValue(archivedIds)
	const [projects, setProjects] = useState([
		{ id: "other", slug: "other", directory: "/other", name: "Other", agentCount: 0, hasActiveAgent: false, lastActiveAt: 0 },
		{ id: "repo", slug: "project", directory: "/repo", name: "Project", agentCount: 3, hasActiveAgent: false, lastActiveAt: 10 },
	])
	return (
		<main className="flex h-screen w-72 flex-col">
			<AppSidebarContent projects={projects} agents={chats.filter(chat => !hidden.includes(chat.id))}
				onOpenCommandPalette={() => {}}
				onSaveFolder={async (directory, name, renamed) => {
					setProjects(rows => renamed ? rows.map(row => row.directory === directory ? { ...row, name } : row)
						: [...rows, { ...rows[0], id: name, directory, name }])
				}} />
		</main>
	)
}

const router = createRouter({ routeTree: createRootRoute({ component: Fixture }), history: createMemoryHistory() })
createRoot(document.getElementById("root")!).render(<Provider store={appStore}><RouterProvider router={router} /></Provider>)
