import { PromptInputSubmit, usePromptInputController } from "@devo/ui/components/ai-elements/prompt-input"

export function ComposerSubmitControls({
	isWorking,
	isConnected,
	canSend,
	isRecovering = false,
	onStop,
}: {
	isWorking: boolean
	isConnected: boolean
	canSend: boolean
	isRecovering?: boolean
	onStop: () => void
}) {
	const { textInput } = usePromptInputController()
	const hasDraft = textInput.value.trim().length > 0
	const sendLabel = isRecovering ? "Continue and send" : isWorking ? "Queue message" : "Send message"

	return (
		<>
			{isWorking && (
				<PromptInputSubmit
					disabled={!isConnected}
					variant={hasDraft ? "ghost" : "default"}
					status="streaming"
					onStop={onStop}
				/>
			)}
			{(!isWorking || hasDraft) && (
				<PromptInputSubmit
					aria-label={isRecovering || isWorking ? sendLabel : "Submit"}
					title={sendLabel}
					size={isRecovering ? "sm" : "icon-sm"}
					disabled={!canSend || (isRecovering && !hasDraft)}
				>
					{isRecovering ? sendLabel : undefined}
				</PromptInputSubmit>
			)}
		</>
	)
}
