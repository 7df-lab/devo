import type { useTurnRecovery } from "../../hooks/use-turn-recovery"

export function TurnRecoveryPanel({ state, pendingAgentMessages, connected }: {
    state: ReturnType<typeof useTurnRecovery>
    pendingAgentMessages: number
    connected: boolean
}) {
    if (!state.recovery) return null
    return (
        <section aria-label="Interrupted turn recovery" className="mb-2 rounded-xl border border-border bg-background p-3 text-sm">
            <p>Turn paused. Continue from the saved context, or add instructions below.</p>
            {state.recovery.reason && <p className="mt-1 text-xs text-muted-foreground">{state.recovery.reason}</p>}
            {pendingAgentMessages > 0 && (
                <p className="mt-1 text-xs text-muted-foreground">
                    {pendingAgentMessages} agent {pendingAgentMessages === 1 ? "message" : "messages"} pending
                </p>
            )}
            {state.error && <p role="alert" className="mt-1 text-xs text-destructive">{state.error}</p>}
            <div className="mt-2 flex gap-2">
                <button type="button" disabled={!connected || state.pending} onClick={() => void state.resolve("continue").catch(() => {})}
                    className="rounded-md bg-primary px-3 py-1 text-primary-foreground disabled:opacity-50">Continue</button>
                <button type="button" disabled={!connected || state.pending} onClick={() => void state.resolve("discard").catch(() => {})}
                    className="rounded-md border px-3 py-1 disabled:opacity-50">Start new task</button>
            </div>
        </section>
    )
}
