/**
 * Scrollable list with sticky section headers: "Scheduled", "Runs", "Archived".
 *
 * Groups automation configs (Scheduled) and runs (Runs/Archived) into sections.
 */

import { useNavigate, useParams } from "@tanstack/react-router"
import { useSetAtom } from "jotai"
import { useCallback, useMemo } from "react"
import type { Automation, AutomationRun } from "../../../preload/api"
import { archiveRunLocalAtom, markRunReadLocalAtom } from "../../atoms/automations"
import { useAutomationRuns, useAutomations } from "../../hooks/use-automations"
import { archiveAutomationRun, markAutomationRunRead } from "../../services/backend"
import { AutomationRow } from "./automation-row"
import { InboxRunRow } from "./inbox-run-row"
import { filterInbox, type InboxFilter } from "./inbox-filter"
import { toast } from "sonner"

interface InboxRunListProps {
	filter?: InboxFilter
	onEditAutomation: (automation: Automation) => void
	onRunNow: (automationId: string) => void
	onTogglePause: (automation: Automation) => void
	onDeleteAutomation: (automationId: string) => void
}

// ============================================================
// Helpers
// ============================================================

function getRunProjectLabel(run: AutomationRun): string | null {
	if (!run.workspace) return null
	return run.workspace.split("/").pop() ?? null
}

// ============================================================
// Section header
// ============================================================

function SectionHeader({ label }: { label: string }) {
	return (
		<div className="sticky top-0 z-10 bg-background/95 px-4 py-1.5 backdrop-blur-sm">
			<span className="text-xs font-medium text-muted-foreground">{label}</span>
		</div>
	)
}

// ============================================================
// Main component
// ============================================================

export function InboxRunList({
	filter = "all",
	onEditAutomation,
	onRunNow,
	onTogglePause,
	onDeleteAutomation,
}: InboxRunListProps) {
	const automations = useAutomations()
	const runs = useAutomationRuns()
	const navigate = useNavigate()
	const params = useParams({ strict: false }) as {
		automationId?: string
		runId?: string
	}
	const selectedAutomationId = params.automationId ?? null
	const selectedRunId = params.runId ?? null
	const archiveLocal = useSetAtom(archiveRunLocalAtom)
	const markReadLocal = useSetAtom(markRunReadLocalAtom)

	const handleArchive = useCallback(
		(runId: string) => {
			archiveAutomationRun(runId).then(() => archiveLocal(runId)).catch(() => toast.error("Could not archive this run"))
		},
		[archiveLocal],
	)

	const handleMarkRead = useCallback(
		(runId: string) => {
			markAutomationRunRead(runId).then(() => markReadLocal(runId)).catch(() => toast.error("Could not mark this run as read"))
		},
		[markReadLocal],
	)

	// Build an automation name lookup
	const automationMap = useMemo(() => {
		const map = new Map<string, Automation>()
		for (const a of automations) {
			map.set(a.id, a)
		}
		return map
	}, [automations])

	const { scheduled, current, archived } = useMemo(
		() => filterInbox(automations, runs, filter), [automations, runs, filter],
	)
	const isEmpty = scheduled.length === 0 && current.length === 0 && archived.length === 0

	if (isEmpty) {
		return (
			<div className="flex flex-1 items-center justify-center p-4">
				<p className="text-sm text-muted-foreground">{filter === "all" ? "No automations yet" : "No matches for this filter"}</p>
			</div>
		)
	}

	return (
		<div className="flex-1 overflow-y-auto">
			{/* Scheduled section */}
			{scheduled.length > 0 && (
				<div>
					<SectionHeader label="Scheduled" />
					<div className="px-1 pb-1">
						{scheduled.map((automation) => (
							<AutomationRow
								key={automation.id}
								automation={automation}
								isSelected={automation.id === selectedAutomationId && !selectedRunId}
								onClick={() =>
									navigate({
										to: "/automations/$automationId",
										params: { automationId: automation.id },
									})
								}
								onEdit={onEditAutomation}
								onRunNow={onRunNow}
								onTogglePause={onTogglePause}
								onDelete={onDeleteAutomation}
							/>
						))}
					</div>
				</div>
			)}

			{/* Current runs */}
			{current.length > 0 && (
				<div>
					<SectionHeader label="Runs" />
					<div className="px-1 pb-1">
						{current.map((run) => {
							const automation = automationMap.get(run.automationId)
							return (
								<InboxRunRow
									key={run.id}
									run={run}
									automationName={automation?.name ?? "Unknown"}
									projectLabel={getRunProjectLabel(run)}
									isSelected={run.id === selectedRunId}
									onClick={() =>
										navigate({
											to: "/automations/$automationId/runs/$runId",
											params: { automationId: run.automationId, runId: run.id },
										})
									}
									onArchive={handleArchive}
									onMarkRead={handleMarkRead}
								/>
							)
						})}
					</div>
				</div>
			)}

			{/* Archived section */}
			{archived.length > 0 && (
				<div>
					<SectionHeader label="Archived" />
					<div className="px-1 pb-1">
						{archived.map((run) => {
							const automation = automationMap.get(run.automationId)
							return (
								<InboxRunRow
									key={run.id}
									run={run}
									automationName={automation?.name ?? "Unknown"}
									projectLabel={getRunProjectLabel(run)}
									isSelected={run.id === selectedRunId}
									onClick={() =>
										navigate({
											to: "/automations/$automationId/runs/$runId",
											params: { automationId: run.automationId, runId: run.id },
										})
									}
									onArchive={handleArchive}
									onMarkRead={handleMarkRead}
								/>
							)
						})}
					</div>
				</div>
			)}
		</div>
	)
}
