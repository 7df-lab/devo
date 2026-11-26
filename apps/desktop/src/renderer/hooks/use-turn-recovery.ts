import { useCallback, useEffect, useRef, useState } from "react"
import { getProjectClient } from "../services/connection-manager"

export interface TurnRecoveryInfo {
    turnId: string
    revision: number
    attempt: number
    reason: string
}

type RecoveryParts = Parameters<NonNullable<ReturnType<typeof getProjectClient>>["turnRecovery"]["resume"]>[3]

/** Recovery is server-owned; a historical running label never authorizes replay. */
export function useTurnRecovery(sessionId: string, directory: string, status: string) {
    const [recovery, setRecovery] = useState<TurnRecoveryInfo | null>(null)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const submission = useRef<{ signature: string; key: string } | null>(null)
    const generation = useRef(0)
    const scope = useRef(0)
    const inFlight = useRef(false)
    const client = getProjectClient(directory)
    const refresh = useCallback(async () => {
        if (!client) return
        const request = ++generation.current
        try {
            const result = await client.turnRecovery.read(sessionId) as { recovery: TurnRecoveryInfo | null }
            if (request === generation.current) setRecovery(result.recovery)
        } catch (cause) {
            if (request === generation.current) setError(String(cause))
        }
    }, [client, sessionId])

    useEffect(() => {
        scope.current++
        inFlight.current = false
        setPending(false)
        setRecovery(null)
        setError(null)
        submission.current = null
        void refresh()
        let retry: ReturnType<typeof setTimeout> | undefined
        const update = () => {
            clearTimeout(retry)
            // Turn completion is observed just before the actor merge completes.
            retry = setTimeout(() => { void refresh() }, 250)
        }
        const unsubscribe = client?.turnRecovery.subscribe(update)
        window.addEventListener("focus", update)
        return () => {
            scope.current++
            generation.current++
            clearTimeout(retry)
            unsubscribe?.()
            window.removeEventListener("focus", update)
        }
    }, [client, refresh])

    useEffect(() => { void refresh() }, [status, refresh])

    const resolve = useCallback(async (action: "continue" | "discard", parts?: RecoveryParts) => {
        if (!client || !recovery || inFlight.current) {
            throw new Error("The saved turn is unavailable or already being resolved.")
        }
        const requestScope = scope.current
        inFlight.current = true
        setPending(true)
        setError(null)
        try {
            if (action === "continue") {
                const signature = JSON.stringify([recovery.turnId, recovery.revision, parts])
                if (submission.current?.signature !== signature) {
                    submission.current = { signature, key: crypto.randomUUID() }
                }
                await client.turnRecovery.resume(sessionId, recovery, submission.current.key, parts)
            } else {
                await client.turnRecovery.discard(sessionId, recovery)
            }
            if (requestScope === scope.current) {
                setRecovery(current => current?.turnId === recovery.turnId && current.revision === recovery.revision ? null : current)
                submission.current = null
            }
        } catch (cause) {
            if (requestScope === scope.current) setError(String(cause))
            throw cause
        } finally {
            if (requestScope === scope.current) {
                inFlight.current = false
                setPending(false)
                await refresh()
            }
        }
    }, [client, sessionId, recovery, refresh])

    return { recovery, pending, error, resolve }
}
