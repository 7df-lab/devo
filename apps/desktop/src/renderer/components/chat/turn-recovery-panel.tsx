import type { useTurnRecovery } from "../../hooks/use-turn-recovery"

export function TurnRecoveryPanel({ state, pendingAgentMessages, connected }: {
    state: ReturnType<typeof useTurnRecovery>
    pendingAgentMessages: number
    connected: boolean
}) {
    if (!state.recovery) return null
    return (
        <section aria-label="Interrupted turn recovery" className="mb-2 rounded-xl border border-border bg-background p-3 text-sm">
            <p>Turn paused. Use /recover to resume unfinished work. Sending a new message skips this turn and runs waiting messages first.</p>
            {state.recovery.reason && <p className="mt-1 text-xs text-muted-foreground">{state.recovery.reason}</p>}
            {pendingAgentMessages > 0 && (
                <p className="mt-1 text-xs text-muted-foreground">
                    {pendingAgentMessages} agent {pendingAgentMessages === 1 ? "message" : "messages"} pending
                </p>
            )}
            {state.error && <p role="alert" className="mt-1 text-xs text-destructive">{state.error}</p>}
            <div className="mt-2 flex gap-2">
                <button type="button" disabled={!connected || state.pending} onClick={() => void state.recover().catch(() => {})}
                    className="rounded-md bg-primary px-3 py-1 text-primary-foreground disabled:opacity-50">Recover</button>
            </div>
        </section>
    )
}
