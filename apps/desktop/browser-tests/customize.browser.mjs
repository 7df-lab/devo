import { test, expect } from "@playwright/test"

for (const [kind, action, field, prefix] of [
	["commands", "Add command", "Prompt", "command"],
	["subagents", "Add preset", "Worker instructions", "delegate"],
]) {
	test(`${kind} keep failed drafts and expose a copyable invocation`, async ({ page, context }, testInfo) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"])
		await page.setViewportSize({ width: 360, height: 740 })
		await page.goto(`/customize.html?kind=${kind}&fail`)
		await page.getByRole("button", { name: action }).click()
		await page.getByLabel("Name", { exact: true }).fill("review")
		const body = page.getByLabel(field, { exact: true })
		await body.fill("Check pending changes.")
		await page.getByRole("button", { name: "Save" }).click()
		await expect(page.getByRole("alert")).toContainText("already exists")
		await expect(body).toHaveValue("Check pending changes.")
		await page.getByLabel("Name", { exact: true }).fill("review-again")
		await page.getByRole("button", { name: "Save" }).click()
		const mention = `$${prefix}-review-again`
		const copy = page.getByRole("button", { name: `Copy ${mention}` })
		await copy.click()
		await expect(page.getByRole("status")).toContainText("Copied")
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(mention + " ")
		expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(360)
		await page.screenshot({ path: testInfo.outputPath("customization.png") })
		await page.getByRole("searchbox").fill("missing")
		await expect(copy).toHaveCount(0)
		await page.getByRole("searchbox").clear()
		await page.getByRole("button", { name: "Remove review-again" }).click()
		await expect(copy).toHaveCount(0)
	})
}

test("hook cancellation preserves the selected event, shell and command", async ({ page }) => {
	await page.goto("/customize.html?kind=hooks&cancel")
	await page.getByRole("button", { name: "Add hook" }).click()
	await page.getByRole("combobox", { name: "Event", exact: true }).selectOption("SubagentStart")
	await page.getByRole("combobox", { name: "Shell", exact: true }).selectOption("powershell")
	await page.getByLabel("Command", { exact: true }).fill("Write-Output ok")
	await page.getByRole("button", { name: "Review hook" }).click()
	await expect(page.getByLabel("Command", { exact: true })).toHaveValue("Write-Output ok")
	await expect(page.getByRole("combobox", { name: "Shell", exact: true })).toHaveValue("powershell")
	await page.getByRole("button", { name: "Review hook" }).click()
	await expect(page.getByRole("heading", { name: "SubagentStart" })).toBeVisible()
	await expect(page.getByRole("status")).toContainText("Restart the local server")
})

test("plugin cancellation does nothing and offline refresh cannot report activation", async ({ page }) => {
	await page.goto("/customize.html?kind=plugins&cancel&offline")
	const install = page.getByRole("button", { name: "Install plugin" })
	await install.click()
	await expect(page.getByText("No local skill plugins yet.")).toBeVisible()
	await install.click()
	await expect(page.getByRole("button", { name: "Copy $verify" })).toBeVisible()
	await expect(page.getByRole("status")).toContainText("Saved locally. Local server offline.")
})
