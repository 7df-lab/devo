import type { ModelRef, ProviderCatalogData, ProvidersData } from "../../hooks/use-devo-data"
import type { ModelDirectoryData } from "../../hooks/use-model-directory"

export interface PickerModel {
	value: string
	selection: ModelRef
	providerID: string
	providerName: string
	modelID: string
	displayName: string
	ready: boolean
	/** Saved connections and routes without a setup template belong in Connections. */
	setup?: "manage"
}

/** Native preference values are authoritative, including connection and variant paths. */
export function buildPickerModels(
	available: ProvidersData | null,
	catalog: ProviderCatalogData | null,
	directory: ModelDirectoryData | null = null,
): PickerModel[] {
	const models = new Map<string, PickerModel>()
	const providers = new Map(catalog?.providers.map((provider) => [provider.id, provider]))
	for (const provider of available?.providers ?? []) {
		for (const [modelID, model] of Object.entries(provider.models)) {
			const canonical = provider.id === "session" ? modelID : `${provider.id}/${modelID}`
			const providerID =
				provider.id === "session" && modelID.includes("/") ? modelID.split("/")[0] : provider.id
			const providerInfo = providers.get(providerID)
			const localID =
				provider.id === "session" && modelID.includes("/")
					? modelID.slice(providerID.length + 1)
					: modelID
			models.set(canonical, {
				value: canonical,
				selection: { providerID: provider.id, modelID },
				providerID,
				providerName: providerInfo?.name ?? (providerID === provider.id ? provider.name : providerID),
				modelID: localID,
				displayName:
					(model as { name?: string }).name === modelID
						? providerInfo?.models?.[localID]?.name || modelID
						: (model as { name?: string }).name || modelID,
				ready: true,
			})
		}
	}
	for (const model of directory?.models ?? []) {
		const providerID =
			model.providerId ?? (model.slug.includes("/") ? model.slug.split("/")[0] : "session")
		const provider = providers.get(providerID)
		if (model.enabled === false || provider?.enabled === false || models.has(model.slug)) continue
		models.set(model.slug, {
			value: model.slug,
			selection: { providerID: "session", modelID: model.slug },
			providerID,
			providerName: provider?.name ?? (providerID === "session" ? "Configured model" : providerID),
			modelID: model.modelId ?? model.slug.slice(model.slug.indexOf("/") + 1),
			displayName: model.displayName,
			ready: false,
		})
	}
	for (const provider of catalog?.providers ?? []) {
		if (!provider.enabled) continue
		for (const [modelID, model] of Object.entries(provider.models ?? {})) {
			if (model.enabled === false) continue
			const value = `${provider.id}/${modelID}`
			if (models.has(value)) continue
			models.set(value, {
				value,
				selection: { providerID: "session", modelID: value },
				providerID: provider.id,
				providerName: provider.name,
				modelID,
				displayName: model.name || modelID,
				ready: false,
			})
		}
	}
	// Native can omit a route from availability even if its connection is saved.
	// Only a known, unconfigured template may launch the initial credential form.
	for (const model of models.values()) {
		if (model.ready) continue
		const id = model.providerID
		if (!providers.has(id) || !catalog?.templateIds.has(id) || catalog.connectedIds.has(id)) {
			model.setup = "manage"
		}
	}
	return [...models.values()].sort(
		(left, right) =>
			Number(right.ready) - Number(left.ready) ||
			left.providerName.localeCompare(right.providerName) ||
			left.displayName.localeCompare(right.displayName) ||
			left.value.localeCompare(right.value),
	)
}

export function filterPickerModels(
	models: PickerModel[],
	search: string,
	scope: "ready" | "all",
): PickerModel[] {
	const route = search.trim()
	const query = route.toLowerCase()
	const terms = query.split(/\s+/).filter(Boolean)
	const matches = models.filter((model) => {
		if (scope === "ready" && !model.ready) return false
		if (!query) return true
		const text = `${model.value} ${model.displayName} ${model.modelID} ${model.providerName} ${model.providerID}`
			.toLowerCase()
		return terms.every((term) => text.includes(term))
	})
	// Enter selects the first row, even when a longer variant sorts ahead of the pasted route.
	if (query) {
		let exact = matches.findIndex((model) => model.value === route)
		if (exact < 0) exact = matches.findIndex((model) => model.value.toLowerCase() === query)
		if (exact > 0) matches.unshift(...matches.splice(exact, 1))
	}
	return matches
}
