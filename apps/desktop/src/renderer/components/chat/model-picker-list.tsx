import {
	SearchableListPopoverEmpty,
	SearchableListPopoverList,
	SearchableListPopoverSearch,
	useSearchableListPopoverSearch,
} from "@devo/ui/components/searchable-list-popover"
import { CheckIcon, ChevronDownIcon, RefreshCwIcon, SearchIcon, Settings2Icon } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { ProviderIcon } from "../settings/provider-icon"
import { filterPickerModels, type PickerModel } from "./model-picker-data"

export function ModelPickerList({
	open = true,
	models,
	activeValue,
	loading,
	error,
	onRetry,
	onSelect,
	onManageProviders,
	refreshing = false,
	offline = false,
	onRefresh,
	unavailableReason = null,
}: {
	open?: boolean
	models: PickerModel[]
	activeValue: string | null
	loading: boolean
	error: string | null
	onRetry: () => void
	onSelect: (model: PickerModel) => void
	onManageProviders: () => void
	refreshing?: boolean
	offline?: boolean
	onRefresh?: () => void
	unavailableReason?: string | null
}) {
	const search = useSearchableListPopoverSearch()
	const [scope, setScope] = useState<"ready" | "all">("ready")
	const [providerID, setProviderID] = useState("")
	const [limit, setLimit] = useState(60)
	const listRef = useRef<HTMLDivElement>(null)
	const { providers, duplicateNames } = useMemo(() => {
		const names = new Map(models.map((model) => [model.providerID, model.providerName]))
		const seen = new Set<string>()
		const duplicateNames = new Set<string>()
		for (const name of names.values()) {
			if (seen.has(name)) duplicateNames.add(name)
			seen.add(name)
		}
		const providers = [...names]
			.map(([id, name]) => ({ id, label: duplicateNames.has(name) ? `${name} (${id})` : name }))
			.sort((a, b) => a.label.localeCompare(b.label))
		return { providers, duplicateNames }
	}, [models])
	const allMatches = useMemo(() => {
		const candidates = providerID ? models.filter((model) => model.providerID === providerID) : models
		return filterPickerModels(candidates, search, "all")
	}, [models, search, providerID])
	const filtered = useMemo(() => {
		if (scope === "all") return allMatches
		// Don't let Enter silently choose a different variant if the exact route needs setup.
		const first = allMatches[0]
		if (first && !first.ready && first.value.toLowerCase() === search.trim().toLowerCase()) return []
		return allMatches.filter((model) => model.ready)
	}, [allMatches, search, scope])
	useEffect(() => {
		setLimit(60)
		const viewport = listRef.current?.querySelector("[data-slot=scroll-area-viewport]")
		if (viewport) viewport.scrollTop = 0
	}, [search, scope, providerID])
	// A rapid reopen can reuse the popup while its exit animation is still running.
	useEffect(() => {
		if (open) return
		setProviderID("")
		setScope("ready")
		setLimit(60)
	}, [open])
	const pending = loading || refreshing
	const canBrowse = !unavailableReason && !pending && scope === "ready" && allMatches.length > 0
	let emptyMessage = "Connect a provider to get started"
	if (unavailableReason) emptyMessage = unavailableReason
	else if (pending) emptyMessage = "Loading models…"
	else if (error && !models.length) emptyMessage = "No models available"
	else if (canBrowse) emptyMessage = "No ready models match"
	else if (search.trim() || providerID) emptyMessage = "No matching models"

	return (
		<div
			onKeyDown={(event) => {
				if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
				if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return
				const rows = [
					...(listRef.current?.querySelectorAll<HTMLButtonElement>(
						"button[data-model-option]:not(:disabled)",
					) ?? []),
				]
				const index = rows.indexOf(document.activeElement as HTMLButtonElement)
				if (event.key === "Enter") {
					if (event.target instanceof HTMLInputElement) {
						event.preventDefault()
						rows[0]?.click()
					}
					return
				}
				if (!rows.length) return
				if (index === -1 && !(event.target instanceof HTMLInputElement)) return
				event.preventDefault()
				rows[
					index === -1
						? event.key === "ArrowDown"
							? 0
							: rows.length - 1
						: (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length
				].focus()
			}}
		>
			<SearchableListPopoverSearch
				placeholder="Search models or providers…"
				className="[&_input]:placeholder:text-muted-foreground"
				icon={<SearchIcon className="size-3.5 stroke-[1.5]" />}
			/>
			<div className="flex flex-wrap items-center gap-2 px-1.5 py-2">
				<div
					className="flex shrink-0 gap-0.5 rounded-lg bg-muted/70 p-0.5"
					role="group"
					aria-label="Model availability"
				>
					{(["ready", "all"] as const).map((value) => (
						<button
							key={value}
							type="button"
							aria-pressed={scope === value}
							onClick={() => setScope(value)}
							className={`rounded-md px-2 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring ${scope === value ? "bg-background font-medium text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
						>
							{value === "ready" ? "Ready to use" : "All models"}
						</button>
					))}
				</div>
				{(providers.length > 1 || providerID) && (
					<div className="relative ml-auto min-w-0 max-w-44 flex-[1_0_6rem]">
						<select
							aria-label="Filter by provider"
							value={providerID}
							onChange={(event) => setProviderID(event.currentTarget.value)}
							className="h-7 w-full cursor-pointer appearance-none truncate rounded-md border border-border/60 bg-popover pr-6 pl-2 text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring dark:[color-scheme:dark]"
						>
							<option value="">All providers</option>
							{providerID && !providers.some((provider) => provider.id === providerID) && (
								<option value={providerID}>{providerID}</option>
							)}
							{providers.map(({ id, label }) => (
								<option key={id} value={id}>{label}</option>
							))}
						</select>
						<ChevronDownIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 right-1.5 size-3.5 -translate-y-1/2 stroke-[1.5] text-muted-foreground" />
					</div>
				)}
			</div>
			<div ref={listRef}>
				<SearchableListPopoverList maxHeight="max-h-72">
					{filtered.slice(0, limit).map((model) => (
						<button
							key={model.value}
							type="button"
							data-model-option
							disabled={!!unavailableReason}
							title={model.value}
							aria-description={model.value}
							aria-label={`${model.displayName}, ${model.providerName}${unavailableReason ? ", unavailable" : model.ready ? "" : model.setup === "manage" ? ", manage providers" : ", connect provider"}`}
							aria-current={model.value === activeValue ? "true" : undefined}
							onClick={() => model.setup === "manage" ? onManageProviders() : onSelect(model)}
							className="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
						>
							<ProviderIcon id={model.providerID} name={model.providerName} size="xs" source="local" />
							<span className="min-w-0 flex-1">
								<span className="block truncate font-medium">{model.displayName}</span>
								<span className="block truncate text-[11px] text-muted-foreground">
									{duplicateNames.has(model.providerName) ? (
										<>{model.providerName} · {model.value}</>
									) : (
										<>{model.providerName} · {model.modelID}</>
									)}
								</span>
							</span>
							{model.ready && model.value === activeValue && (
								<CheckIcon aria-hidden="true" className="size-3.5 shrink-0 stroke-[1.5]" />
							)}
							{!model.ready && (
								<span className="shrink-0 text-xs text-muted-foreground">
									{unavailableReason ? "Unavailable" : model.setup === "manage" ? "Manage" : "Connect"}
								</span>
							)}
						</button>
					))}
					{!filtered.length && (
						<SearchableListPopoverEmpty>
							{emptyMessage}
							{canBrowse && (
								<button
									type="button"
									className="mt-2 block w-full text-foreground underline underline-offset-4"
									onClick={() => setScope("all")}
								>
									Show {allMatches.length} {allMatches.length === 1 ? "model" : "models"}
								</button>
							)}
							{providerID && !canBrowse && !unavailableReason && !pending && (
								<button
									type="button"
									className="mt-2 block w-full text-foreground underline underline-offset-4"
									onClick={() => setProviderID("")}
								>
									Clear provider filter
								</button>
							)}
						</SearchableListPopoverEmpty>
					)}
					{filtered.length > limit && (
						<button
							type="button"
							className="w-full px-3 py-2 text-xs text-muted-foreground hover:bg-muted"
							onClick={() => setLimit((value) => value + 60)}
						>
							Show more · {filtered.length - limit} remaining
						</button>
					)}
				</SearchableListPopoverList>
			</div>
			{error && (
				<div role="status" className="border-t px-3 py-2 text-xs text-destructive">
					Could not update models.{" "}
					<button type="button" disabled={refreshing} onClick={onRetry} className="underline">
						Retry
					</button>
				</div>
			)}
			<div className="flex flex-wrap items-center justify-between gap-1 border-t px-2 py-1.5 text-xs text-muted-foreground">
				<span aria-live="polite">
					{filtered.length} {filtered.length === 1 ? "model" : "models"}
				</span>
				{onRefresh && (
					<button
						type="button"
						onClick={onRefresh}
						disabled={refreshing || offline}
						className="flex items-center gap-1 rounded-md px-1 py-1.5 transition-colors hover:bg-muted hover:text-foreground disabled:opacity-60"
						title={offline ? "Offline mode is enabled" : "Update catalog from remote"}
					>
						<RefreshCwIcon aria-hidden="true" className={`size-3.5 stroke-[1.5] ${refreshing ? "motion-safe:animate-spin" : ""}`} />
						{refreshing ? "Updating…" : offline ? "Offline" : "Refresh"}
					</button>
				)}
				<button type="button" onClick={onManageProviders} className="flex items-center gap-1 rounded-md px-1 py-1.5 transition-colors hover:bg-muted hover:text-foreground">
					<Settings2Icon aria-hidden="true" className="size-3.5 stroke-[1.5]" />
					Manage providers
				</button>
			</div>
		</div>
	)
}
