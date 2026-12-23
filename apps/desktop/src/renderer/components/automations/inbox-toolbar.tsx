import { Button } from "@devo/ui/components/button"
import { FilterIcon, PlusIcon } from "lucide-react"
import { inboxFilters, type InboxFilter } from "./inbox-filter"

interface InboxToolbarProps {
	onNewClick: () => void
	filter: InboxFilter
	onFilter: (filter: InboxFilter) => void
}

export function InboxToolbar({ onNewClick, filter, onFilter }: InboxToolbarProps) {
	return (
		<div className="flex flex-wrap items-center gap-2 border-b border-border/50 px-4 py-3">
			<h1 className="text-[13px] font-medium tracking-tight">Automations</h1>

			<div className="ml-auto flex items-center gap-1">
				<label className="relative inline-flex h-7 items-center rounded-md text-xs hover:bg-accent focus-within:ring-1 focus-within:ring-ring">
					<FilterIcon aria-hidden className="pointer-events-none absolute left-1.5 size-3.5 stroke-[1.5]" />
					<select
						aria-label="Filter automations and runs"
						className="h-full max-w-36 cursor-pointer rounded-md bg-transparent pl-6 pr-1 outline-none [&>option]:bg-background"
						value={filter}
						onChange={event => onFilter(event.target.value as InboxFilter)}
					>
						{Object.entries(inboxFilters).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
					</select>
				</label>

				<Button variant="ghost" size="sm" className="h-7 gap-1 text-xs" onClick={onNewClick}>
					<PlusIcon className="size-3.5 stroke-[1.5]" />
					New
				</Button>
			</div>
		</div>
	)
}
