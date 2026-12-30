import { Tooltip, TooltipContent, TooltipTrigger } from "@devo/ui/components/tooltip"
import { cn } from "@devo/ui/lib/utils"
import { GoalIcon, XIcon } from "lucide-react"

export function ComposerGoalChip({
	onRemove,
	disabled = false,
}: {
	onRemove: () => void
	disabled?: boolean
}) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<div
						className={cn(
							"group inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs transition-colors",
							"text-muted-foreground hover:bg-muted hover:text-foreground",
							disabled && "pointer-events-none opacity-50",
						)}
					/>
				}
			>
				<button
					type="button"
					aria-label="Remove Goal"
					disabled={disabled}
					onClick={onRemove}
					className="pointer-events-none relative inline-flex size-3.5 shrink-0 items-center justify-center transition-colors group-focus-within:pointer-events-auto group-hover:pointer-events-auto focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
				>
					<GoalIcon
						className="size-3.5 stroke-[1.5] opacity-100 transition-opacity group-focus-within:opacity-0 group-hover:opacity-0"
						aria-hidden="true"
					/>
					<XIcon
						className="absolute size-3.5 stroke-[1.5] opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
						aria-hidden="true"
					/>
				</button>
				<span className="font-medium">Goal</span>
			</TooltipTrigger>
			<TooltipContent side="top" align="start" className="max-w-[220px]">
				<div className="text-xs">The next message sets a session goal</div>
			</TooltipContent>
		</Tooltip>
	)
}
