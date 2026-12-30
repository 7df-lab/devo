import { describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { SlashCommandPopover } from "./slash-command-popover"

for (const session of ["new", "existing"] as const) {
	describe(`/plan suggestions in ${session} chats`, () => {
		const plan = { name: "plan", enabled: true }
		const disabled = { ...plan, enabled: false }

		function render(skills?: (typeof plan)[]) {
			const client = new QueryClient()
			if (skills) client.setQueryData(["skills", "project"], skills)
			return renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<SlashCommandPopover
						session={session}
						directory="project"
						query=""
						open
						enabled
						onSelect={() => {}}
						onClose={() => {}}
					/>
				</QueryClientProvider>,
			)
		}

		test("suggests the skill while loading or when uniquely available", () => {
			expect(render()).toContain("/plan")
			expect(render([plan])).toContain("/plan")
		})

		test("omits unavailable or ambiguous skills without hiding other commands", () => {
			for (const skills of [[], [disabled], [plan, plan], [plan, disabled]]) {
				const menu = render(skills)
				expect(menu).not.toContain("/plan")
				expect(menu).toContain("/goal")
			}
		})
	})
}
