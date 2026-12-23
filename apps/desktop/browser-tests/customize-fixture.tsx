import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import React, { useState } from "react"
import { createRoot } from "react-dom/client"
import { LocalCustomizations } from "../src/renderer/components/customize/local-customizations"
import type { Customization, CustomizationAPI, CustomizationKind } from "../src/shared/customizations"
import "./fixture.css"

const search = new URLSearchParams(location.search)
const kind = search.get("kind") as CustomizationKind
let items: Customization[] = []
let cancel = search.has("cancel")
let fail = search.has("fail")
function save(row: Customization) {
	if (cancel) {
		cancel = false
		return null
	}
	items.push(row)
	return row
}
const api: CustomizationAPI = {
	async list() { return [...items] },
	async createPreset({ name, kind, instructions }) {
		if (fail) {
			fail = false
			throw new Error("A skill with this name already exists.")
		}
		const id = `${kind === "commands" ? "command" : "delegate"}-${name}`
		return save({ name, kind, detail: instructions, id, skills: [id] })!
	},
	async addHook(draft) {
		return save({ kind: "hooks", name: draft.event, id: "hook", detail: draft.command, skills: [] })
	},
	async installPlugin() {
		return save({ kind: "plugins", name: "Review", id: "pack", detail: "Local folder", skills: ["verify"] })
	},
	async remove(_kind, id) {
		items = items.filter((item) => item.id !== id)
		return true
	},
}

function Fixture() {
	const [query, setQuery] = useState("")
	return (
		<main className="mx-auto max-w-5xl space-y-4 p-4">
			<input type="search" aria-label="Search" value={query} onChange={(event) => setQuery(event.target.value)} />
			<LocalCustomizations
				kind={kind} api={api} searchQuery={query} onCreated={() => setQuery("")}
				openConfig={async () => undefined}
				refreshSkills={async () => {
					if (search.has("offline")) throw new Error("Local server offline.")
				}}
			/>
		</main>
	)
}

createRoot(document.getElementById("root")!).render(
	<QueryClientProvider client={new QueryClient()}><Fixture /></QueryClientProvider>,
)
