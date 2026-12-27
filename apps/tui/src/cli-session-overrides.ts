import type { NativeAgentConnection } from "./native-agent-connection.js";

/** Attach to the CLI target before starting InteractiveMode. */
export async function openCliSession(
  connection: Pick<NativeAgentConnection, "newSession" | "switchSession">,
  resumeTarget: string | undefined,
): Promise<void> {
  const sessionId = resumeTarget?.trim();
  if (!sessionId) {
    await connection.newSession();
    return;
  }
  // InteractiveMode consumes this same in-flight history in getInitialSnapshot().
  const resumed = await connection.switchSession(sessionId, { historyLoadMode: "paged" });
  if (resumed.cancelled) throw new Error(`Failed to resume session ${sessionId}`);
}

/** Forward the CLI's explicit log level to the stdio server subprocess. */
export function nativeServerArgs(logLevel: string | undefined): string[] {
  const level = logLevel?.trim();
  return level && /^(trace|debug|info|warn|error)$/.test(level)
    ? ["--log-level", level, "server", "--transport", "stdio"]
    : ["server", "--transport", "stdio"];
}
