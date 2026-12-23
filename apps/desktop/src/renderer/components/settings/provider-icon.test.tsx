import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ProviderIcon } from "./provider-icon"

test.each(["constructor", "toString", "__proto__"])("custom ID %s renders like any unknown provider", (id) => {
	const icon = renderToStaticMarkup(<ProviderIcon id={id} name="Custom" />)
	expect(icon).toContain(`src="https://models.dev/logos/${id}.svg"`)
	const local = renderToStaticMarkup(<ProviderIcon id={id} name="Custom" source="local" />)
	expect(local).not.toContain("<img")
	expect(local).toContain(">C</div>")
})
