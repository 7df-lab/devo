import { cn } from "@devo/ui/lib/utils"
import {
	CheckCircle2Icon,
	CircleDotIcon,
	ListTodoIcon,
	Loader2Icon,
	XCircleIcon,
} from "lucide-react"
import {
	TranscriptDisclosure,
	TranscriptDisclosureContent,
	TranscriptDisclosureTrigger,
} from "./transcript-disclosure"

export const DEVO_PLAN_ITEM_KIND = "plan"

export interface PlanEntry {
	content: string
	status: string
}

/** `update_plan` checklist — process-timeline tool cell, not final answer text. */
export function isChecklistPlanPart(metadata: Record<string, unknown> | undefined): boolean {
	return metadata?.["devo/itemKind"] === DEVO_PLAN_ITEM_KIND
}

/** Native camelCase plan statuses only — no snake_case aliases. */
function normalizePlanStatus(status: string): string {
	switch (status) {
		case "completed":
		case "inProgress":
		case "cancelled":
		case "pending":
			return status
		default:
			return "pending"
	}
}

export function planEntriesFromMetadata(metadata: Record<string, unknown> | undefined): PlanEntry[] {
	const raw = metadata?.planEntries
	if (!Array.isArray(raw)) return []
	return raw
		.map((entry) => {
			if (!entry || typeof entry !== "object") return null
			const value = entry as Record<string, unknown>
			const content = String(value.content ?? value.step ?? "").trim()
			if (!content) return null
			return {
				content,
				status: normalizePlanStatus(String(value.status ?? "pending")),
			}
		})
		.filter((entry): entry is PlanEntry => Boolean(entry?.content))
}

function PlanStepIcon({ status }: { status: string }) {
	switch (normalizePlanStatus(status)) {
		case "completed":
			return <CheckCircle2Icon className="size-3.5 text-emerald-500/80" />
		case "inProgress":
			return <Loader2Icon className="size-3.5 animate-spin text-blue-400/80" />
		case "cancelled":
			return <XCircleIcon className="size-3.5 text-muted-foreground/40" />
		default:
			return <CircleDotIcon className="size-3.5 text-muted-foreground/40" />
	}
}

function PlanChecklistBody({ entries }: { entries: PlanEntry[] }) {
	if (entries.length === 0) return null
	return (
		<ol className="space-y-1 px-1 py-1.5">
			{entries.map((entry, index) => (
				<li key={`${entry.content}-${index}`} className="flex items-start gap-2 text-xs">
					<span className="mt-0.5 shrink-0">
						<PlanStepIcon status={entry.status} />
					</span>
					<span
						className={cn(
							"min-w-0 flex-1 whitespace-pre-wrap",
							normalizePlanStatus(entry.status) === "completed" &&
								"text-muted-foreground line-through",
							normalizePlanStatus(entry.status) === "cancelled" &&
								"text-muted-foreground/70",
						)}
					>
						{entry.content}
					</span>
				</li>
			))}
		</ol>
	)
}

/**
 * Collapsible process-timeline row for `update_plan`.
 * Collapsed: "Updated plan". Expanded: the todo checklist.
 */
export function PlanChecklistRow({
	item,
	defaultOpen = false,
	open,
	onOpenChange,
}: {
	item: { text: string; metadata?: Record<string, unknown> }
	defaultOpen?: boolean
	open?: boolean
	onOpenChange?: (open: boolean) => void
}) {
	const entries = planEntriesFromMetadata(item.metadata)
	const expandable = entries.length > 0

	return (
		<TranscriptDisclosure
			defaultOpen={defaultOpen}
			expandable={expandable}
			open={open}
			onOpenChange={onOpenChange}
		>
			<TranscriptDisclosureTrigger
				label={
					<span className="inline-flex items-center gap-1.5">
						<ListTodoIcon className="size-3.5 stroke-[1.5] text-muted-foreground/70" aria-hidden="true" />
						<span>Updated plan</span>
					</span>
				}
			/>
			{expandable ? (
				<TranscriptDisclosureContent rail className="overflow-hidden">
					<PlanChecklistBody entries={entries} />
				</TranscriptDisclosureContent>
			) : null}
		</TranscriptDisclosure>
	)
}
