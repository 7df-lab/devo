import { dialog, ipcMain } from "electron"
import type { CustomizationKind, HookDraft, PresetDraft } from "../shared/customizations"
import { addHook, listHooks, removeHook, validateHook } from "./customization-hooks"
import { installPackage, listPackages, pluginPackage, presetPackage, removePackage } from "./customization-skills"
import { findDevoHome } from "./native-traffic-log"
import { getSettings } from "./settings-store"

function localHome() {
	if (getSettings().servers.activeServerId !== "local") {
		throw new Error("Switch to the local server before managing local customizations.")
	}
	return findDevoHome()
}

// Serialize mutations across windows, including the final settings check.
// Never put command text or skill bodies in the IPC logs.
let writing: Promise<unknown> = Promise.resolve()
function mutate<T>(operation: (home: string) => Promise<T>): Promise<T> {
	const write = writing.then(() => operation(localHome()))
	writing = write.catch(() => undefined)
	return write
}

export function registerCustomizationHandlers() {
	ipcMain.handle("customize:list", async (_, kind: CustomizationKind) => {
		const home = localHome()
		if (kind === "hooks") return listHooks(home)
		return (await listPackages(home)).filter((row) => row.kind === kind)
	})

	ipcMain.handle("customize:preset", (_, draft: PresetDraft) =>
		mutate((home) => installPackage(home, presetPackage(draft))),
	)

	ipcMain.handle("customize:plugin", async () => {
		localHome()
		const selection = await dialog.showOpenDialog({
			title: "Choose a local skill plugin", properties: ["openDirectory"],
		})
		if (selection.canceled || !selection.filePaths.length) return null
		const pkg = await pluginPackage(selection.filePaths[0])
		const { response } = await dialog.showMessageBox({
			type: "warning", buttons: ["Cancel", "Install plugin"], defaultId: 0, cancelId: 0,
			message: `Install ${pkg.row.name} for all local projects?`,
			detail: `${selection.filePaths[0]}\n\n${pkg.row.skills.map((name) => "$" + name).join(", ")}\n\nOnly install trusted instructions and resources. Scripts can run when you invoke a skill. No hooks or automatic invocation will be enabled.`,
		})
		return response === 1 ? mutate((home) => installPackage(home, pkg)) : null
	})

	ipcMain.handle("customize:hook", async (_, draft: HookDraft) => {
		localHome()
		const spec = validateHook(draft)
		const shell = spec.shell === "powershell" ? "PowerShell (pwsh)" : process.platform === "win32" ? "cmd.exe" : "system shell"
		const { response } = await dialog.showMessageBox({
			type: "warning", buttons: ["Cancel", "Enable hook"], defaultId: 0, cancelId: 0,
			message: `Run on every ${spec.event} event?`,
			detail: `${shell}\n${spec.command}\n\nThis command runs automatically as your user in all local projects with access to event data. Only enable commands you trust.`,
		})
		return response === 1 ? mutate((home) => addHook(home, spec)) : null
	})

	ipcMain.handle("customize:remove", async (_, kind: CustomizationKind, id: string) => {
		const rows = kind === "hooks" ? await listHooks(localHome()) : await listPackages(localHome())
		const row = rows.find((item) => item.kind === kind && item.id === id)
		if (!row) throw new Error("This item changed. Refresh before removing it.")
		const { response } = await dialog.showMessageBox({
			type: "question", buttons: ["Cancel", "Remove"], defaultId: 0, cancelId: 0,
			message: `Remove ${row.name} from all local projects?`,
			detail: kind === "hooks" ? row.detail : "Desktop will move the files into a hidden backup in your user skills folder.",
		})
		if (response !== 1) return false
		await mutate((home) => kind === "hooks" ? removeHook(home, id) : removePackage(home, kind, id))
		return true
	})
}
