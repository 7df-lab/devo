import { usePromptInputController } from "@devo/ui/components/ai-elements/prompt-input"
import { useAtom } from "jotai"
import { ArrowUpLeft, X } from "lucide-react"
import { useEffect, useState } from "react"
import { followUpFamily } from "../../atoms/follow-up"

/** Mounted inside the keyed session composer. Only offer live results. */
export function ComposerFollowUp({ sessionId, available }: { sessionId: string; available: boolean }) {
	const [offer, setOffer] = useAtom(followUpFamily(sessionId))
	const [initial] = useState(offer)
	const { textInput, attachments } = usePromptInputController()
	const blocked = !available || textInput.value.length > 0 || attachments.files.length > 0

	useEffect(() => {
		if (offer && (initial === offer || blocked)) {
			setOffer(current => current === offer ? null : current)
		}
	}, [offer, initial, blocked, setOffer])

	if (!offer || initial === offer || blocked) return null
	return (
		<div data-align="block-start" className="mx-2 mt-2 flex min-w-0 items-center self-stretch rounded-md bg-muted/50 text-xs text-muted-foreground">
			<button
				type="button"
				className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1.5 text-left hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
				title={offer.text}
				onClick={event => {
					const editor = event.currentTarget.form?.querySelector<HTMLTextAreaElement>("textarea[data-prompt-input]")
					if (!editor || editor.disabled || editor.value) return
					textInput.setInput(offer.text)
					setOffer(null)
					editor.focus()
				}}
			>
				<ArrowUpLeft aria-hidden className="size-3.5 shrink-0 stroke-[1.5]" />
				<span className="sr-only">Insert suggested follow-up </span>
				<span className="text-pretty">{offer.text}</span>
			</button>
			<button type="button" aria-label="Dismiss suggestion" onClick={() => setOffer(null)}
				className="shrink-0 rounded-md p-1.5 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
				<X aria-hidden className="size-3.5 stroke-[1.5]" />
			</button>
		</div>
	)
}
