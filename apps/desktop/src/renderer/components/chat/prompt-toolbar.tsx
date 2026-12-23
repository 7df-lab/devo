import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@devo/ui/components/select"
import { Separator } from "@devo/ui/components/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@devo/ui/components/tooltip"
import { useAtomValue } from "jotai"
import {
	GitBranchIcon,
	MonitorIcon,
} from "lucide-react"
import { useMemo } from "react"
import { sessionNativeFamily } from "../../atoms/session-native"
import type {
	ModelRef,
	ProvidersData,
	SdkAgent,
	VcsData,
} from "../../hooks/use-devo-data"
import {
	getModelCurrentVariant,
	getModelVariants,
	modelAllowsDefaultVariant,
} from "../../hooks/use-devo-data"
import {
	computeContextUsage,
	formatPercentage,
} from "../../lib/session-metrics"
import { ModelSelector } from "./model-selector"
export { ModelSelector } from "./model-selector"

// ============================================================
// Shared toolbar trigger styles
// ============================================================

/**
 * Classes for SelectTrigger overrides. Uses `!` modifier to beat the base
 * component's `py-2 pl-2.5 pr-2 dark:bg-input/30 dark:hover:bg-input/50`.
 */
const TOOLBAR_TRIGGER_CN =
	"h-7! gap-1 border-none bg-transparent! hover:bg-muted! px-2! py-0! text-[13px] font-normal text-muted-foreground shadow-none transition-colors"

// ============================================================
// Agent Selector
// ============================================================

interface AgentSelectorProps {
	agents: SdkAgent[]
	selectedAgent: string | null
	defaultAgent?: string
	onSelectAgent: (agentName: string) => void
	disabled?: boolean
}

export function AgentSelector({
	agents,
	selectedAgent,
	defaultAgent,
	onSelectAgent,
	disabled,
}: AgentSelectorProps) {
	const missingDelegate = selectedAgent?.startsWith("delegate-") &&
		!agents.some(agent => agent.name === selectedAgent)
	if (missingDelegate) {
		return (
			<button type="button" disabled={disabled}
				className="text-xs text-muted-foreground hover:text-foreground"
				title={`${selectedAgent} is unavailable`}
				onClick={() => onSelectAgent("build")}
			>
				Agent unavailable · Switch to Build
			</button>
		)
	}
	if (agents.length === 0) return null

	// Resolve which agent to display. If the preferred name doesn't match any
	// available agent (e.g. stale session data, config reload), fall back to a
	// known-valid agent so the Radix Select always has a matching SelectItem.
	const preferred = selectedAgent ?? defaultAgent ?? agents[0]?.name ?? "build"
	const currentAgentObj =
		agents.find((a) => a.name === preferred) ??
		agents.find((a) => a.name === defaultAgent) ??
		agents[0]
	const currentAgent = currentAgentObj?.name ?? preferred

	return (
		<Select
			value={currentAgent}
			onValueChange={(v) => {
				if (v !== null) onSelectAgent(v)
			}}
			disabled={disabled}
		>
			<SelectTrigger className={TOOLBAR_TRIGGER_CN}>
				<span className="flex items-center gap-1.5">
					{currentAgentObj?.color && (
						<span
							className="inline-block size-2 rounded-full"
							style={{ backgroundColor: currentAgentObj.color }}
						/>
					)}
					<span className="capitalize">{currentAgent}</span>
				</span>
			</SelectTrigger>
			<SelectContent side="top" align="start" alignItemWithTrigger={false}>
				{agents.map((agent) => (
					<SelectItem key={agent.name} value={agent.name}>
						<div className="flex items-center gap-2">
							{agent.color && (
								<span
									className="inline-block size-2 rounded-full"
									style={{ backgroundColor: agent.color }}
								/>
							)}
							<span className="capitalize">{agent.name}</span>
						</div>
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	)
}

// ============================================================
// Model selector lives in model-selector.tsx.
// ============================================================

// ============================================================
// Variant Selector
// ============================================================

interface VariantSelectorProps {
	/** Available variant names for the current model */
	variants: string[]
	/** Currently selected variant (undefined = model default) */
	selectedVariant: string | undefined
	onSelectVariant: (variant: string | undefined) => void
	allowDefaultVariant?: boolean
	disabled?: boolean
}

export function VariantSelector({
	variants,
	selectedVariant,
	onSelectVariant,
	allowDefaultVariant = true,
	disabled,
}: VariantSelectorProps) {
	// Base UI Select needs an explicit items map so SelectValue can resolve
	// labels before the popup is opened (items only mount inside the portal).
	const items = useMemo(() => {
		const map: Record<string, string> = allowDefaultVariant
			? { __default__: "Default variant" }
			: {}
		for (const v of variants) {
			map[v] = v.charAt(0).toUpperCase() + v.slice(1)
		}
		return map
	}, [allowDefaultVariant, variants])

	if (variants.length === 0) return null

	// "default" is a sentinel for "no variant override".
	// If the selected variant isn't in the available list (e.g. stale restore),
	// fall back to the default sentinel when allowed, otherwise use the first
	// concrete option so reasoning-effort controls never show "Default variant".
	const value =
		selectedVariant && variants.includes(selectedVariant)
			? selectedVariant
			: allowDefaultVariant
				? "__default__"
				: variants[0]

	return (
		<Select
			value={value}
			onValueChange={(v) =>
				onSelectVariant(allowDefaultVariant && v === "__default__" ? undefined : (v ?? undefined))
			}
			disabled={disabled}
			items={items}
		>
			<SelectTrigger className={TOOLBAR_TRIGGER_CN}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent
				side="top"
				align="start"
				alignItemWithTrigger={false}
				className="min-w-[160px]"
			>
				{allowDefaultVariant && (
					<SelectItem value="__default__">
						<span className="text-muted-foreground">Default variant</span>
					</SelectItem>
				)}
				{variants.map((variant) => (
					<SelectItem key={variant} value={variant}>
						<span className="capitalize">{variant}</span>
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	)
}

// ============================================================
// Combined Prompt Toolbar
// ============================================================

export interface PromptToolbarProps {
	/** Available agents from Devo */
	agents: SdkAgent[]
	/** Currently selected agent name */
	selectedAgent: string | null
	/** Default agent from config */
	defaultAgent?: string
	onSelectAgent: (agentName: string) => void

	/** Workspace for the authoritative Native model choices. */
	directory: string | null
	/** Provider data for model selector */
	providers: ProvidersData | null
	/** The resolved effective model */
	effectiveModel: ModelRef | null
	/** Whether the user has explicitly overridden the model */
	hasModelOverride: boolean
	onSelectModel: (model: ModelRef | null) => void
	modelPickerOpen?: boolean
	onModelPickerOpenChange?: (open: boolean) => void

	/** Currently selected variant */
	selectedVariant: string | undefined
	onSelectVariant: (variant: string | undefined) => void

	disabled?: boolean
}

/**
 * Combined toolbar with agent, model, and variant selectors.
 * Renders inside the PromptInputFooter > PromptInputTools slot.
 */
export function PromptToolbar({
	agents,
	selectedAgent,
	defaultAgent,
	onSelectAgent,
	directory,
	providers,
	effectiveModel,
	hasModelOverride,
	onSelectModel,
	modelPickerOpen,
	onModelPickerOpenChange,
	selectedVariant,
	onSelectVariant,
	disabled,
}: PromptToolbarProps) {
	// Compute variants for the current effective model
	const variants = useMemo(() => {
		if (!effectiveModel || !providers) return []
		return getModelVariants(effectiveModel.providerID, effectiveModel.modelID, providers.providers)
	}, [effectiveModel, providers])
	const currentVariant = useMemo(() => {
		if (!effectiveModel || !providers) return undefined
		return getModelCurrentVariant(
			effectiveModel.providerID,
			effectiveModel.modelID,
			providers.providers,
		)
	}, [effectiveModel, providers])
	const allowDefaultVariant = useMemo(() => {
		if (!effectiveModel || !providers) return true
		return modelAllowsDefaultVariant(
			effectiveModel.providerID,
			effectiveModel.modelID,
			providers.providers,
		)
	}, [effectiveModel, providers])

	const hasAgents = agents.length > 0 || selectedAgent?.startsWith("delegate-")

	return (
		<div className="flex min-w-0 flex-wrap items-center gap-0.5">
			{hasAgents && (
				<AgentSelector
					agents={agents}
					selectedAgent={selectedAgent}
					defaultAgent={defaultAgent}
					onSelectAgent={onSelectAgent}
					disabled={disabled}
				/>
			)}

			{hasAgents && <Separator orientation="vertical" className="mx-0.5 my-2 self-stretch" />}

			<ModelSelector
				directory={directory}
				effectiveModel={effectiveModel}
				hasOverride={hasModelOverride}
				onSelectModel={onSelectModel}
				open={modelPickerOpen}
				onOpenChange={onModelPickerOpenChange}
				variants={variants}
				selectedVariant={selectedVariant}
				currentVariant={currentVariant}
				allowDefaultVariant={allowDefaultVariant}
				onSelectVariant={onSelectVariant}
				disabled={disabled}
			/>
		</div>
	)
}

// ============================================================
// Status Bar (below the input card)
// ============================================================

interface StatusBarProps {
	vcs: VcsData | null
	isConnected: boolean
	/** Whether the session is currently running */
	isWorking?: boolean
	/** Number of Escape presses toward abort (0 = none, 1 = first press) */
	interruptCount?: number
	/** Optional slot to replace the default branch display (e.g. interactive BranchPicker) */
	branchSlot?: React.ReactNode
	/** Optional extra slot rendered on the left side (e.g. worktree toggle) */
	extraSlot?: React.ReactNode
	/** Session ID for context usage computation */
	sessionId?: string
}

export function StatusBar({
	vcs,
	isConnected,
	isWorking,
	interruptCount,
	branchSlot,
	extraSlot,
	sessionId,
}: StatusBarProps) {
	return (
		<div className="flex min-w-0 items-center gap-3 overflow-hidden px-2 pt-2 text-[11px] text-muted-foreground/60">
			{/* Left side — environment + connection + interrupt hint */}
			<div className="flex shrink-0 items-center gap-3">
				{extraSlot ?? (
					<div className="flex items-center gap-1">
						<MonitorIcon className="size-3" />
						<span>Local</span>
					</div>
				)}

				{!isConnected && (
					<div className="flex items-center gap-1 text-yellow-500/70">
						<span className="inline-block size-1.5 rounded-full bg-yellow-500/70" />
						<span>Disconnected</span>
					</div>
				)}

				{/* Escape-to-abort hint — shown when session is working */}
				{isConnected && isWorking && (
					<div
						className={`flex items-center gap-1 transition-colors ${interruptCount && interruptCount > 0 ? "text-orange-400" : ""}`}
					>
						<kbd className="rounded border border-border px-1 py-0.5 font-mono text-[10px] leading-none">
							esc
						</kbd>
						<span>
							{interruptCount && interruptCount > 0 ? "press again to stop" : "interrupt"}
						</span>
					</div>
				)}
			</div>

			{/* Right side — context usage + git branch */}
			<div className="ml-auto flex min-w-0 items-center gap-3 overflow-hidden">
				{/* Context window usage */}
				{sessionId && <ContextUsageIndicator sessionId={sessionId} />}

				{/* Git branch — interactive picker or read-only display */}
				{branchSlot
					? branchSlot
					: vcs?.branch && (
							<div className="flex items-center gap-1">
								<GitBranchIcon className="size-3" />
								<span className="max-w-[140px] truncate">{vcs.branch}</span>
							</div>
						)}
			</div>
		</div>
	)
}

// ============================================================
// Context window usage indicator (for StatusBar)
// ============================================================

function ContextUsageIndicator({ sessionId }: { sessionId: string }) {
	const native = useAtomValue(sessionNativeFamily(sessionId))
	const { used, window, percent } = computeContextUsage(native)
	const label = percent === null ? "Context unavailable" : `Context usage ${percent}%`
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span
						tabIndex={0}
						aria-label={label}
						className="inline-flex items-center gap-1 tabular-nums hover:text-foreground"
					/>
				}
			>
				<ContextCircle percentage={percent ?? 0} size={12} strokeWidth={1.5} />
				<span>{percent === null ? "—" : formatPercentage(percent)}</span>
			</TooltipTrigger>
			<TooltipContent>
				<div className="space-y-1 text-xs">
					<p>{label}</p>
					<p>Tokens used {used?.toLocaleString() ?? "unavailable"}</p>
					<p>Context limit {window?.toLocaleString() ?? "unavailable"}</p>
				</div>
			</TooltipContent>
		</Tooltip>
	)
}

// ============================================================
// SVG circular progress
// ============================================================

function ContextCircle({
	percentage,
	size = 12,
	strokeWidth = 1.5,
}: {
	percentage: number
	size?: number
	strokeWidth?: number
}) {
	const radius = (size - strokeWidth) / 2
	const circumference = 2 * Math.PI * radius
	const offset = circumference - (Math.min(percentage, 100) / 100) * circumference

	const strokeColor =
		percentage >= 90 ? "stroke-red-400" : percentage >= 70 ? "stroke-yellow-400" : "stroke-current"

	return (
		<svg
			width={size}
			height={size}
			viewBox={`0 0 ${size} ${size}`}
			className="shrink-0"
			aria-hidden="true"
		>
			<circle
				cx={size / 2}
				cy={size / 2}
				r={radius}
				fill="none"
				className="stroke-muted-foreground/15"
				strokeWidth={strokeWidth}
			/>
			<circle
				cx={size / 2}
				cy={size / 2}
				r={radius}
				fill="none"
				className={strokeColor}
				strokeWidth={strokeWidth}
				strokeDasharray={circumference}
				strokeDashoffset={offset}
				strokeLinecap="round"
				transform={`rotate(-90 ${size / 2} ${size / 2})`}
			/>
		</svg>
	)
}
