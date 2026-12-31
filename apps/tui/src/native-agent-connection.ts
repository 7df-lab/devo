import { readHistoryWindow, transcriptTurnStates } from "./native-history-window.js";
import { applyInterruptedTurnsToAgentMessages } from "./native-to-pi/interrupted-history.js";
import { requireSessionWorkspace, type WorkspaceTrust } from "./workspace-trust.js";
import { textHydrationState } from "./native-to-pi/stream-hydration-state.js";
import {
  completedItemRevisions, notificationItemIdentity, runningAssistantItems, normalizeHistoryItems, hydrateRunningText,
  SubscriptionTextRecovery, type TextRecoverySnapshot,
} from "./native-history-hydration.js";
import { invocableSkills, runSkillsCommand, skillPromptInput, skillSelectorFirst } from "./native-skills.js";
import type { SessionRecoverResult, SkillListResult } from "./generated/protocol/native.js";
import { nativeShellTasks } from "./native-to-pi/shell-activity.js";
/**
 * Native AgentConnection — Devo server transport for InteractiveMode.
 *
 * Emits InteractiveMode-shaped session_event payloads only. Native turn/item vocabulary
 * is projected inside this adapter (see native-to-pi/events.ts).
 */

import { nativeNotificationSessionId } from "./native-notification-session.js";
import { nativeCumulativeUsage, newerCumulativeUsage, unknownCumulativeUsage } from "./native-to-pi/usage.js";
import type { CumulativeUsage } from "../lib/coding-agent/src/core/usage-display.js";
import { ExplicitLoginModels, hasPublishedCodexModels, type ProviderListing } from "./explicit-login-models.js";
import { ModelCatalogRefresh } from "./model-catalog-refresh.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { ProviderLogoutState } from "./provider-logout.js";
import path from "node:path";
import type {
  AgentConnection,
  AgentConnectionEvent,
  AgentConnectionEventListener,
  AgentConnectionBeforeSessionInvalidateListener,
  AgentConnectionExtensionUiResponse,
  AgentConnectionModel,
  AgentConnectionModelCatalog,
  AgentConnectionNewSessionOptions,
  AgentConnectionPromptOptions,
  AgentConnectionQueueState,
  AgentConnectionQueuedMessageMutation,
  AgentConnectionResourceSnapshot,
  AgentConnectionSnapshot,
  AgentConnectionState,
  AgentConnectionSwitchSessionOptions,
  AgentConnectionTurnRecovery,
  AgentConnectionForkOptions,
  AgentConnectionSlashCommand,
  AgentConnectionSessionContext,
  AgentConnectionSessionTreeNode,
  AgentConnectionSavedSessionInfo,
  AgentConnectionSavedSessionScope,
  AgentConnectionSessionListCallbacks,
  AgentConnectionToolDefinition,
  AgentConnectionWebStatus,
  WebSearchChoice,
} from "@earendil-works/pi-coding-agent/agent-connection";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ContextTreeNode } from "../lib/coding-agent/src/core/context-tree.js";
import { parseSlashCommand, PERMISSIONS_COMMAND_ENABLED } from "@earendil-works/pi-coding-agent/slash-commands";
import type { BashResult } from "../lib/coding-agent/src/core/bash-executor.js";
import { measureAsync } from "@earendil-works/pi-coding-agent/timings";
import { StdioJsonRpc, type JsonRpcId } from "./stdio-jsonrpc.js";
import {
  abortUiSessionEvents,
  createStreamState,
  resolvedInteractionFromNotification,
  nativeNotificationToPiEvents,
  nativeMessageItemIds,
  type StreamState,
} from "./native-to-pi/events.js";
import { fileChangeSummariesFromWorkspaceViews } from "./native-to-pi/tools.js";
import { formatNativeToolLabel } from "./native-to-pi/tool-label.js";
import {
  applyFailedTurnsToAgentMessages,
  emptyGoalState,
  modalitiesToInput,
  occupancyToContextUsage,
  nativeItemsToAgentMessages,
} from "./native-to-pi/messages.js";
import { subscribeAgentRoster as subscribeNativeAgentRoster } from "./native-agents-view-bridge.js";
import { resolveDevoHome } from "./host.js";
import { SessionImportFileNotFoundError } from "@earendil-works/pi-coding-agent";
import {
  applyGoalFromWire,
  countMessageStats,
  credentialSetParamsFromAuth,
  hostMessageForkText,
  mapMcpToExtensions,
  mapSkillSourceInfo,
  mapSkillsToResourceSkills,
  newAgentMessageReceipt,
  parseGoalSlash,
  parsePermissionsSlash,
  parseQueueWireEntries,
  parseTracesSlash,
  projectOrderedQueue,
  queueEditableText,
  queueSelectionText,
  queueWireRevision,
  workspacePathsFromChanges,
  type AuthCredentialLike,
  type QueueWireEntry,
} from "./native-connection-ops.js";
import {
  classifyNativeTrafficLine,
  formatTracePreviewRecord,
  type NativeTrafficLog,
} from "./native-traffic-log.js";

export const DEFAULT_NATIVE_API_VERSION = "2026-09-01";

export const STRIP_VENDOR_COMMANDS = new Set([
  "/update",
  "/changelog",
  "/logs",
  "/share",
  "/rlm-max-depth",
  "/fast",
]);

/**
 * Only Devo-specific extras. InteractiveMode builtins (model, effort, compact, new, …)
 * come from InteractiveMode's BUILTIN_SLASH_COMMANDS. Listing them again as
 * source:"prompt" made /skills|/compact look real while falling through to
 * turn/start as plain user text.
 *
 * `/traces` is listed here because the host (see `host.ts`
 * `excludedBuiltinCommands`) takes it away from the vendored upload-oriented handler
 * and serves the local native traffic traces instead. `/update` is excluded so Devo never offers upstream self-update.
 */
const DEVO_SLASH_COMMAND_SPECS: ReadonlyArray<{ name: string; description: string }> = [
  // `/permissions` is an InteractiveMode builtin (see CANONICAL_BUILTIN_SLASH_COMMANDS);
  // listing it here too trips the builtin-conflict warning in autocomplete.
  { name: "/autonomous", description: "Check, resume or pause the current goal (status | on | off)" },
  { name: "/skills", description: "Find and manage skills, including Word, PowerPoint and Excel" },
  { name: "/recover", description: "Recover unfinished work, then run waiting messages. Takes no arguments." },
  { name: "/traces", description: "Show, toggle, or preview native protocol traces" },
];

export const DEVO_SLASH_COMMANDS: AgentConnectionSlashCommand[] = DEVO_SLASH_COMMAND_SPECS.map(
  ({ name, description }) => ({
    name: name.slice(1),
    description,
    source: "extension" as const,
    sourceInfo: {
      path: name,
      source: "devo",
      scope: "user" as const,
      origin: "top-level" as const,
    },
  }),
);

function newIdempotencyKey(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function textInput(message: string) {
  return [{ type: "text", text: message }];
}

/**
 * Map InteractiveMode / pi-ai `ImageContent` (`{ type, data, mimeType }`) onto
 * Native `UserInput::Image` (`{ type, uri, mimeType? }`). Spreading the raw
 * ImageContent leaves `data` instead of `uri`, which fails turn/start decode.
 */
export function nativeImageUserInputs(images: unknown[] | undefined): Array<Record<string, unknown>> {
  if (!images?.length) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const raw of images) {
    if (!raw || typeof raw !== "object") continue;
    const img = raw as Record<string, unknown>;
    if (typeof img.uri === "string" && img.uri.length > 0) {
      out.push({
        type: "image",
        uri: img.uri,
        ...(typeof img.mimeType === "string" ? { mimeType: img.mimeType } : {}),
        ...(img.detail != null ? { detail: img.detail } : {}),
      });
      continue;
    }
    if (typeof img.path === "string" && img.path.length > 0) {
      out.push({
        type: "localImage",
        path: img.path,
        ...(img.detail != null ? { detail: img.detail } : {}),
      });
      continue;
    }
    const data = typeof img.data === "string" ? img.data : null;
    if (!data) continue;
    const mimeType =
      typeof img.mimeType === "string" && img.mimeType.length > 0 ? img.mimeType : "image/png";
    out.push({
      type: "image",
      uri: `data:${mimeType};base64,${data}`,
      mimeType,
      ...(img.detail != null ? { detail: img.detail } : {}),
    });
  }
  return out;
}

function promptInput(message: string, images?: unknown[]) {
  return [...skillPromptInput(message), ...nativeImageUserInputs(images)];
}

function emptySessionActions(): AgentConnectionState["sessionActions"] {
  return {
    queuedCount: 0,
    steering: [] as string[],
    followUps: [] as string[],
  };
}

function emptyResourceSnapshot(): AgentConnectionResourceSnapshot {
  return {
    contextFiles: [],
    skills: [],
    prompts: [],
    extensions: [],
    themes: [],
    diagnostics: { skills: [], prompts: [], extensions: [], themes: [] },
  };
}

function emptyContextUsage() {
  return undefined;
}

function isQueueableSessionCommand(message: string): boolean {
  const text = message.trim();
  if (/[\r\n\u2028\u2029]/u.test(text)) return false;
  const name = parseSlashCommand(text)?.name.toLowerCase();
  return name === "compact" || name === "refine";
}

type ConnectOptions = {
  workspaceTrust?: WorkspaceTrust;
  writeLine: (line: string) => void;
  cwd?: string;
  nativeApiVersion?: string;
  /** Optional native traffic trace sink, driven by `/traces` and DEVO_PROTOCOL_TRACE. */
  trafficLog?: NativeTrafficLog;
};

type SessionCreationResult = { cancelled: boolean; sessionId?: string };

export class NativeAgentConnection implements AgentConnection {
  readonly rpc: StdioJsonRpc;
  readonly serverManagedSettings = true;
  private readonly sessionTreeLabels = new Map<string, Map<string, string | undefined>>();
  private cwd: string;
  private readonly workspaceTrust?: WorkspaceTrust;
  private nativeApiVersion: string;
  private listeners = new Set<AgentConnectionEventListener>();
  private beforeInvalidate = new Set<AgentConnectionBeforeSessionInvalidateListener>();
  private sessionId: string | null = null;
  private pendingSessionCreation?: Promise<SessionCreationResult>;
  private creationTrustGeneration?: number;
  private draftSessionIdempotencyKey = randomUUID();
  private rootSessionId: string | undefined;
  private readonly agentNicknames = new Map<string, string>();
  private sessionTransitionGeneration = 0;
  private activeSessionId: string | undefined;
  private expectedTurnId: string | null = null;
  private activeTurnClock: { id: string; sessionId: string; startedAt: number } | undefined;
  private subscriptionId: string | null = null;
  private subscriptionCursors: Array<{ streamId: string; seq: number }> = [];
  /** >0 while applying subscription/create replay (not live events). */
  private subscriptionReplayDepth = 0;
  private messages: unknown[] = [];
  private historySnapshotItems = new WeakMap<unknown[], unknown[]>();
  private historySnapshotTurns = new WeakMap<unknown[], unknown[]>();
  // A fallback can be rendered now, but the next snapshot should retry it.
  private readonly incompleteHistoryReads = new WeakSet<unknown[]>();
  private sessionHistoryRevision = 0;
  private transcriptNavigationGeneration = 0;
  private pendingInitialMessages?: { sessionId: string; revision: number; mode: "paged" | "deferred"; promise: Promise<never[]> };
  private readonly olderHistory = new WeakMap<unknown[], NonNullable<AgentConnectionSnapshot["loadOlderHistory"]>>();
  private textRecovery?: SubscriptionTextRecovery;
  private recoveredText: Array<Record<string, unknown>> = [];
  private streamState: StreamState = createStreamState();
  private readonly providerLogout = new ProviderLogoutState();
  private selectedModel: AgentConnectionModel | undefined;
  private readonly clearedModelSessions = new Set<string>();
  private modelSelectionGeneration = 0;
  private authStateGeneration = 0;
  private modelCatalogReadSequence = 0;
  private readonly explicitProviderLogins = new Map<string, Promise<void>>();
  private readonly providerLogouts = new Map<string, Promise<void>>();
  private get model(): AgentConnectionModel | undefined {
    return this.selectedModel && !this.clearedModelSessions.has(this.sessionId ?? "") && !this.providerLogout.unavailable(this.selectedModel.provider) ? this.selectedModel : undefined;
  }
  private set model(model: AgentConnectionModel | undefined) { this.selectedModel = model; }
  private thinkingLevel: ThinkingLevel = "medium";
  /** Empty until catalog enrichment; do not invent a full effort ladder. */
  private availableThinkingLevels: ThinkingLevel[] = [];
  private isStreaming = false;
  private isCompacting = false;
  /** Set when a projected compaction_end carries a skip/too-short warning. */
  private lastCompactionSkipMessage: string | null = null;
  private lastCompactionSkipItemId: string | undefined;
  private isBashRunning = false;
  /** Live provider retry attempt from model/queryRetrying (0 when idle). */
  private retryAttempt = 0;
  private turnRecovery?: AgentConnectionTurnRecovery;
  private recoveryRequestKey?: string;
  private recoveryRequestPending = false;
  private sessionName: string | undefined;
  private sessionVersion = 0;
  private goal = emptyGoalState();
  private goalRevision = 0;
  private goalReadSequence = 0;
  private goalAppliedReadSequence = 0;
  private retiredGoalIds = new Set<unknown>();
  private sessionActions = emptySessionActions();
  private queue: AgentConnectionQueueState = { steering: [], followUp: [], ordered: [] };
  /** Both delivery modes share the server-owned admission sequence. */
  private queueEntries: QueueWireEntry[] = [];
  private queueRevision = 0;
  /** Bound to this transport instance; a reconnect creates a fresh connection. */
  private queueWireRevisions = new Map<string, number>();
  private steeringMode: "all" | "one-at-a-time" = "all";
  private followUpMode: "all" | "one-at-a-time" = "all";
  private autoCompactionEnabled = true;
  private contextUsage: ReturnType<typeof occupancyToContextUsage> = emptyContextUsage();
  private cumulativeUsage: CumulativeUsage | undefined;
  private contextUsageRevision = 0;
  private contextUsageReadSequence = 0;
  private contextUsageAppliedReadSequence = 0;
  private contextUsageWindowSource: "bootstrap" | "model-switch" | "server" = "bootstrap";
  private permissionProfile: "default" | "autoReview" | "fullAccess" = "default";
  /** Explicit per-session auto-refine fields from the live session snapshot. */
  private sessionAutoRefine: { enabled?: boolean; turnInterval?: number } = {};
  /** User defaults are held until an explicit action materializes a session. */
  private pendingAutoRefineDefaults: { enabled?: boolean; turnInterval?: number } = {};
  private pendingAutoRefineApply?: Promise<void>;
  private activeBashItemId: string | null = null;
  /** Keep the task handle after bash_end clears the active UI state. */
  private lastStartedBashItemId: string | null = null;
  private watchedSessionSubs = new Map<string, string>();
  private watchedStreamStates = new Map<string, StreamState>();
  private sessionWatchers = new Map<
    string,
    Set<AgentConnectionEventListener>
  >();
  private pendingReverse = new Map<
    string,
    { method: string; params: unknown; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  /**
   * Reverse-RPC emits deferred because they arrived while no listener was
   * attached. The server reissues pending approvals during
   * switchSession→createSubscription at boot, before the interactive mode
   * subscribes; emitting then would lose the request forever (nothing could
   * ever answer it). Flushed when the first listener registers.
   */
  private deferredReverseEmits: Array<() => void> = [];
  private readonly modelCatalogRefresh: ModelCatalogRefresh;
  private readonly explicitLoginModels: ExplicitLoginModels;
  private disposed = false;
  private trafficLog: NativeTrafficLog | undefined;
  private idleWaiters = new Set<() => void>();
  private rosterListeners = new Set<() => void>();
  /** True when this turn emitted a file-mutating tool (edit / FileChange). */
  private turnSawFileMutation = false;

  private constructor(options: ConnectOptions) {
    this.workspaceTrust = options.workspaceTrust;
    this.trafficLog = options.trafficLog;
    this.rpc = new StdioJsonRpc(
      (line) => {
        this.trafficLog?.record(classifyNativeTrafficLine("tui-to-server", line));
        options.writeLine(line);
      },
      (line) => {
        this.trafficLog?.record(classifyNativeTrafficLine("server-to-tui", line));
      },
    );
    this.modelCatalogRefresh = new ModelCatalogRefresh(this.rpc);
    this.explicitLoginModels = new ExplicitLoginModels(this.rpc);
    this.cwd = options.cwd ?? process.cwd();
    this.nativeApiVersion = options.nativeApiVersion ?? DEFAULT_NATIVE_API_VERSION;

    this.rpc.onNotification((method, params) => this.handleNotification(method, params));
    this.rpc.onServerRequest((id, method, params) => {
      void this.handleReverseRpc(id, method, params);
    });
  }

  static create(options: ConnectOptions): NativeAgentConnection {
    return new NativeAgentConnection(options);
  }

  static async connect(options: ConnectOptions & { clientInfo?: { name: string; version: string } }) {
    const conn = new NativeAgentConnection(options);
    await conn.initialize(options.clientInfo ?? { name: "devo-tui", version: "0.1.0" });
    return conn;
  }

  pushChunk(chunk: string): void {
    this.rpc.pushChunk(chunk);
  }

  private emit(event: AgentConnectionEvent): void {
    for (const listener of this.listeners) {
      try {
        const out = listener(event);
        if (out && typeof (out as Promise<void>).then === "function") {
          (out as Promise<void>).catch(() => {});
        }
      } catch {
        // ignore
      }
    }
  }

  private emitSessionEvent(event: Record<string, unknown>, sourceItem?: Extract<AgentConnectionEvent, { type: "session_event" }>["sourceItem"], sourceTurn?: Extract<AgentConnectionEvent, { type: "session_event" }>["sourceTurn"]): void {
    if (event.type === "goal_update") this.goalRevision += 1;
    this.emit({ type: "session_event", event: event as never, ...(sourceItem ? { sourceItem } : {}), ...(sourceTurn ? { sourceTurn } : {}) });
  }

  /** After workspace/changes/updated, re-read summary and feed the workspace-level recap. */
  private async refreshWorkspaceFileChangesRecap(ev: {
    turnId?: unknown;
    scope?: unknown;
  }): Promise<void> {
    if (!this.sessionId) return;
    const turnId = ev.turnId != null ? String(ev.turnId) : undefined;
    const scope = String(ev.scope ?? "turn").toLowerCase();
    // Never silently widen turn-scoped requests to uncommitted — that floods
    // the footer in large dirty checkouts when turnId is missing.
    if (scope !== "uncommitted" && !turnId) {
      this.emitSessionEvent({
        type: "workspace_file_changes",
        changes: [],
        replace: true,
      });
      return;
    }
    const scopes = scope === "uncommitted" ? ["uncommitted"] : ["turn"];
    try {
      const result = await this.rpc.request("workspace/changes/read", {
        sessionId: this.sessionId,
        scopes,
        ...(scopes[0] === "turn" && turnId ? { turnId } : {}),
        diffDetail: "summary",
      });
      const changes = fileChangeSummariesFromWorkspaceViews(result);
      // Guard: a broken turn baseline can look like the entire dirty worktree.
      const FLOOD_GUARD = 80;
      this.emitSessionEvent({
        type: "workspace_file_changes",
        changes: changes.length > FLOOD_GUARD ? [] : changes,
        replace: true,
      });
    } catch {
      // Best-effort: per-tool inline diffs still work without the workspace recap.
    }
  }

  /** Seed workspace-level recap after resume / initial snapshot.
   *
   * Prefer staying quiet on resume: uncommitted scope can be thousands of files
   * in a dirty monorepo and dominates the footer. Turn completions own the recap.
   */
  private async seedWorkspaceFileChangesRecap(): Promise<void> {
    // Clear any stale workspace recap from a previous session rather than
    // re-scanning the whole worktree.
    this.emitSessionEvent({
      type: "workspace_file_changes",
      changes: [],
      replace: true,
    });
  }

  private handleNotification(method: string, params: unknown): void {
    void this.handleNotificationAsync(method, params);
  }

  private async handleNotificationAsync(method: string, params: unknown): Promise<void> {
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
    const notificationSessionId = nativeNotificationSessionId(params);
    const appliesToActiveSession = !notificationSessionId || notificationSessionId === this.sessionId;
    if (method === "queue/updated") {
      const owner = notificationSessionId ?? this.sessionId;
      const revision = queueWireRevision(p.revision);
      if (owner && revision !== undefined) {
        if (revision < (this.queueWireRevisions.get(owner) ?? -1)) return;
        this.queueWireRevisions.set(owner, revision);
      }
    }
    const reportedTotals = method === "turn/usage/updated" ? nativeCumulativeUsage(p.sessionTotals) : undefined;
    const staleUsage = reportedTotals !== undefined &&
      newerCumulativeUsage(this.cumulativeUsage, reportedTotals) === this.cumulativeUsage;
    // A delayed notification must not project an old session into the active UI; explicit watchers still receive it.
    if (notificationSessionId && !appliesToActiveSession) {
      this.fanoutWatchedSession(method, params);
      return;
    }
    const textDelta = method === "item/assistantMessage/delta" || method === "item/reasoning/delta";
    if (textDelta && this.textRecovery?.covers(p)) {
      this.fanoutWatchedSession(method, params);
      return;
    }
    if (method.startsWith("session/goal/")) {
      const wireGoal = p.goal as Record<string, unknown> | undefined;
      const goalId = wireGoal?.id ?? wireGoal?.goalId ?? p.goalId ?? p.goal_id;
      if (method === "session/goal/cleared") {
        if (goalId) this.retiredGoalIds.add(goalId);
        if (this.goal.goalId && goalId !== this.goal.goalId) return;
      } else if (goalId && this.retiredGoalIds.has(goalId)) {
        // A delayed update must not resurrect a cleared/replaced goal.
        return;
      } else if (method === "session/goal/created" && this.goal.goalId && goalId !== this.goal.goalId) {
        this.retiredGoalIds.add(this.goal.goalId);
      }
    }
    if (
      // Text chunks are transient. They update the live accumulator, never the durable page.
      appliesToActiveSession && !textDelta &&
      (method.startsWith("turn/") ||
        method.startsWith("item/") ||
        method.startsWith("message/") ||
        method.startsWith("assistantMessage/") ||
        method.startsWith("tool/") ||
        method.startsWith("agent/") ||
        method.startsWith("session/item") ||
        method.startsWith("session/branch/"))
    ) {
      this.sessionHistoryRevision += 1;
    }

    if (method === "turn/recoveryUpdated") {
      if (this.subscriptionReplayDepth === 0) this.setTurnRecovery(parseTurnRecovery(p.recovery));
      this.fanoutWatchedSession(method, params);
      return;
    }

    if (method === "turn/started" || method === "turn/resumed") {
      // Historical turn/started without a live registry owner must not
      // resurrect Waiting; busy is seeded from the subscription snapshot.
      if (this.subscriptionReplayDepth === 0) {
        const turn = p.turn as { id?: string; startedAt?: string } | undefined;
        // A turn/start response can supply the ID before the corresponding
        // notification. Don't reopen a turn that Esc has already closed.
        if (method === "turn/started" && turn?.id && turn.id === this.streamState.abortedTurnId) {
          this.isStreaming = false;
          this.resolveIdleWaiters();
          this.fanoutWatchedSession(method, params);
          return;
        }
        this.streamState.abortedTurnId = undefined;
        this.setTurnRecovery(undefined);
        this.isStreaming = true;
        this.retryAttempt = 0;
        this.turnSawFileMutation = false;
        if (turn?.id) {
          this.expectedTurnId = String(turn.id);
          const startedAt = typeof turn.startedAt === "string" ? Date.parse(turn.startedAt) : NaN;
          this.activeTurnClock = Number.isFinite(startedAt) && this.sessionId
            ? { id: this.expectedTurnId, sessionId: this.sessionId, startedAt } : undefined;
        }
      }
      if (this.subscriptionReplayDepth === 0) {
        // Drain notifications can race the UI; re-list so Follow-up/Steering banners clear.
        void this.refreshQueueFromServer();
      }
    }
    // A late terminal event, live or replayed, must not close the active
    // successor’s stream or erase its steering target.
    const terminalTurn = (p.turn ?? p) as { id?: string; turnId?: string; status?: string };
    const isTerminalNotification = method === "turn/completed" ||
      (method === "turn/statusChanged" && ["completed", "interrupted", "failed"].includes(String(terminalTurn.status).toLowerCase()));
    const terminalId = terminalTurn.id ?? terminalTurn.turnId;
    if (isTerminalNotification && this.expectedTurnId && terminalId && terminalId !== this.expectedTurnId) return;
    if (method === "turn/completed") {
      this.isStreaming = false;
      this.retryAttempt = 0;
      this.expectedTurnId = null;
      const turn = (p.turn ?? p) as { kind?: string; status?: string; id?: string };
      if (String(turn.kind ?? "").toLowerCase() === "compaction") {
        this.isCompacting = false;
      }
      this.resolveIdleWaiters();
      if (this.subscriptionReplayDepth === 0) {
        // Server settles goal usage before publishing turn/completed.
        if (this.sessionId) void this.refreshGoal(this.sessionId, this.sessionTransitionGeneration);
        void this.refreshQueueFromServer();
        const status = String(turn.status ?? "").toLowerCase();
        // Interrupted / no file mutations: clear footer. Never re-scan a dirty
        // monorepo worktree into the recap (D03).
        if (status === "interrupted" || !this.turnSawFileMutation) {
          void this.seedWorkspaceFileChangesRecap();
        } else {
          const completedTurnId = turn.id != null ? String(turn.id) : undefined;
          if (completedTurnId) {
            void this.refreshWorkspaceFileChangesRecap({
              turnId: completedTurnId,
              scope: "turn",
            });
          } else {
            void this.seedWorkspaceFileChangesRecap();
          }
        }
      }
      this.turnSawFileMutation = false;
    }

    if (method === "session/statusChanged") {
      const flags = Array.isArray(p.flags) ? p.flags.map(String) : [];
      this.isCompacting = flags.includes("compacting");
      // Rising edge only — turn/completed (and abort()) own the falling edge.
      // Clearing here desyncs InteractiveMode (agent_start) from Native isStreaming
      // and makes Enter call turn/start while the server turn is still live.
      // Skip Active promotion during subscription replay (abandoned InProgress).
      if (
        this.subscriptionReplayDepth === 0 &&
        (!p.activeTurnId || p.activeTurnId !== this.streamState.abortedTurnId) &&
        (String(p.status ?? "").toLowerCase() === "active" || Boolean(p.activeTurnId))
      ) {
        this.isStreaming = true;
        if (p.activeTurnId) this.expectedTurnId = String(p.activeTurnId);
      }
      this.notifyRoster();
    }

    if (method === "queue/updated" && this.subscriptionReplayDepth === 0 && !Array.isArray(p.queue)) {
      void this.refreshQueueFromServer();
    }

    if (method === "session/metadataUpdated") {
      const session = (p.session ?? p) as Record<string, unknown>;
      this.applySessionSnapshot(session);
      this.notifyRoster();
    }

    if (
      method === "session/created" ||
      method === "session/deleted" ||
      method === "session/archived" ||
      method === "session/closed" ||
      method === "agent/started" ||
      method === "agent/progress" ||
      method === "agent/completed" ||
      method === "credential/changed" ||
      method === "session/schedule/changed"
    ) {
      this.notifyRoster();
    }

    // Esc, statusChanged and completed can all report the same interruption.
    // Match the turn so a later server-only cancellation remains visible.
    const interrupted = isTerminalNotification && String(terminalTurn.status).toLowerCase() === "interrupted";
    const skipDuplicateAbortChrome = interrupted && terminalId != null && this.streamState.abortedTurnId === terminalId;
    if (interrupted && terminalId) this.streamState.abortedTurnId = terminalId;
    else if (method === "turn/completed") this.streamState.abortedTurnId = undefined;

    const resolved = resolvedInteractionFromNotification(method, params);
    if (resolved) {
      let approval = resolved.type === "approval_resolved";
      // A late dialog response must not outlive the original continuation.
      for (const [id, request] of this.pendingReverse) {
        const control = request.params as { approvalId?: string; requestId?: string } | undefined;
        const isQuestion = request.method === "userInput/request";
        const requestId = isQuestion ? control?.requestId : control?.approvalId ?? control?.requestId;
        if (requestId === resolved.id && (method === "serverRequest/resolved" || isQuestion === !approval)) {
          approval = !isQuestion;
          this.pendingReverse.delete(id);
        }
      }
      if (approval) this.emit({ type: "approval_resolved", approvalId: resolved.id });
      else this.emit({ type: "server_request_resolved", requestId: resolved.id });
    }

    // Native status notifications carry only identity and status. Preserve the
    // matching goal's objective and usage, but never inherit a replaced goal.
    if (method === "session/goal/statusChanged" && !p.goal) {
      const goalId = p.goalId ?? p.goal_id;
      if (goalId && goalId === this.goal.goalId) {
        params = { ...p, goal: { ...this.goal, status: p.status } };
      }
    }
    // Skipped manual compaction ends with a failed item followed by a
    // success-shaped protocol acknowledgement for that same item. The item
    // already owns the warning; rebuilding on the acknowledgement erases it.
    if (method === "context/compactionCompleted" && this.lastCompactionSkipItemId &&
        (p.itemId ?? p.item_id) === this.lastCompactionSkipItemId) return;
    const sourceItem = notificationItemIdentity(method, params);
    for (const ev of nativeNotificationToPiEvents(method, params, this.streamState)) {
      if (ev.type === "compaction_start") {
        this.isCompacting = true;
        this.lastCompactionSkipMessage = null;
        this.lastCompactionSkipItemId = undefined;
      }
      if (ev.type === "compaction_end") {
        // Clear before emit so waitForCompactionIdle unblocks; InteractiveMode
        // rebuildChatFromMessages calls getMessages() itself.
        this.isCompacting = false;
        const end = ev as {
          errorMessage?: string;
          errorSeverity?: string;
          result?: unknown;
        };
        if (
          !end.result &&
          end.errorSeverity === "warning" &&
          typeof end.errorMessage === "string" &&
          end.errorMessage.length > 0
        ) {
          this.lastCompactionSkipMessage = end.errorMessage;
          this.lastCompactionSkipItemId = sourceItem?.id;
        }
        this.resolveIdleWaiters();
      }
      if (ev.type === "workspace_changes_updated") {
        // Ignore workspace wake-ups during local abort, or when this turn has
        // not mutated files (ghost-baseline noise floods dirty checkouts).
        if (!this.streamState.abortedTurnId && this.turnSawFileMutation) {
          void this.refreshWorkspaceFileChangesRecap(ev as {
            turnId?: unknown;
            scope?: unknown;
          });
        }
        continue;
      }
      if (
        skipDuplicateAbortChrome &&
        (ev.type === "message_end" || ev.type === "agent_end" || ev.type === "tool_execution_end")
      ) {
        continue;
      }
      if (ev.type === "tool_execution_end") {
        const toolName = String(ev.toolName ?? "").toLowerCase();
        if (toolName === "edit" || toolName === "apply_patch" || toolName === "write") {
          this.turnSawFileMutation = true;
        }
        const details = (ev.result as { details?: { diffs?: unknown[] } } | undefined)?.details;
        if (Array.isArray(details?.diffs) && details.diffs.length > 0) {
          this.turnSawFileMutation = true;
        }
      }
      if (ev.type === "tool_pending" || ev.type === "tool_execution_start") {
        const toolName = String(ev.toolName ?? "").toLowerCase();
        if (toolName === "edit" || toolName === "apply_patch" || toolName === "write") {
          this.turnSawFileMutation = true;
        }
      }
      if (this.subscriptionReplayDepth > 0 && ev.type === "agent_start") {
        continue;
      }
      if (ev.type === "session_usage_update") {
        this.cumulativeUsage = newerCumulativeUsage(this.cumulativeUsage, ev.cumulativeUsage as CumulativeUsage);
        ev.cumulativeUsage = this.cumulativeUsage;
      }
      if (ev.type === "context_usage_update") {
        if (staleUsage) continue;
        this.contextUsageRevision += 1;
        this.applyNativeContextUsage(
          ev.contextUsage as NonNullable<ReturnType<typeof occupancyToContextUsage>>,
          "notification",
        );
        ev.contextUsage = this.contextUsage;
      }
      const projectedIds = nativeMessageItemIds(ev.message);
      const projectedSource = projectedIds[0] && projectedIds[0] !== sourceItem?.id ? { id: projectedIds[0] } : sourceItem;
      const eventSource = projectedSource ? {
        ...projectedSource,
        ...(projectedIds.length ? { missingTextBaseIds: projectedIds.filter(id => !textHydrationState(this.streamState).baseKnown.has(id)) } : {}),
      } : undefined;
      if (ev.type === "goal_update") {
        this.goal = (ev.goal ?? emptyGoalState()) as never;
      }
      const turnId = terminalTurn.id ?? terminalTurn.turnId;
      const sourceTurn = method.startsWith("turn/") && turnId && (ev.type === "agent_start" || ev.type === "agent_end")
        ? {
          id: turnId,
          phase: ev.type === "agent_start" ? "started" as const : "terminal" as const,
          ...(method === "turn/completed" && this.subscriptionReplayDepth === 0 ? { finalStatus: terminalTurn.status } : {}),
        }
        : undefined;
      if (ev.type === "session_action_update") {
        this.queueRevision += 1;
        const wire = params as { queue?: unknown };
        if (Array.isArray(wire?.queue)) this.queueEntries = parseQueueWireEntries(wire.queue);
        const actions = (ev.actions ?? {}) as {
          steering?: string[];
          followUps?: string[];
          queuedCount?: number;
          ordered?: AgentConnectionQueueState["ordered"];
        };
        this.queue = {
          steering: [...(actions.steering ?? [])],
          followUp: [...(actions.followUps ?? [])],
          ordered: actions.ordered,
        };
        this.syncActionsFromQueue();
        ev.actions = this.sessionActions;
      }
      this.emitSessionEvent(ev, eventSource, sourceTurn);
      if (ev.type === "auto_retry_start") {
        this.retryAttempt = Number((ev as { attempt?: unknown }).attempt ?? 0);
      }
      if (ev.type === "auto_retry_end") {
        this.retryAttempt = 0;
      }
      if (ev.type === "bash_start") this.isBashRunning = true;
      if (ev.type === "bash_end") {
        this.isBashRunning = false;
        this.activeBashItemId = null;
        this.streamState.userBashUiMounted = false;
      }
      if (ev.type === "session_info_changed" && ev.name != null) {
        this.sessionName = String(ev.name);
      }
    }

    this.fanoutWatchedSession(method, params);
  }

  private fanoutWatchedSession(method: string, params: unknown): void {
    if (this.sessionWatchers.size === 0) return;
    const sid = nativeNotificationSessionId(params);
    for (const [watchedId, listeners] of this.sessionWatchers) {
      if (sid && sid !== watchedId) continue;
      if (!sid && watchedId !== this.sessionId) continue;
      let state = this.watchedStreamStates.get(watchedId);
      if (!state) {
        state = createStreamState();
        this.watchedStreamStates.set(watchedId, state);
      }
      for (const ev of nativeNotificationToPiEvents(method, params, state)) {
        for (const listener of listeners) {
          try {
            void listener({ type: "session_event", event: ev as never });
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private applySessionSnapshot(session: Record<string, unknown>): void {
    const usage = session.usage as { total?: unknown; legacy?: unknown } | undefined;
    this.cumulativeUsage = newerCumulativeUsage(this.cumulativeUsage, nativeCumulativeUsage(usage?.total, usage?.legacy));
    if (session.id) {
      if (this.sessionId !== String(session.id)) this.turnRecovery = undefined;
      this.sessionId = String(session.id);
      this.activeSessionId = this.sessionId;
    }
    if (typeof session.version === "number") this.sessionVersion = session.version;
    if (session.title || session.name) this.sessionName = String(session.title ?? session.name);
    if (session.cwd || session.directory) this.cwd = String(session.cwd ?? session.directory);
    if (session.model) {
      this.model = normalizeAgentModel(session.model as Record<string, unknown>) ?? this.model;
      this.applyAvailableThinkingLevelsFromModel(this.model);
    }
    const settings = session.settings as Record<string, unknown> | undefined;
    if (settings?.reasoningEffort || settings?.reasoning_effort) {
      const raw = String(settings.reasoningEffort ?? settings.reasoning_effort);
      this.thinkingLevel = normalizeThinkingSelection(
        raw,
        this.availableThinkingLevels,
        thinkingLevelMapFromModel(this.model),
      );
    }
    if (settings?.permissionProfile || settings?.permission_profile) {
      const profile = String(settings.permissionProfile ?? settings.permission_profile);
      if (profile === "autoReview" || profile === "fullAccess" || profile === "default") {
        this.permissionProfile = profile;
      }
    }
    const autoRefineEnabled = settings?.autoRefineEnabled ?? settings?.auto_refine_enabled;
    if (typeof autoRefineEnabled === "boolean") {
      this.sessionAutoRefine.enabled = autoRefineEnabled;
    }
    const autoRefineInterval = settings?.autoRefineTurnInterval ?? settings?.auto_refine_turn_interval;
    if (typeof autoRefineInterval === "number" && Number.isFinite(autoRefineInterval)) {
      this.sessionAutoRefine.turnInterval = autoRefineInterval;
    }
  }

  /**
   * Fill unset per-session auto-refine fields from the user's settings.json
   * preference. Without this the user-level `autoRefine` block was dead
   * config: the server only honors the per-session fields and runs its own
   * defaults (enabled, every 25 turns). Only fills holes — an explicit
   * session-level value always wins over the user default.
   */
  async applyAutoRefineDefaults(override: { enabled?: boolean; turnInterval?: number }): Promise<void> {
    this.pendingAutoRefineDefaults = { ...override };
    const pending = this.pendingSessionCreation;
    if (pending) await pending;
    if (!this.sessionId) return;
    await this.persistPendingAutoRefineDefaults(this.sessionId);
  }

  private async persistPendingAutoRefineDefaults(sessionId: string): Promise<void> {
    while (this.pendingAutoRefineApply) await this.pendingAutoRefineApply;
    if (this.sessionId !== sessionId) return;
    const defaults = this.pendingAutoRefineDefaults;
    const applying = (async () => {
      await this.refreshSessionSnapshot();
      if (this.sessionId !== sessionId) return;
      const patch: Record<string, unknown> = {};
      if (defaults.enabled !== undefined && this.sessionAutoRefine.enabled === undefined) {
        patch.autoRefineEnabled = defaults.enabled;
      }
      if (defaults.turnInterval !== undefined && this.sessionAutoRefine.turnInterval === undefined) {
        patch.autoRefineTurnInterval = defaults.turnInterval;
      }
      if (Object.keys(patch).length > 0) {
        await this.updateBoundSessionMetadata(sessionId, { settings: patch });
      }
    })();
    this.pendingAutoRefineApply = applying;
    try {
      await applying;
    } finally {
      if (this.pendingAutoRefineApply === applying) this.pendingAutoRefineApply = undefined;
    }
    if (this.sessionId === sessionId && this.pendingAutoRefineDefaults !== defaults) {
      await this.persistPendingAutoRefineDefaults(sessionId);
    }
  }

  /** Merge catalog ModelInfo (reasoning, levels, window) into the live session model. */
  private async enrichModelFromCatalog(sessionId: string | null = this.sessionId): Promise<void> {
    const model = this.model;
    if (!sessionId || !model) return;
    try {
      const catalog = await this.getAvailableModels();
      if (this.sessionId !== sessionId || this.model !== model) return;
      const match = findCatalogModel(catalog, model);
      if (!match) {
        this.ensureDefaultContextUsage();
        return;
      }
      this.model = {
        ...match,
        id: model.id || match.id,
        provider: preferVendorProvider(model.provider, match.provider),
      };
      this.applyAvailableThinkingLevelsFromModel(match);
      this.ensureDefaultContextUsage();
    } catch {
      if (this.sessionId === sessionId) this.ensureDefaultContextUsage();
    }
  }

  private applyAvailableThinkingLevelsFromModel(model: AgentConnectionModel | null | undefined): void {
    const levels = thinkingLevelsFromModel(model);
    if (levels.length === 0) return;
    this.availableThinkingLevels = levels;
    if (!levels.includes(this.thinkingLevel)) {
      this.thinkingLevel = pickDefaultThinkingLevel(levels);
    }
  }

  /** Native effective windows outrank catalog defaults outside a model switch. */
  private applyNativeContextUsage(
    next: NonNullable<ReturnType<typeof occupancyToContextUsage>>,
    source: "snapshot" | "notification",
  ): void {
    if (next.contextWindow > 1) {
      this.contextUsage = next as never;
      if (source === "notification" || this.contextUsageWindowSource !== "model-switch") {
        this.contextUsageWindowSource = "server";
      }
    } else {
      // Token-only updates must not discard an already known effective window.
      this.contextUsage = occupancyToContextUsage({
        tokens: next.tokens,
        contextWindow: this.contextUsage?.contextWindow ?? this.model?.contextWindow,
      }) as never;
    }
    if (this.contextUsageWindowSource !== "server") this.syncContextUsageWindowFromModel();
  }

  /** Keep footer % window aligned with the active model (switch must update). */
  private syncContextUsageWindowFromModel(): void {
    const window = Number(this.model?.contextWindow ?? 0);
    if (window <= 0) return;
    const prev = this.contextUsage;
    const tokens = Number(prev?.tokens ?? 0);
    if (prev && Number(prev.contextWindow ?? 0) === window) return;
    const percent =
      window > 0 ? Math.min(100, Math.round((tokens / window) * 1000) / 10) : 0;
    this.contextUsage = { tokens, contextWindow: window, percent } as never;
  }

  /** Footer shows `0 (0%)` once a model window is known. */
  private ensureDefaultContextUsage(): void {
    if (this.contextUsage) {
      if (this.contextUsageWindowSource !== "server") this.syncContextUsageWindowFromModel();
      return;
    }
    const window = Number(this.model?.contextWindow ?? 0);
    if (window <= 0) return;
    this.contextUsage = { tokens: 0, contextWindow: window, percent: 0 } as never;
  }

  private notifyRoster(): void {
    for (const listener of this.rosterListeners) {
      try {
        listener();
      } catch {
        // ignore
      }
    }
  }

  private async handleReverseRpc(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    const requestId = String(id);
    this.pendingReverse.set(requestId, {
      method,
      params,
      resolve: () => {},
      reject: () => {},
    });
    const emitRequest = () => {
      if (!this.pendingReverse.has(requestId)) return;
      const ui = reverseRpcToExtensionUiRequest(requestId, method, params);
      this.emit({ type: "extension_ui_request", request: ui as never });
    };
    if (this.listeners.size === 0) {
      this.deferredReverseEmits.push(emitRequest);
      return;
    }
    emitRequest();
  }

  private resolveIdleWaiters(): void {
    for (const w of this.idleWaiters) w();
    this.idleWaiters.clear();
  }

  private requireSessionId(): string {
    if (!this.sessionId) throw new Error("NativeAgentConnection: no session bound");
    return this.sessionId;
  }

  private async ensureSessionId(): Promise<string> {
    while (this.pendingSessionCreation) {
      const pending = this.pendingSessionCreation;
      const result = await pending;
      if (this.pendingSessionCreation && this.pendingSessionCreation !== pending) continue;
      if (result.cancelled || !result.sessionId || this.sessionId !== result.sessionId) {
        throw new Error("Session creation was cancelled");
      }
      return result.sessionId;
    }
    if (this.sessionId) return this.sessionId;
    const idempotencyKey = this.draftSessionIdempotencyKey;
    const creation = this.createSessionAndApplyPendingDefaults(undefined, idempotencyKey);
    this.pendingSessionCreation = creation;
    try {
      const result = await creation;
      if (result.cancelled || !result.sessionId || this.sessionId !== result.sessionId) {
        throw new Error("Session creation was cancelled");
      }
      if (this.draftSessionIdempotencyKey === idempotencyKey) this.draftSessionIdempotencyKey = randomUUID();
      return result.sessionId;
    } finally {
      if (this.pendingSessionCreation === creation) this.pendingSessionCreation = undefined;
    }
  }

  private async createSessionAndApplyPendingDefaults(
    options: AgentConnectionNewSessionOptions | undefined,
    idempotencyKey: string,
  ): Promise<SessionCreationResult> {
    const result = await this.createSessionNow(options, idempotencyKey);
    if (!result.cancelled && result.sessionId) {
      await this.persistPendingAutoRefineDefaults(result.sessionId).catch(() => undefined);
    }
    return result;
  }

  private buildState(): AgentConnectionState {
    return {
      activeSessionId: this.activeSessionId ?? this.sessionId ?? undefined,
      cwd: this.cwd,
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      serviceTier: "default",
      availableThinkingLevels: this.availableThinkingLevels,
      isStreaming: this.isStreaming,
      activeTurnStartedAt: this.isStreaming && this.activeTurnClock?.id === this.expectedTurnId &&
        this.activeTurnClock?.sessionId === this.sessionId ? this.activeTurnClock.startedAt : undefined,
      isCompacting: this.isCompacting,
      isBashRunning: this.isBashRunning,
      retryAttempt: this.retryAttempt,
      turnRecovery: this.turnRecovery,
      steeringMode: this.steeringMode,
      followUpMode: this.followUpMode,
      sessionId: this.sessionId ?? "",
      sessionName: this.sessionName,
      agentLabel: this.sessionId === this.rootSessionId
        ? "main"
        : this.agentNicknames.get(this.sessionId ?? ""),
      sessionFile: this.sessionRolloutPath(),
      leafId: null,
      autoCompactionEnabled: this.autoCompactionEnabled,
      messageCount: this.messages.length,
      sessionActions: {
        ...this.sessionActions,
        queuedCount: this.queue.steering.length + this.queue.followUp.length,
        steering: [...this.queue.steering],
        followUps: [...this.queue.followUp],
      },
      compactionCount: 0,
      goal: this.goal as never,
      activeToolNames: ["ipython"],
      contextUsage: this.contextUsage as never,
      cumulativeUsage: this.cumulativeUsage,
    };
  }

  /** Durable session rollout JSONL path (`~/.devo/sessions/<id>.jsonl`). */
  private sessionRolloutPath(): string | undefined {
    if (!this.sessionId) return undefined;
    return path.join(resolveDevoHome(), "sessions", `${this.sessionId}.jsonl`);
  }

  async initialize(clientInfo: { name: string; version: string }): Promise<unknown> {
    return this.rpc.request("initialize", {
      protocolVersion: 1,
      _meta: {
        devo: {
          protocol: "native",
          typedItems: true,
          apiVersion: this.nativeApiVersion,
        },
      },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: clientInfo.name,
        title: "Devo",
        version: clientInfo.version,
      },
    });
  }

  private async createSubscription(
    options: {
      supplementalRefreshMode?: "blocking" | "deferred";
      replay?: "snapshotOnly";
      transitionGeneration?: number;
    } = {},
  ): Promise<void> {
    const sessionId = this.requireSessionId();
    const transitionGeneration = options.transitionGeneration ?? this.sessionTransitionGeneration;
    this.textRecovery = options.replay === "snapshotOnly" ? new SubscriptionTextRecovery() : undefined;
    const previousSubscriptionId = this.subscriptionId;
    if (previousSubscriptionId) {
      try {
        await this.rpc.request("subscription/unsubscribe", {
          subscriptionId: previousSubscriptionId,
        });
      } catch {
        // ignore
      }
      if (this.subscriptionId === previousSubscriptionId) this.subscriptionId = null;
      if (transitionGeneration !== this.sessionTransitionGeneration) return;
    }
    const after = options.replay === "snapshotOnly" ? [] : this.subscriptionCursors.map((c) => ({
      streamId: c.streamId,
      seq: c.seq,
    }));
    const queueRevision = this.queueRevision;
    const result = (await this.rpc.request("subscription/create", {
      selectors: [{ kind: "session", sessionId }],
      includeSnapshot: true,
      ...(options.replay ? { replay: options.replay } : {}),
      after,
    }).catch(error => {
      if (transitionGeneration === this.sessionTransitionGeneration) this.textRecovery = undefined;
      throw error;
    })) as {
      subscriptionId?: string;
      recoverySnapshots?: TextRecoverySnapshot[];
      snapshots?: Array<Record<string, unknown>>;
      replay?: Array<Record<string, unknown>>;
      cursors?: Array<{ streamId: string; seq: number }>;
      pendingControlRequests?: Array<Record<string, unknown>>;
    };
    if (transitionGeneration !== this.sessionTransitionGeneration) {
      const staleSubscriptionId = result?.subscriptionId;
      if (staleSubscriptionId) {
        void this.rpc
          .request("subscription/unsubscribe", { subscriptionId: staleSubscriptionId })
          .catch(() => {});
      }
      return;
    }
    this.subscriptionId = result?.subscriptionId ?? null;
    this.subscriptionCursors = result?.cursors ?? [];

    let snapshotHasActiveTurn = false;
    for (const snapshot of result?.snapshots ?? []) {
      const data = (snapshot.data ?? snapshot) as Record<string, unknown>;
      const session = (data.session ?? data) as Record<string, unknown>;
      if (session && typeof session === "object") this.applySessionSnapshot(session);
      // Restore the target's current state before replay; a fresh attachment
      // may never receive the statusChanged event that started compaction.
      if (Array.isArray(session.flags)) this.isCompacting = session.flags.includes("compacting");
      if (options.replay === "snapshotOnly" && this.queueRevision === queueRevision && Array.isArray(data.queue)) {
        this.applyQueueEntries(data.queue);
      }
      const activeTurn = (data.activeTurn ?? data.active_turn) as
        | { id?: string; startedAt?: string }
        | null
        | undefined;
      if (activeTurn && typeof activeTurn === "object" && activeTurn.id) {
        snapshotHasActiveTurn = true;
        this.setTurnRecovery(undefined);
        this.isStreaming = true;
        this.expectedTurnId = String(activeTurn.id);
        const startedAt = typeof activeTurn.startedAt === "string" ? Date.parse(activeTurn.startedAt) : NaN;
        this.activeTurnClock = Number.isFinite(startedAt)
          ? { id: this.expectedTurnId, sessionId, startedAt } : undefined;
      }
      const items = (data.items ?? data.recentItems) as unknown[] | undefined;
      if (Array.isArray(items)) {
        this.messages = nativeItemsToAgentMessages(items);
      }
    }

    this.subscriptionReplayDepth += 1;
    try {
      for (const envelope of result?.replay ?? []) {
        const notification = (envelope.notification ?? envelope) as Record<string, unknown>;
        const method = String(notification.method ?? envelope.method ?? "");
        const params = notification.params ?? envelope.params;
        if (method) this.handleNotification(method, params);
      }
    } finally {
      this.subscriptionReplayDepth -= 1;
    }

    // Snapshot-only subscriptions carry transient text separately from durable
    // history. Keep it as the birth prefix for live deltas arriving during paging.
    this.recoveredText = snapshotHasActiveTurn
      ? runningAssistantItems((result.recoverySnapshots ?? []).map(snapshot => snapshot.item))
        .filter(item => item.sessionId === sessionId && item.turnId === this.expectedTurnId)
      : [];
    this.textRecovery?.reconcile(this.streamState, result.recoverySnapshots ?? [], this.recoveredText);
    if (!snapshotHasActiveTurn) {
      this.isStreaming = false;
      this.expectedTurnId = null;
    }

    for (const pending of result?.pendingControlRequests ?? []) {
      const id = (pending.id ?? pending.requestId) as JsonRpcId;
      const method = String(pending.method ?? "");
      if (id != null && method) {
        void this.handleReverseRpc(id, method, pending.params);
      }
    }

    if (this.subscriptionId && this.subscriptionCursors.length > 0) {
      // The snapshot barrier is already registered. Its best-effort ack
      // can travel alongside the initial page reads.
      const ack = this.rpc.request("subscription/ack", {
        subscriptionId: this.subscriptionId,
        cursors: this.subscriptionCursors,
      }).catch(() => {});
      if (options.replay !== "snapshotOnly") await ack;
    }

    if (transitionGeneration !== this.sessionTransitionGeneration) return;
    if (options.supplementalRefreshMode === "deferred") {
      void this.refreshGoal(sessionId, transitionGeneration);
      return;
    }
    await this.refreshGoal(sessionId, transitionGeneration);
    await this.refreshContextUsage(sessionId);
    await this.enrichModelFromCatalog(sessionId);
    await this.refreshQueueFromServer(sessionId).catch(() => {});
  }

  private async refreshGoal(sessionId: string, generation: number): Promise<void> {
    const revision = this.goalRevision;
    const sequence = ++this.goalReadSequence;
    try {
      const result = await this.rpc.request("session/goal/read", { sessionId }) as { goal?: unknown };
      if (this.disposed || !Object.hasOwn(result, "goal") || this.sessionId !== sessionId || generation !== this.sessionTransitionGeneration || revision !== this.goalRevision || sequence < this.goalAppliedReadSequence) return;
      this.goalAppliedReadSequence = sequence;
      this.goal = applyGoalFromWire(result.goal) as never;
      // Read results do not invalidate newer reads; live goal mutations do.
      this.emit({ type: "session_event", event: { type: "goal_update", goal: this.goal } });
    } catch {
      // A goal read is supplemental; an unavailable read must not undo live state.
    }
  }

  private async refreshContextUsage(sessionId: string | null = this.sessionId): Promise<void> {
    if (!sessionId || this.disposed) return;
    try {
      const revision = this.contextUsageRevision;
      const readSequence = ++this.contextUsageReadSequence;
      const result = (await this.rpc.request("context/usage/read", { sessionId })) as { occupancy?: unknown };
      // Notifications and session transitions invalidate reads; newer successful
      // reads also supersede older responses, which may still contain zero.
      if (this.disposed || this.sessionId !== sessionId || revision !== this.contextUsageRevision
        || readSequence < this.contextUsageAppliedReadSequence) return;
      const next = occupancyToContextUsage(result?.occupancy);
      if (next) {
        this.contextUsageAppliedReadSequence = readSequence;
        this.applyNativeContextUsage(next, "snapshot");
        this.emitSessionEvent({ type: "context_usage_update", contextUsage: this.contextUsage });
      } else {
        this.ensureDefaultContextUsage();
      }
    } catch {
      if (!this.disposed && this.sessionId === sessionId) this.ensureDefaultContextUsage();
    }
  }


  private async refreshSessionSnapshot(): Promise<void> {
    const sessionId = this.sessionId;
    const transition = this.sessionTransitionGeneration;
    if (!sessionId) return;
    try {
      const result = (await this.rpc.request("session/read", { sessionId })) as { session?: Record<string, unknown> };
      if (this.sessionId === sessionId && transition === this.sessionTransitionGeneration && result?.session) this.applySessionSnapshot(result.session);
    } catch {
      // best-effort
    }
  }

  private async refreshPermissionProfile(): Promise<void> {
    await this.refreshSessionSnapshot();
  }

  private async updateSessionMetadata(patch: Record<string, unknown>, assertCurrent?: () => void): Promise<Record<string, unknown> | undefined> {
    const sessionId = await this.ensureSessionId();
    return this.updateBoundSessionMetadata(sessionId, patch, assertCurrent);
  }

  private async updateBoundSessionMetadata(
    sessionId: string,
    patch: Record<string, unknown>,
    assertCurrent?: () => void,
  ): Promise<Record<string, unknown> | undefined> {
    const transition = this.sessionTransitionGeneration;
    const assertSession = () => {
      if (this.disposed || this.sessionId !== sessionId || this.sessionTransitionGeneration !== transition) throw new Error("Session changed during metadata update");
      assertCurrent?.();
    };
    await this.refreshSessionSnapshot();
    assertSession();
    const result = (await this.rpc.request("session/metadata/update", {
      sessionId,
      expectedVersion: this.sessionVersion || 0,
      ...patch,
    })) as { session?: Record<string, unknown> };
    assertSession();
    if (result?.session) this.applySessionSnapshot(result.session);
    return result?.session;
  }

  subscribe(listener: AgentConnectionEventListener): () => void {
    this.listeners.add(listener);
    this.flushDeferredReverseEmits();
    return () => this.listeners.delete(listener);
  }

  private flushDeferredReverseEmits(): void {
    if (this.deferredReverseEmits.length === 0) return;
    const deferred = this.deferredReverseEmits;
    this.deferredReverseEmits = [];
    for (const emit of deferred) emit();
  }

  onBeforeSessionInvalidate(listener: AgentConnectionBeforeSessionInvalidateListener): () => void {
    this.beforeInvalidate.add(listener);
    return () => this.beforeInvalidate.delete(listener);
  }

  private fireBeforeInvalidate(): void {
    // Closing a local dialog during navigation is not a cancellation decision.
    // A live turn supplies fresh RPC channels when we subscribe again.
    this.pendingReverse.clear();
    this.deferredReverseEmits = [];
    for (const l of this.beforeInvalidate) {
      try {
        l();
      } catch {
        // ignore
      }
    }
  }

  async getState(): Promise<AgentConnectionState> {
    return this.buildState();
  }

  async getInitialSnapshot(): Promise<AgentConnectionSnapshot> {
    const sessionId = this.sessionId;
    const navigationGeneration = this.transcriptNavigationGeneration;
    const transitionGeneration = this.sessionTransitionGeneration;
    const pending = this.pendingInitialMessages;
    let messagesPromise: Promise<never[]>;
    if (sessionId && pending?.sessionId === sessionId) {
      messagesPromise = pending.promise.then((messages) => {
        if (pending.revision === this.sessionHistoryRevision && pending.sessionId === this.sessionId
          && !this.incompleteHistoryReads.has(messages)) {
          return messages;
        }
        const currentPending = this.pendingInitialMessages;
        if (currentPending && currentPending !== pending && currentPending.sessionId === this.sessionId) {
          return currentPending.promise;
        }
        const currentSessionId = this.sessionId;
        if (!currentSessionId) return [];
        return this.startInitialHistory(currentSessionId, pending.mode);
      });
    } else {
      messagesPromise = this.getMessages();
    }
    const [messages, children] = await Promise.all([
      measureAsync("snapshot.history", () => messagesPromise),
      measureAsync("snapshot.rlm_child_snapshots", () => this.getRlmChildSnapshots()),
    ]);
    // An A → B → A switch keeps the same ID but invalidates both history and
    // roster reads from the previous attachment. Never hydrate its stream state.
    if (this.sessionId !== sessionId || this.sessionTransitionGeneration !== transitionGeneration || this.transcriptNavigationGeneration !== navigationGeneration) return this.getInitialSnapshot();
    void this.seedWorkspaceFileChangesRecap();
    const items = this.historySnapshotItems.get(messages) ?? [];
    const turns = this.historySnapshotTurns.get(messages) ?? [];
    const persistedRunning = runningAssistantItems(items);
    const completed = textHydrationState(this.streamState).completed;
    const recovered = this.recoveredText.filter(item => this.isStreaming && item.turnId === this.expectedTurnId
      && !completed.has(String(item.id))
      && !items.some(raw => {
        const row = raw as { id?: string; state?: string };
        return row?.id === item.id && row.state !== "running" && row.state !== "waiting";
      }));
    const running = recovered.length
      ? runningAssistantItems(normalizeHistoryItems([...persistedRunning, ...recovered]))
      : persistedRunning;
    const streamingPrefixes = hydrateRunningText(this.streamState, running);
    const runningIds = running.map(item => String(item.id));
    // Deltas can arrive before the chat has subscribed. Paint the accumulator
    // as it stands now, while keeping the original prefix for queued events.
    const runningMessages = nativeItemsToAgentMessages(running.map(envelope => {
      const item = envelope.item as Record<string, unknown>;
      const accumulator = item.type === "reasoning" ? this.streamState.reasoningTextByItem : this.streamState.assistantTextByItem;
      const text = accumulator.get(String(envelope.id));
      return text === undefined ? envelope : { ...envelope, item: { ...item, text } };
    }));
    const streamingMessage = runningMessages.length ? {
      ...runningMessages[runningMessages.length - 1],
      content: runningMessages.flatMap(message => Array.isArray(message.content) ? message.content : []),
    } : undefined;
    const transcript = persistedRunning.length
      ? applyFailedTurnsToAgentMessages(applyInterruptedTurnsToAgentMessages(
        nativeItemsToAgentMessages(items.filter(item => !persistedRunning.includes(item as Record<string, unknown>))),
        turns,
      ), turns)
      : messages;
    // Message boundaries are not turn boundaries: one running turn can already
    // contain completed reasoning/assistant messages or a later steering input.
    // Recover its clock from the exact active turn, never from the latest message.
    const activeTurn = this.isStreaming && this.expectedTurnId
      ? turns.find(raw => {
          const turn = raw as { id?: string; sessionId?: string; status?: string };
          return turn.id === this.expectedTurnId && turn.sessionId === sessionId &&
            ["inprogress", "waitingapproval"].includes(String(turn.status).toLowerCase());
        }) as { startedAt?: string } | undefined
      : undefined;
    const activeTurnStartedAt = typeof activeTurn?.startedAt === "string" ? Date.parse(activeTurn.startedAt) : NaN;
    return {
      ...(Number.isFinite(activeTurnStartedAt) ? { activeTurnStartedAt } : {}),
      state: this.buildState(),
      messages: transcript as never,
      ...(streamingMessage ? { streamingMessage: streamingMessage as never, streamingItemIds: runningIds, streamingPrefixes } : {}),
      children: children as never,
      replay: { status: "complete", toSequence: 0 },
      completedItemRevisions: completedItemRevisions(this.historySnapshotItems.get(messages) ?? []),
      transcriptTurns: transcriptTurnStates(turns),
      loadOlderHistory: this.olderHistory.get(messages),
    };
  }

  private startInitialHistory(sessionId: string, mode: "paged" | "deferred") {
    const revision = this.sessionHistoryRevision;
    const promise = mode === "paged" ? this.loadLatestHistory(sessionId) : this.getMessages();
    this.pendingInitialMessages = { sessionId, revision, mode, promise };
    return promise;
  }

  private async loadLatestHistory(sessionId: string): Promise<never[]> {
    const revision = this.sessionHistoryRevision;
    const navigation = this.transcriptNavigationGeneration;
    const current = () => !this.disposed && this.sessionId === sessionId && navigation === this.transcriptNavigationGeneration
      && this.pendingInitialMessages?.revision === revision;
    try {
      const page = await readHistoryWindow(this.rpc, sessionId, current);
      const messages = applyFailedTurnsToAgentMessages(
        applyInterruptedTurnsToAgentMessages(nativeItemsToAgentMessages(page.items), page.turns), page.turns,
      );
      this.historySnapshotItems.set(messages, page.items);
      this.historySnapshotTurns.set(messages, page.turns);
      if (!page.complete) this.incompleteHistoryReads.add(messages);
      if (page.loadOlderHistory) this.olderHistory.set(messages, page.loadOlderHistory);
      if (current() && revision === this.sessionHistoryRevision) this.messages = messages;
      return messages as never[];
    } catch {
      const fallback = [...this.messages];
      this.incompleteHistoryReads.add(fallback);
      return fallback as never[];
    }
  }

  async getMessages(): Promise<never[]> {
    const sessionId = this.sessionId;
    if (!sessionId) return [...this.messages] as never[];
    const historyRevision = this.sessionHistoryRevision;
    let loadedMessages: unknown[] | undefined;
    let complete = false;
    try {
      let items: unknown[] = [];
      let cursor: string | undefined;
      do {
        const page = (await this.rpc.request("session/items/list", {
          sessionId,
          ...(cursor ? { cursor } : {}),
          limit: 500,
        })) as { data?: unknown[]; nextCursor?: string | null };
        if (Array.isArray(page?.data)) items.push(...page.data);
        cursor = page?.nextCursor ?? undefined;
      } while (cursor);
      items = normalizeHistoryItems(items);
      let messages = nativeItemsToAgentMessages(items);
      let historyTurns: unknown[] = [];
      // Warning items may be missing from items/list; turn.error is durable on
      // session/turns/list and restores the live failure chrome after resume.
      try {
        const turns: unknown[] = [];
        let turnCursor: string | undefined;
        do {
          const page = (await this.rpc.request("session/turns/list", {
            sessionId,
            ...(turnCursor ? { cursor: turnCursor } : {}),
            limit: 200,
          })) as { data?: unknown[]; nextCursor?: string | null };
          if (Array.isArray(page?.data)) turns.push(...page.data);
          turnCursor = page?.nextCursor ?? undefined;
        } while (turnCursor);
        historyTurns = turns;
        messages = applyFailedTurnsToAgentMessages(applyInterruptedTurnsToAgentMessages(messages, turns), turns);
        complete = true;
      } catch {
        // best-effort — items alone still restore chat text
      }
      loadedMessages = messages;
      this.historySnapshotItems.set(messages, items);
      this.historySnapshotTurns.set(messages, historyTurns);
      if (this.sessionId === sessionId && this.sessionHistoryRevision === historyRevision) {
        this.messages = messages;
      }
    } catch {
      // keep cache
    }
    if (this.sessionId !== sessionId) return [...this.messages] as never[];
    const source = loadedMessages ?? this.messages;
    const result = [...source];
    if (!complete) this.incompleteHistoryReads.add(result);
    const snapshotItems = this.historySnapshotItems.get(source);
    if (snapshotItems) this.historySnapshotItems.set(result, snapshotItems);
    const snapshotTurns = this.historySnapshotTurns.get(source);
    if (snapshotTurns) this.historySnapshotTurns.set(result, snapshotTurns);
    return result as never[];
  }

  private async listSubAgentItems(sessionId: string) {
    const result = (await this.rpc.request("agent/list", { sessionId })) as { agents?: unknown[] };
    const agents = Array.isArray(result?.agents) ? result.agents : [];
    return agents.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const envelope = entry as Record<string, unknown>;
      const item = (envelope.item ?? envelope) as Record<string, unknown>;
      const type = String(item.type ?? "").toLowerCase();
      if (type !== "subagent" && type !== "sub_agent") return [];
      const agentSessionId = String(item.agentSessionId ?? item.agent_session_id ?? "");
      const nickname = item.agentNickname ?? item.agent_nickname;
      if (agentSessionId && typeof nickname === "string" && nickname.trim() && nickname !== agentSessionId) {
        this.agentNicknames.set(agentSessionId, nickname);
      }
      return [{ envelope, item, agentSessionId }];
    });
  }

  async getRlmChildSnapshots() {
    if (!this.sessionId) return [];
    try {
      const agents = await this.listSubAgentItems(this.sessionId);
      const out: Array<{
        id: string;
        parentId?: string;
        activeSessionId?: string;
        label: string;
        status: "queued" | "running" | "done" | "error" | "cancelled";
        sessionDir: string;
        recap?: string;
      }> = [];
      for (const { envelope, item, agentSessionId } of agents) {
        const itemId = String(envelope.id ?? item.id ?? agentSessionId);
        if (!itemId && !agentSessionId) continue;
        // Native subAgent items carry the lifecycle in `state` (completed /
        // interrupted / cancelled); fall back through `status` for older
        // shapes. A miss must not default a terminal agent to "running".
        const statusRaw = String(
          item.status ?? item.state ?? envelope.status ?? envelope.state ?? "idle",
        ).toLowerCase();
        const status =
          statusRaw === "queued"
            ? "queued"
            : statusRaw === "done" || statusRaw === "completed"
              ? "done"
              : statusRaw === "error" || statusRaw === "failed"
                ? "error"
                : statusRaw === "cancelled" ||
                    statusRaw === "canceled" ||
                    statusRaw === "interrupted"
                  ? "cancelled"
                  : "running";
        out.push({
          id: itemId || agentSessionId,
          parentId: undefined,
          activeSessionId: agentSessionId || undefined,
          label: String(item.agentNickname ?? item.agent_nickname ?? item.role ?? item.task ?? itemId) || "agent",
          status,
          sessionDir: this.cwd,
          recap: typeof item.task === "string" ? item.task : undefined,
        });
      }
      return out as never;
    } catch {
      return [];
    }
  }

  async getSessionHeader() {
    if (!this.sessionId) return undefined;
    return {
      type: "session" as const,
      id: this.sessionId,
      timestamp: new Date().toISOString(),
      cwd: this.cwd,
      name: this.sessionName,
    };
  }

  async getCommands(): Promise<AgentConnectionSlashCommand[]> {
    const extras = DEVO_SLASH_COMMANDS.filter((c) => !STRIP_VENDOR_COMMANDS.has(`/${c.name}`));
    // InteractiveMode lists bundled skills as `/skill:<name>` (source: "skill") so they
    // appear in the slash autocomplete like InteractiveMode on the daemon path.
    let skillCommands: AgentConnectionSlashCommand[] = [];
    try {
      const skillsResult = (await this.rpc.request("skill/list", {
        cwd: this.cwd,
        forceReload: false,
      })) as SkillListResult;
      skillCommands = invocableSkills(skillsResult?.skills ?? [])
        .map((s) => {
          const name = String(s.name ?? s.id ?? "").trim();
          return {
            name: `skill:${name}`,
            description: String(s.shortDescription || s.description || name),
            source: "skill" as const,
            sourceInfo: (() => {
              const info = mapSkillSourceInfo(s);
              return { ...info, scope: info.scope === "path" ? "temporary" as const : info.scope };
            })(),
          };
        })
        .filter((c) => c.name !== "skill:");
    } catch {
      // keep empty — autocomplete still works for builtins/extras
    }
    const plan = skillCommands.find(command => command.name === "skill:plan");
    if (plan) skillCommands.unshift({ ...plan, name: "plan" });
    return [...extras, ...skillCommands];
  }

  async getResourceSnapshot(): Promise<AgentConnectionResourceSnapshot> {
    const snap = emptyResourceSnapshot();
    try {
      await measureAsync("resources.skill_list", async () => {
        const skillsResult = (await this.rpc.request("skill/list", {
          cwd: this.cwd,
          forceReload: false,
        })) as SkillListResult;
        snap.skills = mapSkillsToResourceSkills(invocableSkills(skillsResult?.skills ?? [])) as never;
      });
    } catch {
      // keep empty
    }
    // tool/list is in the Native method catalog but not routed on the server yet.
    try {
      await measureAsync("resources.mcp_list", async () => {
        const mcpResult = (await this.rpc.request("mcp/list", {})) as {
          servers?: Array<Record<string, unknown>>;
        };
        snap.extensions = mapMcpToExtensions((mcpResult?.servers ?? []) as never) as never;
      });
    } catch {
      // keep empty
    }
    try {
      await measureAsync("resources.workspace_changes_read", async () => {
        if (this.sessionId) {
          const changes = await this.rpc.request("workspace/changes/read", {
            sessionId: this.sessionId,
            scopes: ["uncommitted"],
            diffDetail: "summary",
          });
          snap.contextFiles = workspacePathsFromChanges(changes).map((path) => ({ path }));
        }
      });
    } catch {
      // optional
    }
    return snap;
  }

  async getModelCatalog(): Promise<AgentConnectionModelCatalog> {
    const { models, configuredProviders } = await this.loadModelCatalog();
    return { models, configuredProviders };
  }

  async refreshModelCatalog(options: { force?: boolean } = {}): Promise<AgentConnectionModelCatalog> {
    await this.modelCatalogRefresh.refresh(options.force === true);
    const catalog = await this.loadModelCatalog({ discoverSignedIn: true });
    return this.modelCatalogRefresh.refreshFailed ? { ...catalog, refreshFailed: true } : catalog;
  }

  private async refreshSignedInProviderModels(
    listing: ProviderListing,
    credentials: Array<{ id?: string; provider?: string; kind?: string }>,
  ): Promise<void> {
    if (!credentials.some(({ kind }) => kind === "oauth")) return;
    const { providers, connectedProviderIds } = listing;
    const connected = new Set(connectedProviderIds);
    const byId = new Map(credentials.map((credential) => [credential.id, credential]));
    await Promise.allSettled((providers ?? []).flatMap(({ id, credential, enabled, baseUrl }) => {
      if (!connected.has(id) || enabled === false || !baseUrl?.trim() ||
          this.providerLogout.isLoggedOut(id) || this.explicitProviderLogins.has(id)) return [];
      // Native refresh already publishes account-specific Codex rows. Older
      // servers and other OAuth providers still need an explicit discovery.
      if (id === "openai-codex" && hasPublishedCodexModels(listing)) {
        this.explicitLoginModels.clear(id);
        return [];
      }
      if (id === "openai-codex" && this.modelCatalogRefresh.refreshFailed) return [];
      const binding = credential?.trim();
      const matched = (binding ? byId.get(binding) ?? byId.get(binding.replace(/(.+)(_api_key|_oauth)$/, "$1")) : undefined)
        ?? byId.get(id) ?? credentials.find((entry) => entry.provider === id);
      return matched?.kind === "oauth" ? [this.explicitLoginModels.discover(id, { force: false })] : [];
    }));
  }

  async getAvailableModels(): Promise<AgentConnectionModel[]> {
    const { models } = await this.loadModelCatalog();
    return models;
  }

  /**
   * Load the Native model directory plus providers that already have usable
   * auth (user Connections and/or credentials in auth.json).
   *
   * InteractiveMode's `/model` UI keys "require sign in" off
   * `configuredProviders`. AuthStorage cannot read Devo's auth.json shape
   * (`credentials.<id>.{kind,value}`), so this must come from Native RPCs.
   */
  private async loadModelCatalog(options?: { discoverSignedIn: boolean }): Promise<AgentConnectionModelCatalog> {
    const authGeneration = this.authStateGeneration;
    const sequence = ++this.modelCatalogReadSequence;
    const byKey = new Map<string, AgentConnectionModel>();
    const configured = new Set<string>();
    const disabled = new Set<string>();
    const add = (entry: Record<string, unknown>) => {
      const model = normalizeAgentModel(entry);
      if (!model) return;
      const key = `${model.provider}/${model.id}`;
      if (entry.enabled === false) disabled.add(key);
      byKey.set(key, model);
    };
    const markConfigured = (providerId: string | undefined) => {
      const id = String(providerId ?? "").trim();
      if (id && !this.providerLogout.unavailable(id)) configured.add(id);
    };
    const [modelListResponse, providerListResponse, credentialsResponse] = await Promise.all([
      measureAsync("model_catalog.model_list", () => this.rpc.request("model/list", {})).catch(() => undefined),
      measureAsync("model_catalog.provider_list", () => this.rpc.request("provider/list", {})).catch(() => undefined),
      measureAsync("model_catalog.credential_list", () => this.listCredentials()).catch(() => undefined),
    ]);
    const providers = providerListResponse as ProviderListing | undefined;
    const authCredentials = (credentialsResponse?.credentials ?? []) as Array<{ id?: string; provider?: string; kind?: string }>;
    if (sequence === this.modelCatalogReadSequence && authGeneration === this.authStateGeneration) {
      this.providerLogout.reconcile(providers?.providers ?? [], authCredentials);
    }
    if (options?.discoverSignedIn && providers && !this.disposed && authGeneration === this.authStateGeneration) {
      await this.refreshSignedInProviderModels(providers, authCredentials).catch(() => undefined);
    }
    try {
      const result = modelListResponse as {
        models?: Array<Record<string, unknown>>;
        providers?: Array<{ models?: Array<Record<string, unknown>> }>;
      } | undefined;
      if (Array.isArray(result?.models)) {
        for (const m of result.models) add(m);
      }
      if (Array.isArray(result?.providers)) {
        for (const p of result.providers) {
          if (Array.isArray(p.models)) {
            for (const m of p.models) add(m);
          }
        }
      }
    } catch {
      // fall through
    }
    try {
      for (const id of providers?.connectedProviderIds ?? []) {
        markConfigured(id);
      }
      for (const p of providers?.providers ?? []) {
        const providerId = String(p.id ?? p.name ?? "");
        const models = p.models;
        if (Array.isArray(models)) {
          for (const m of models) {
            add({ ...m, provider: m.provider ?? providerId });
          }
        } else if (models && typeof models === "object") {
          for (const [modelId, info] of Object.entries(models)) {
            add({ ...info, id: modelId, provider: providerId });
          }
        }
      }
      if (providers?.connectionModels) {
        for (const [providerId, models] of Object.entries(providers.connectionModels)) {
          markConfigured(providerId);
          for (const [modelId, info] of Object.entries(models)) {
            // Sparse saved routes must not erase inherited capabilities.
            if (info.enabled !== false && byKey.has(`${providerId}/${modelId}`)) continue;
            add({ ...info, id: modelId, provider: providerId });
          }
        }
      }
    } catch {
      // optional enrichment
    }
    for (const credential of authCredentials) markConfigured(credential.provider);
    for (const model of this.explicitLoginModels.models()) {
      if (this.providerLogout.unavailable(String(model.provider))) continue;
      if (!byKey.has(`${model.provider}/${model.id}`)) add(model);
    }
    const codexModels = providers?.providers?.find(entry => entry.id === "openai-codex")?.models;
    const visible = ({ provider, id }: AgentConnectionModel) => {
      if (disabled.has(`${provider}/${id}`)) return false;
      if (provider !== "openai-codex") return true;
      const saved = providers?.connectionModels?.[provider]?.[id];
      // Older clients stored entire remote directories. Only an authored
      // model or pinned route can outlive its removal from the live list.
      if (saved && (saved.origin !== "remote" || saved.requestModel || saved.baseUrl)) return true;
      if (this.providerLogout.unavailable(provider) || authGeneration !== this.authStateGeneration) return false;
      return !saved || !codexModels || Array.isArray(codexModels) || Object.hasOwn(codexModels, id);
    };
    const models = [...byKey.values()].filter(visible);
    if (models.length === 0 && this.model && visible(this.model)) {
      return {
        models: [this.model],
        configuredProviders: [...configured],
      };
    }
    return {
      models,
      configuredProviders: [...configured],
    };
  }

  async getSessionStats() {
    await Promise.all([this.refreshContextUsage(), this.refreshSessionSnapshot()]);
    const messages = (await this.getMessages()) as Array<{ role?: string; content?: unknown }>;
    const counts = countMessageStats(messages);
    const usage = this.cumulativeUsage ?? unknownCumulativeUsage();
    return {
      sessionFile: this.sessionRolloutPath(),
      sessionId: this.sessionId ?? "",
      ...counts,
      tokens: usage.tokens,
      cost: usage.cost,
      cumulativeUsage: usage,
      contextUsage: this.contextUsage,
    };
  }

  async getContextTree() {
    await Promise.all([this.refreshContextUsage(), this.refreshSessionSnapshot()]);
    const children = (await this.getRlmChildSnapshots()).map((child) => {
      const c = child as {
        id?: string;
        label?: string;
        status?: string;
      };
      const statusRaw = String(c.status ?? "done").toLowerCase();
      const status =
        statusRaw === "queued"
          ? "queued"
          : statusRaw === "running"
            ? "running"
            : statusRaw === "error"
              ? "error"
              : statusRaw === "cancelled"
                ? "cancelled"
                : "done";
      return {
        id: String(c.id ?? "child"),
        label: String(c.label ?? c.id ?? "child"),
        status: status as ContextTreeNode["status"],
        ownUsage: null,
        totalUsage: null,
        children: [],
      };
    });
    return {
      id: "root",
      label: this.sessionName?.trim() || "session",
      status: "active" as const,
      model: this.model
        ? { provider: this.model.provider, id: this.model.id }
        : undefined,
      // Native totals include descendants. Do not label them as own spend or
      // fabricate per-child meters from transcript size.
      ownUsage: null,
      totalUsage: null,
      cumulativeUsage: this.cumulativeUsage ?? unknownCumulativeUsage(),
      contextUsage: this.contextUsage,
      children,
    };
  }

  async getSessionContext(): Promise<AgentConnectionSessionContext> {
    return {
      messages: await this.getMessages(),
      thinkingLevel: this.thinkingLevel,
      serviceTier: "default",
      model: this.model ? { provider: this.model.provider, modelId: this.model.id } : null,
    };
  }

  async getSessionTree(): Promise<{ tree: AgentConnectionSessionTreeNode[]; leafId: string | null }> {
    if (!this.sessionId) return { tree: [], leafId: null };
    const sessionId = this.sessionId;
    const result = (await this.rpc.request("session/tree/read", { sessionId })) as {
      tree?: AgentConnectionSessionTreeNode[];
      leafId?: string | null;
    };
    const tree = Array.isArray(result?.tree) ? result.tree : [];
    const labels = this.sessionTreeLabels.get(sessionId);
    if (labels?.size) {
      const nodes = [...tree];
      while (nodes.length) {
        const node = nodes.pop()!;
        if (labels.has(node.entry.id)) node.label = labels.get(node.entry.id);
        nodes.push(...node.children);
      }
    }
    return { tree, leafId: result?.leafId ?? null };
  }

  private async buildSessionTreeFromUserItems(): Promise<{
    tree: Array<{ entry: Record<string, unknown>; label?: string; children: unknown[] }>;
    leafId: string | null;
  }> {
    // Kept for tests; production uses session/tree/read.
    return { tree: [], leafId: null };
  }

  async listSavedSessions(
    scope: AgentConnectionSavedSessionScope = "all",
    callbacks?: AgentConnectionSessionListCallbacks,
  ): Promise<AgentConnectionSavedSessionInfo[]> {
    try {
      const sessions: Array<Record<string, unknown>> = [];
      let cursor: string | undefined;
      do {
        const page = (await this.rpc.request("session/list", {
          ...(scope === "current" ? { cwds: [this.cwd] } : {}),
          ...(cursor ? { cursor } : {}),
          limit: 200,
        })) as { data?: Array<Record<string, unknown>>; nextCursor?: string | null };
        if (Array.isArray(page?.data)) sessions.push(...page.data);
        cursor = page?.nextCursor ?? undefined;
      } while (cursor);
      const timestamp = (value: unknown): Date => {
        const date = new Date(typeof value === "string" || typeof value === "number" ? value : 0);
        return Number.isNaN(date.getTime()) ? new Date(0) : date;
      };
      const mapped: AgentConnectionSavedSessionInfo[] = sessions.map((s) => ({
        // `id` is the reconcile merge key (`session:<id>` alias): without it
        // every saved record aliases to "session:undefined" and never merges
        // with its daemon roster twin.
        id: String(s.id ?? ""),
        path: String(s.id ?? ""),
        sessionId: String(s.id ?? ""),
        name: (s.title ?? s.name) as string | undefined,
        firstMessage: (s.preview ?? s.firstMessage ?? "") as string,
        cwd: String(s.cwd ?? s.directory ?? this.cwd),
        modified: timestamp(s.lastActivityAt ?? s.updatedAt ?? s.updated_at ?? s.createdAt),
        created: timestamp(s.createdAt ?? s.created_at),
        messageCount: Number(s.messageCount ?? s.message_count ?? 0),
        allMessagesText: String(s.preview ?? s.firstMessage ?? ""),
        state: { status: "active" as const },
      }));
      for (const session of mapped) callbacks?.onSession?.(session);
      callbacks?.onProgress?.(mapped.length, mapped.length);
      return mapped;
    } catch {
      return [];
    }
  }

  async subscribeAgentRoster(listener: () => void) {
    this.rosterListeners.add(listener);
    const roster = await subscribeNativeAgentRoster(
      {
        request: (method, params) => this.rpc.request(method, params),
        onNotification: (handler) => this.rpc.onNotification(handler),
      },
      this.cwd,
      listener,
    );
    return {
      summaries: () => roster.summaries() as never,
      dispose: async () => {
        this.rosterListeners.delete(listener);
        await roster.dispose();
      },
    };
  }

  async getQueue(): Promise<AgentConnectionQueueState> {
    return { steering: [...this.queue.steering], followUp: [...this.queue.followUp], ordered: this.queue.ordered?.map((item) => ({ ...item })) };
  }

  private applyQueueEntries(entries: unknown[]): void {
    this.queueRevision += 1;
    this.queueEntries = parseQueueWireEntries(entries);
    const ordered = projectOrderedQueue(this.queueEntries);
    this.queue = {
      steering: ordered.filter((item) => item.delivery === "steer").map((item) => item.text),
      followUp: ordered.filter((item) => item.delivery === "followUp").map((item) => item.text),
      ordered,
    };
    this.syncActionsFromQueue();
  }

  /** Reconcile both delivery modes with the authoritative durable queue. */
  private async refreshQueueFromServer(sessionId: string | null = this.sessionId): Promise<boolean> {
    if (!sessionId || this.disposed) return false;
    const queueRevision = this.queueRevision;
    const transitionGeneration = this.sessionTransitionGeneration;
    try {
      const result = (await this.rpc.request("session/queue/list", { sessionId })) as { entries?: unknown[]; revision?: unknown };
      if (this.sessionId !== sessionId || transitionGeneration !== this.sessionTransitionGeneration || this.disposed) return false;
      const revision = queueWireRevision(result?.revision);
      if (revision !== undefined) {
        if (revision < (this.queueWireRevisions.get(sessionId) ?? -1)) return true;
        this.queueWireRevisions.set(sessionId, revision);
      } else if (this.queueRevision !== queueRevision) return true;
      this.applyQueueEntries(Array.isArray(result?.entries) ? result.entries : []);
      this.emitSessionEvent({
        type: "session_action_update",
        actions: this.buildState().sessionActions,
      });
      return true;
    } catch {
      // Preserve the last known snapshot; callers requiring confirmation see failure.
      return false;
    }
  }
  async mutateQueuedMessage(
    lane: "steering" | "followUp",
    _index: number,
    expectedText: string,
    mutation: AgentConnectionQueuedMessageMutation,
  ) {
    // The displayed lane, index and text can all be reused by a successor.
    if (mutation.type === "move" || !mutation.queueItemId) return "rejected" as const;
    if (mutation.type === "replace" && mutation.lane !== lane) return "rejected" as const;
    if (!this.sessionId) return "rejected" as const;

    const sessionId = this.sessionId;
    const generation = this.sessionTransitionGeneration;
    if (!await this.refreshQueueFromServer(sessionId)) return "rejected" as const;
    if (this.sessionId !== sessionId || generation !== this.sessionTransitionGeneration) return "rejected" as const;
    const delivery = lane === "steering" ? "steer" : "followUp";
    const entry = this.queueEntries.find((item) => item.queueItemId === mutation.queueItemId);
    if (!entry || (entry.delivery ?? "followUp") !== delivery || queueSelectionText(entry) !== expectedText) return "rejected" as const;
    if (entry.recoveryRequired) return "rejected" as const;
    if (mutation.type === "replace" && queueEditableText(entry) === undefined) return "rejected" as const;
    if (mutation.type === "delivery" && (entry.deliveryLocked || entry.origin || !entry.input?.length)) return "rejected" as const;
    try {
      if (mutation.type === "delete") {
        await this.rpc.request("session/queue/remove", {
          sessionId,
          queueItemId: entry.queueItemId,
        });
        await this.refreshQueueFromServer(sessionId);
        return "applied" as const;
      }
      if (mutation.type === "delivery") {
        const result = await this.rpc.request("session/queue/update", {
          sessionId,
          queueItemId: entry.queueItemId,
          delivery: mutation.delivery,
        }) as { entry?: { queueItemId?: unknown; delivery?: unknown } } | null;
        await this.refreshQueueFromServer(sessionId);
        // Older daemons can ignore the additional field and still report success.
        return result?.entry?.queueItemId === entry.queueItemId && result.entry.delivery === mutation.delivery
          ? "applied" as const : "unsupported" as const;
      }
      if (mutation.type === "replace") {
        await this.rpc.request("session/queue/update", {
          sessionId,
          queueItemId: entry.queueItemId,
          input: promptInput(mutation.text, mutation.images),
        });
        await this.refreshQueueFromServer(sessionId);
        return "applied" as const;
      }
      return "invalid" as const;
    } catch {
      if (mutation.type === "delivery") await this.refreshQueueFromServer(sessionId);
      return "rejected" as const;
    }
  }

  async clearQueue() {
    const sessionId = this.sessionId;
    if (!sessionId) return this.getQueue();
    let failure: unknown;
    try {
      const result = (await this.rpc.request("session/queue/list", { sessionId })) as { entries?: unknown };
      for (const entry of parseQueueWireEntries(result?.entries)) {
        if (entry.recoveryRequired) continue;
        try {
          await this.rpc.request("session/queue/remove", { sessionId, queueItemId: entry.queueItemId });
        } catch (error) {
          // An entry can be consumed between listing and removal. That one
          // already left the queue, but every other requested removal remains.
          if ((error as { code?: unknown })?.code !== "QueueItemNotFound") failure ??= error;
        }
      }
    } catch (error) {
      failure = error;
    }
    // Never paint a local clear: partial failure or concurrent admission can
    // leave durable input that will still execute. Keep the last known state
    // if refreshing fails and make that uncertainty visible to the caller.
    const refreshed = await this.refreshQueueFromServer(sessionId);
    if (failure) throw failure;
    if (!refreshed && this.sessionId === sessionId) {
      throw new Error("Queue removals finished, but the remaining queue could not be verified");
    }
    return this.getQueue();
  }

  async abortAndClearQueue() {
    await this.abort();
    return this.clearQueue();
  }

  async acquireSessionInputPause() {
    return { release: async () => {} };
  }

  async listCronJobs(options?: { includeInactive?: boolean }) {
    const result = (await this.rpc.request("session/schedule/list", {
      sessionId: this.sessionId ?? undefined,
      cwd: this.cwd,
    })) as { jobs?: ScheduleJobWire[] };
    const jobs = (result?.jobs ?? []).filter((j) => j.kind === "cron");
    if (options?.includeInactive) return jobs.map(toAgentCronJob);
    return jobs
      .filter((j) => j.status === "active" || j.status === "paused")
      .map(toAgentCronJob);
  }
  async listShellTasks() {
    if (!this.sessionId) return [];
    const sessionId = this.sessionId;
    const result = await this.rpc.request("task/list", { sessionId });
    return nativeShellTasks(result, sessionId);
  }

  // Keep legacy wire job kinds and command names compatible with existing servers.
  // The TUI presents these jobs as Scheduled; no on-disk or RPC migration is implied.
  async listScheduledTasks() {
    const result = (await this.rpc.request("session/schedule/list", {
      cwd: this.cwd,
    })) as { jobs?: ScheduleJobWire[] };
    return (result?.jobs ?? [])
      .filter((j) => j.kind === "heartbeat" && j.status !== "stopped")
      .map((j) => ({ job: toAgentCronJob(j) }));
  }
  async manageScheduledTask(_activeSessionId: string, jobId: string, action: "pause" | "resume" | "stop") {
    const result = (await this.rpc.request("session/schedule/update", {
      jobId,
      action,
    })) as { job: ScheduleJobWire };
    return toAgentCronJob(result.job);
  }
  async addCronJob(schedule: string, prompt: string) {
    const sessionId = await this.ensureSessionId();
    const result = (await this.rpc.request("session/schedule/upsert", {
      kind: "cron",
      sessionId,
      cwd: this.cwd,
      schedule,
      prompt,
      deliveryMode: "steer",
    })) as { job: ScheduleJobWire };
    return toAgentCronJob(result.job);
  }
  async cancelCronJob(jobId: string) {
    const result = (await this.rpc.request("session/schedule/delete", {
      jobId,
    })) as { job?: ScheduleJobWire };
    if (result?.job) return toAgentCronJob(result.job);
    return {
      id: jobId,
      status: "cancelled" as const,
      activeSessionId: this.sessionId ?? "",
      sessionId: this.sessionId ?? "",
      sessionFile: "",
      cwd: this.cwd,
      prompt: "",
      schedule: { kind: "cron" as const, expression: "" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      runCount: 0,
    };
  }
  async getScheduledTask() {
    const scheduledTasks = await this.listScheduledTasks();
    const mine = scheduledTasks.find(
      (h) =>
        (h.job.sessionId === this.sessionId || h.job.activeSessionId === this.sessionId) &&
        !h.job.label,
    );
    return mine?.job;
  }
  async runScheduledCommand(args: string) {
    const sessionId = await this.ensureSessionId();
    const result = (await this.rpc.request("session/heartbeat/command", {
      sessionId,
      cwd: this.cwd,
      args,
    })) as { action: string; job?: ScheduleJobWire };
    return {
      action: result.action as "status" | "set" | "pause" | "resume" | "clear",
      job: result.job ? toAgentCronJob(result.job) : undefined,
    };
  }
  async setScheduledTask(
    schedule: string,
    instruction: string,
    deliveryMode?: "steer" | "follow_up",
  ) {
    const result = await this.runScheduledCommand(
      [
        deliveryMode === "follow_up" ? "--follow-up" : "",
        schedule,
        instruction,
      ]
        .filter(Boolean)
        .join(" "),
    );
    if (!result.job) {
      throw new Error("Scheduled task was not set");
    }
    return result.job;
  }
  async updateScheduledTask(action: "pause" | "resume" | "clear") {
    const result = await this.runScheduledCommand(action === "clear" ? "clear" : action);
    return result.job;
  }
  async sendAgentMessage(targetActiveSessionId: string, message: string) {
    const targetSessionId = String(targetActiveSessionId);
    // Prefer inject-into-turn when the target matches the active turn session.
    if (targetSessionId === this.sessionId && this.expectedTurnId) {
      try {
        const result = (await this.rpc.request("turn/steer", {
          sessionId: targetSessionId,
          expectedTurnId: this.expectedTurnId,
          input: textInput(message),
          idempotencyKey: newIdempotencyKey("agent-msg"),
        })) as { outcome?: string };
        const outcome = String(result?.outcome ?? "").toLowerCase();
        return newAgentMessageReceipt({
          targetSessionId,
          message,
          fromSessionId: this.sessionId ?? undefined,
          deliveryStatus: outcome === "degradedtoqueue" || outcome === "queued" ? "queued" : "delivered",
        }) as never;
      } catch (error) {
        // A lost reply may already have committed the message. Only an
        // explicit rejection of steering allows a follow-up submission.
        if ((error as { code?: unknown })?.code !== "ActiveTurnNotSteerable") throw error;
      }
    }
    await this.rpc.request("session/queue/push", {
      sessionId: targetSessionId,
      input: textInput(message),
      idempotencyKey: newIdempotencyKey("agent-msg"),
    });
    return newAgentMessageReceipt({
      targetSessionId,
      message,
      fromSessionId: this.sessionId ?? undefined,
      deliveryStatus: "queued",
    }) as never;
  }

  async getAgentMessageStatus() {
    return {
      paused: false,
      pending: 0,
      maxMessageChars: 16_384,
      maxPendingPerSession: 20,
      rateLimitCapacity: 3,
      rateLimitRefillMs: 1000,
    };
  }

  async pauseAgentMessages() {
    return this.getAgentMessageStatus();
  }

  async resumeAgentMessages() {
    return this.getAgentMessageStatus();
  }
  async clearAgentMessages() {
    return 0;
  }

  async getUserMessagesForForking() {
    const envelopes = await this.listAllItemEnvelopes();
    // Scope to the active root→leaf path: a linear items/list also carries
    // abandoned branches, which the server refuses to cut from. `null` means
    // the tree is unavailable — fall back to the linear list.
    const activeItemIds = await this.activePathItemIds();
    const out: Array<{ entryId: string; text: string }> = [];
    const seenTurns = new Set<string>();
    for (const env of envelopes) {
      const item = (env.item ?? env) as Record<string, unknown>;
      const type = String(item.type ?? "").toLowerCase();
      if (type !== "usermessage" && type !== "user_message") continue;
      const itemId = String(env.id ?? item.id ?? "");
      if (activeItemIds && itemId && !activeItemIds.has(itemId)) continue;
      const turnId = String(env.turnId ?? env.turn_id ?? "");
      if (!turnId || seenTurns.has(turnId)) continue;
      seenTurns.add(turnId);
      out.push({ entryId: turnId, text: hostMessageForkText(item.origin, extractText(item.content)) });
    }
    return out;
  }

  /**
   * Item ids on the active root→leaf transcript path (`session/tree/read`).
   * Walks parent links from the leaf; `null` when the leaf or tree cannot
   * be resolved (callers then keep the linear list).
   */
  private async activePathItemIds(): Promise<Set<string> | null> {
    try {
      const { tree, leafId } = await this.getSessionTree();
      if (!leafId) return null;
      const parents = new Map<string, string | null>();
      const walk = (nodes: Array<{ entry?: unknown; children?: unknown }>) => {
        for (const node of nodes) {
          const entry = (node?.entry ?? {}) as Record<string, unknown>;
          const id = String(entry.id ?? "");
          if (id) {
            parents.set(id, entry.parentId == null ? null : String(entry.parentId));
          }
          if (Array.isArray(node?.children)) {
            walk(node.children as Array<{ entry?: unknown; children?: unknown }>);
          }
        }
      };
      walk(tree);
      const active = new Set<string>();
      let current: string | null = leafId;
      while (current && !active.has(current)) {
        active.add(current);
        current = parents.get(current) ?? null;
      }
      return active.size > 0 ? active : null;
    } catch {
      return null;
    }
  }

  async getLastAssistantText() {
    const messages = await this.getMessages();
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as { role?: string; content?: unknown };
      if (m.role === "assistant") return extractText(m.content);
    }
    return undefined;
  }

  async getWebStatus(): Promise<AgentConnectionWebStatus | undefined> {
    if (!this.sessionId) return undefined;
    const sessionId = this.sessionId;
    const transition = this.sessionTransitionGeneration;
    const isStale = () => this.disposed || this.sessionId !== sessionId || this.sessionTransitionGeneration !== transition;
    try {
      const result = (await this.rpc.request("session/web/status/read", { sessionId })) as AgentConnectionWebStatus;
      return isStale() ? undefined : result;
    } catch (error) {
      if (isStale()) return undefined;
      throw error;
    }
  }

  async setWebSearchChoice(choice: WebSearchChoice): Promise<void> {
    const sessionId = await this.ensureSessionId();
    const transition = this.sessionTransitionGeneration;
    await this.updateSessionMetadata({ settings: { webSearch: choice } }, () => {
      if (this.sessionId !== sessionId || this.sessionTransitionGeneration !== transition) {
        throw new Error("Session changed during web search update");
      }
    });
  }

  async getSystemPrompt() {
    if (!this.sessionId) return "(no active session)";
    const sessionId = this.sessionId;
    try {
      const result = (await this.rpc.request("session/systemPrompt/read", {
        sessionId,
      })) as { prompt?: string };
      if (typeof result?.prompt === "string" && result.prompt.length > 0) {
        return result.prompt;
      }
    } catch {
      // fall through
    }
    return "(system prompt unavailable — session/systemPrompt/read failed)";
  }

  async getToolDefinition(name: string) {
    if (name === "ipython") {
      return {
        name: "ipython",
        label: formatNativeToolLabel(name),
        description: "Execute Python code in the session RLM kernel.",
        parameters: {
          type: "object",
          properties: { code: { type: "string" } },
          required: ["code"],
        },
        renderShell: "self" as const,
      };
    }
    if (name === "bash" || name === "exec_command" || name === "shell_command" || name === "command") {
      return {
        name: "bash",
        label: "bash",
        description: "Execute a shell command.",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
        replayBuiltInToolName: "bash" as const,
      };
    }
    if (name === "edit" || name === "write" || name === "apply_patch" || name === "file_change") {
      return {
        name: "edit",
        label: "edit",
        description: "Edit a file.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            oldText: { type: "string" },
            newText: { type: "string" },
          },
          required: ["path"],
        },
        replayBuiltInToolName: "edit" as const,
      };
    }
    // Generic definition so ToolExecutionComponent can render unknown tools
    // without crashing on a missing schema.
    return {
      name,
      label: formatNativeToolLabel(name),
      description: "",
      parameters: { type: "object", properties: {} },
    };
  }

  /** Native has no label mutation. Keep the tree view's labels scoped to this open chat. */
  async setSessionEntryLabel(entryId: string, label: string | undefined): Promise<void> {
    if (!this.sessionId) return;
    const id = this.sessionId;
    const labels = this.sessionTreeLabels.get(id) ?? new Map<string, string | undefined>();
    labels.set(entryId, label?.trim() || undefined);
    this.sessionTreeLabels.set(id, labels);
  }

  async respondToExtensionUiRequest(
    requestId: string,
    response: AgentConnectionExtensionUiResponse,
  ): Promise<void> {
    const pending = this.pendingReverse.get(requestId);
    if (!pending) return;
    this.pendingReverse.delete(requestId);
    const numId = Number(requestId);
    const id: JsonRpcId = Number.isFinite(numId) && String(numId) === requestId ? numId : requestId;
    const method = pending?.method ?? "";
    const params = (pending?.params && typeof pending.params === "object"
      ? pending.params
      : {}) as Record<string, unknown>;
    const wireRequestId = String(params.requestId ?? params.approvalId ?? requestId);
    const decidedAt = new Date().toISOString();

    if ("cancelled" in response && response.cancelled) {
      if (method.startsWith("approval/") || method === "session/goal/completionApproval/request") {
        this.rpc.respond(id, {
          requestId: wireRequestId,
          decision: {
            decision: "cancelled",
            scope: "once",
            decisionSource: "user",
            decidedAt,
          },
        });
        return;
      }
      this.rpc.respondError(id, "cancelled", -32001);
      return;
    }

    if (method === "userInput/request" && "answers" in response) {
      this.rpc.respond(id, { requestId: wireRequestId, answers: response.answers });
      return;
    }

    if ("confirmed" in response) {
      this.rpc.respond(id, {
        requestId: wireRequestId,
        decision: {
          decision: response.confirmed ? "approved" : "denied",
          scope: "once",
          decisionSource: "user",
          decidedAt,
        },
      });
      return;
    }

    if (method.startsWith("approval/") && "value" in response) {
      // Scope selection: the user picked one of the server-provided option
      // labels; map it back to the option id and the wire scope it carries.
      const chosen = String(response.value ?? "");
      const options = Array.isArray(params.options)
        ? (params.options as Array<Record<string, unknown>>)
        : [];
      const chosenOption = options.find(
        (option) => typeof option.name === "string" && option.name === chosen,
      );
      const optionId = typeof chosenOption?.option_id === "string" ? chosenOption.option_id : "";
      const denied = optionId === "reject_once" || optionId === "";
      this.rpc.respond(id, {
        requestId: wireRequestId,
        decision: {
          decision: denied ? "denied" : "approved",
          scope: approvalScopeForOptionId(optionId),
          decisionSource: "user",
          decidedAt,
        },
      });
      return;
    }

    if ("value" in response) {
      const questions = Array.isArray(params.questions) ? params.questions : [];
      const first = (questions[0] ?? {}) as { id?: string };
      const questionId = String(first.id ?? "q0");
      this.rpc.respond(id, {
        requestId: wireRequestId,
        answers: {
          [questionId]: { answers: [String(response.value ?? "")] },
        },
      });
      return;
    }

    if ("selected" in response || "optionId" in (response as object)) {
      const selected = String(
        (response as { selected?: string; optionId?: string; value?: string }).selected ??
          (response as { optionId?: string }).optionId ??
          "",
      );
      const questions = Array.isArray(params.questions) ? params.questions : [];
      const first = (questions[0] ?? {}) as { id?: string };
      const questionId = String(first.id ?? "q0");
      this.rpc.respond(id, {
        requestId: wireRequestId,
        answers: {
          [questionId]: { answers: selected ? [selected] : [] },
        },
      });
      return;
    }

    this.rpc.respond(id, response);
  }

  async prompt(message: string, options: AgentConnectionPromptOptions = {}): Promise<void> {
    const skills = /^\/skills(?:\s+([\s\S]+))?$/iu.exec(message.trim());
    if (skills) {
      const generation = this.sessionTransitionGeneration;
      const status = await runSkillsCommand(skills[1]?.trim() ?? "", this.cwd, (method, params) => {
        if (generation !== this.sessionTransitionGeneration) throw new Error("The active workspace changed.");
        return this.rpc.request(method, params);
      });
      if (generation === this.sessionTransitionGeneration) this.notifyStatus(status);
      return;
    }
    if (await this.tryHandleGoalSlash(message)) return;
    if (PERMISSIONS_COMMAND_ENABLED && (await this.tryHandlePermissionsSlash(message))) return;
    if (await this.tryHandleTracesSlash(message)) return;
    if ((options.streamingBehavior || options.queueIfBusy) && isQueueableSessionCommand(message)) {
      // The Native FIFO decides when the command can safely run, even if a
      // queued successor or recovery isn't reflected in the TUI yet.
      if (options.streamingBehavior === "steer" && this.isStreaming && this.expectedTurnId) {
        await this.steer(message);
      } else {
        await this.followUp(message);
      }
      return;
    }
    if (await this.tryHandleSessionSlash(message)) return;
    const trimmed = message.trim();
    if (/^\/recover(?:\s|$)/iu.test(trimmed)) {
      if (trimmed.toLowerCase() !== "/recover" || options.images?.length) {
        throw new Error("/recover does not accept arguments or attachments.");
      }
      await this.recover();
      return;
    }
    if (this.turnRecovery && !this.isStreaming) {
      await this.followUp(message, options.images);
      return;
    }

    // InteractiveMode always passes streamingBehavior ("steer" by default)
    // with resumeIfIdle semantics: idle → start a turn; busy → steer/queue.
    if (options.streamingBehavior === "steer") {
      if (this.isStreaming && this.expectedTurnId) {
        await this.steer(message, options.images);
        return;
      }
      // Busy but turn id lost (e.g. after a partial abort): queue, don't turn/start.
      if (this.isStreaming) {
        await this.followUp(message, options.images);
        return;
      }
      await this.startTurn(message, options.images);
      return;
    }
    if (options.streamingBehavior === "followUp" || options.queueIfBusy) {
      if (this.isStreaming) {
        await this.followUp(message, options.images);
        return;
      }
      await this.startTurn(message, options.images);
      return;
    }
    await this.startTurn(message, options.images);
  }

  private async startTurn(message: string, images?: unknown[]): Promise<void> {
    if (this.clearedModelSessions.has(this.sessionId ?? "") || (this.selectedModel && this.providerLogout.unavailable(this.selectedModel.provider))) {
      throw new Error(`No model selected. Sign in with /login or select a model with /model.`);
    }
    const input = promptInput(message, images);
    const sessionId = await this.ensureSessionId();
    const generation = this.sessionTransitionGeneration;
    this.isStreaming = true;
    try {
      const result = (await this.rpc.request("turn/start", {
        sessionId,
        input,
        idempotencyKey: newIdempotencyKey("prompt"),
      })) as { turn?: { id?: string } };
      // A queued successor can already own the stream when this RPC returns.
      if (this.sessionTransitionGeneration === generation && result?.turn?.id && this.isStreaming && !this.expectedTurnId) {
        this.expectedTurnId = String(result.turn.id);
      }
    } catch (error) {
      if (this.sessionTransitionGeneration !== generation) throw error;
      const code = (error as { code?: unknown })?.code;
      if (code === "TurnAlreadyRunning" || code === "TurnRecoveryRequired") {
        // Queue admission serializes ordinary sends against recovery and older work.
        if (!this.expectedTurnId) this.isStreaming = false;
        await this.followUp(message, images);
        return;
      }
      this.isStreaming = false;
      this.expectedTurnId = null;
      throw error;
    }
  }

  private setTurnRecovery(recovery: AgentConnectionTurnRecovery | undefined): void {
    if (this.turnRecovery?.turnId === recovery?.turnId && this.turnRecovery?.revision === recovery?.revision) return;
    this.turnRecovery = recovery;
    this.recoveryRequestKey = undefined;
    if (recovery) {
      this.isStreaming = false;
      this.expectedTurnId = null;
      this.activeTurnClock = undefined;
      this.retryAttempt = 0;
      this.resolveIdleWaiters();
    }
    this.emitSessionEvent({ type: "session_lifecycle", action: "turn_recovery", recovery });
  }

  private async readTurnRecovery(): Promise<AgentConnectionTurnRecovery | undefined> {
    if (!this.sessionId) return undefined;
    const sessionId = this.sessionId;
    const generation = this.sessionTransitionGeneration;
    const previous = this.turnRecovery;
    const activeTurnId = this.expectedTurnId;
    const result = await this.rpc.request("turn/recovery/read", { sessionId }) as { recovery?: unknown };
    if (this.sessionId !== sessionId || this.sessionTransitionGeneration !== generation) return undefined;
    if (this.turnRecovery !== previous || this.expectedTurnId !== activeTurnId) return this.turnRecovery;
    this.setTurnRecovery(parseTurnRecovery(result.recovery));
    return this.turnRecovery;
  }

  private async recover(): Promise<void> {
    if (this.recoveryRequestPending) throw new Error("Recovery is already in progress.");
    if (this.isStreaming) {
      throw new Error("This turn is already running.");
    }
    if (!this.sessionId) {
      this.notifyStatus("Nothing to recover");
      return;
    }
    const sessionId = this.sessionId;
    const generation = this.sessionTransitionGeneration;
    const recovery = this.turnRecovery;
    this.recoveryRequestKey ??= newIdempotencyKey("recovery");
    this.recoveryRequestPending = true;
    try {
      // Keep the same identity across lost replies for this recovery opportunity.
      const result = await this.rpc.request("session/recover", {
        sessionId, idempotencyKey: this.recoveryRequestKey,
      }) as SessionRecoverResult;
      if (this.sessionTransitionGeneration !== generation) return;
      this.recoveryRequestKey = undefined;
      if (this.turnRecovery === recovery) this.setTurnRecovery(undefined);
      if (result.disposition === "nothing") this.notifyStatus("Nothing to recover");
      if (result.disposition === "queued") await this.refreshQueueFromServer(sessionId);
    } finally {
      if (this.sessionTransitionGeneration === generation) this.recoveryRequestPending = false;
    }
  }

  /**
   * AgentSession treats compact/refine/goal/autonomous as session commands
   * before turn/start. InteractiveMode does not handle compact/refine itself when
   * bindLocalSessionExtensions is false — they arrive here via prompt().
   */
  private async tryHandleSessionSlash(message: string): Promise<boolean> {
    const trimmed = message.trim();
    if (!trimmed.startsWith("/") || /[\r\n\u2028\u2029]/.test(trimmed)) return false;
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) return false;
    const name = match[1]!.toLowerCase();
    const args = (match[2] ?? "").trim();
    if (name === "compact") {
      const transitionGeneration = this.sessionTransitionGeneration;
      try {
        await this.compact(args || undefined);
      } catch (error) {
        // A source-session command must not paint its cancellation in the target.
        if (transitionGeneration !== this.sessionTransitionGeneration || this.disposed) return true;
        // Session-command path swallows errors the connection already painted
        // via compaction_end — skip warnings, and the turn-active rejection
        // compact() emits as an error outcome before rethrowing. Letting the
        // error escape duplicates the row in the submit path's showError.
        const msg = error instanceof Error ? error.message : String(error);
        if (/too short|already compacted|cannot compact while a turn is active/i.test(msg)) {
          return true;
        }
        throw error;
      }
      return true;
    }
    if (name === "refine") {
      await this.refine({ instructions: args || undefined });
      return true;
    }
    if (name === "autonomous") {
      const mode = args.toLowerCase();
      if (!mode || mode === "status") return this.tryHandleGoalSlash("/goal");
      if (mode === "off") return this.tryHandleGoalSlash("/goal pause");
      if (mode === "on") return this.tryHandleGoalSlash("/goal resume");
      throw new Error("Usage: /autonomous [status|on|off]. Start work with /goal <objective>.");
    }
    if (name === "rlm-max-depth" || name === "fast") {
      this.notifyStatus(name === "fast"
        ? "This runtime manages the service tier. Use /effort to change reasoning depth."
        : "This runtime manages recursion depth. Use /context to inspect active work.");
      return true;
    }
    return false;
  }

  private async tryHandleGoalSlash(message: string): Promise<boolean> {
    const action = parseGoalSlash(message);
    if (!action) return false;
    if (!this.sessionId && action.kind !== "set") {
      this.notifyStatus("No active goal.");
      return true;
    }
    const sessionId = action.kind === "set" ? await this.ensureSessionId() : this.requireSessionId();
    if (action.kind === "read") {
      // origin: "user" — explicit /goal commands always announce their result,
      // even when the goal state is unchanged (e.g. bare /goal with no goal).
      const result = (await this.rpc.request("session/goal/read", {
        sessionId,
      })) as { goal?: unknown };
      this.goal = applyGoalFromWire(result?.goal) as never;
      this.emitSessionEvent({ type: "goal_update", goal: this.goal, origin: "user" });
      return true;
    }
    if (action.kind === "set") {
      const result = (await this.rpc.request("session/goal/set", {
        sessionId,
        objective: action.objective,
        ifExists: "replace",
        idempotencyKey: newIdempotencyKey("goal"),
      })) as { goal?: unknown };
      this.goal = applyGoalFromWire(result?.goal) as never;
      this.emitSessionEvent({ type: "goal_update", goal: this.goal, origin: "user" });
      return true;
    }
    const current = (await this.rpc.request("session/goal/read", {
      sessionId,
    })) as { goal?: { id?: string } | null };
    const expectedGoalId = current.goal?.id;
    if (!expectedGoalId) {
      this.goal = emptyGoalState() as never;
      this.emitSessionEvent({ type: "goal_update", goal: this.goal, origin: "user" });
      return true;
    }
    const result = (await this.rpc.request(action.method, {
      sessionId,
      expectedGoalId,
    })) as { goal?: unknown };
    this.goal =
      action.method === "session/goal/clear"
        ? (emptyGoalState() as never)
        : (applyGoalFromWire(result?.goal ?? { id: expectedGoalId }) as never);
    this.emitSessionEvent({ type: "goal_update", goal: this.goal, origin: "user" });
    return true;
  }

  private notifyStatus(message: string): void {
    this.emit({
      type: "extension_ui_request",
      request: {
        id: `notify_${Date.now().toString(36)}`,
        method: "notify",
        payload: { message },
      } as never,
    });
  }

  private async tryHandlePermissionsSlash(message: string): Promise<boolean> {
    const action = parsePermissionsSlash(message);
    if (!action) {
      if (/^\/permissions\b/i.test(message.trim())) {
        throw new Error("Usage: /permissions [default|autoReview|fullAccess]");
      }
      return false;
    }
    if (action.kind === "read") {
      await this.refreshPermissionProfile();
      this.notifyStatus(`Permission profile: ${this.permissionProfile}`);
      return true;
    }
    await this.updateSessionMetadata({
      settings: { permissionProfile: action.profile },
    });
    this.permissionProfile = action.profile;
    this.notifyStatus(`Permission profile set: ${this.permissionProfile}`);
    return true;
  }

  /** `/traces` — status of, and runtime control over, the local protocol trace. */
  private async tryHandleTracesSlash(message: string): Promise<boolean> {
    const action = parseTracesSlash(message);
    if (!action) {
      if (/^\/traces\b/i.test(message.trim())) {
        throw new Error("Usage: /traces [status|on|off|preview [count]]");
      }
      return false;
    }
    const log = this.trafficLog;
    if (!log) {
      throw new Error("Native traffic tracing is unavailable in this host.");
    }
    if (action.kind === "enable") {
      const state = log.enable();
      this.notifyStatus(
        state.enabled && state.path
          ? `Traces enabled: ${state.path}`
          : "Traces could not be enabled.",
      );
      return true;
    }
    if (action.kind === "disable") {
      log.disable();
      this.notifyStatus("Traces disabled");
      return true;
    }
    if (action.kind === "preview") {
      const records = log.preview(action.limit);
      if (records.length === 0) {
        this.notifyStatus("No trace records found.");
        return true;
      }
      this.notifyStatus(
        [`Traces preview (${records.length} records):`, ...records.map(formatTracePreviewRecord)].join(
          "\n",
        ),
      );
      return true;
    }
    const state = log.getState();
    const files = log.list();
    this.notifyStatus(
      [
        `Traces: ${state.enabled ? "on" : "off"}`,
        `File: ${state.path ?? "(none)"}`,
        `Trace files: ${files.length}`,
        "Commands: /traces [status|on|off|preview [count]]",
      ].join("\n"),
    );
    return true;
  }

  async promptAndWait(message: string, options?: AgentConnectionPromptOptions): Promise<void> {
    await this.prompt(message, options);
    await this.waitForIdle();
  }

  async startSideQuestion(_id: string, question: string): Promise<void> {
    // No Native side-question RPC; surface as an ephemeral labeled prompt.
    await this.prompt(`/btw ${question}`);
  }

  async abortSideQuestion(): Promise<boolean> {
    return false;
  }

  async steer(message: string, images?: unknown[]): Promise<void> {
    const sessionCommand = isQueueableSessionCommand(message);
    if (!sessionCommand && (this.clearedModelSessions.has(this.sessionId ?? "") || (this.selectedModel && this.providerLogout.unavailable(this.selectedModel.provider)))) {
      throw new Error("No model selected. Sign in with /login or select a model with /model.");
    }
    // resumeIfIdle: no active turn → start one.
    // Busy path: Native turn/steer admits input into the shared FIFO.
    if (!this.isStreaming || !this.expectedTurnId) {
      if (sessionCommand) await this.followUp(message);
      else await this.startTurn(message, images);
      return;
    }
    const sessionId = await this.ensureSessionId();
    try {
      await this.rpc.request("turn/steer", {
        sessionId,
        expectedTurnId: this.expectedTurnId,
        input: sessionCommand ? promptInput(message.trim()) : promptInput(message, images),
        ...(sessionCommand ? { sessionCommand } : {}),
        idempotencyKey: newIdempotencyKey("steer"),
      });
      // Acceptance is not consumption: keep blocked steering in the queue.
      await this.refreshQueueFromServer(sessionId);
    } catch (error) {
      // The server rejects steering a non-regular turn (e.g. a manual
      // compaction in flight) expecting clients to queue instead. Degrade to
      // the follow-up queue — the message is never lost and runs once the
      // session is idle again.
      const code = (error as { code?: unknown })?.code;
      if (
        code === "ActiveTurnNotSteerable" ||
        /cannot steer a non-regular turn/i.test(String((error as Error)?.message ?? ""))
      ) {
        await this.followUp(message, images);
        return;
      }
      throw error;
    }
  }

  async followUp(message: string, images?: unknown[]): Promise<void> {
    const sessionCommand = isQueueableSessionCommand(message);
    if (!sessionCommand && (this.clearedModelSessions.has(this.sessionId ?? "") || (this.selectedModel && this.providerLogout.unavailable(this.selectedModel.provider)))) {
      throw new Error("No model selected. Sign in with /login or select a model with /model.");
    }
    const input = sessionCommand ? promptInput(message.trim()) : promptInput(message, images);
    const sessionId = await this.ensureSessionId();
    const generation = this.sessionTransitionGeneration;
    const recovery = this.turnRecovery;
    try {
      const result = await this.rpc.request("session/queue/push", {
        sessionId,
        input,
        ...(sessionCommand ? { sessionCommand } : {}),
        idempotencyKey: newIdempotencyKey("queue"),
      }) as { outcome: string };
      if (generation !== this.sessionTransitionGeneration) return;
      if (result.outcome === "queued" || result.outcome === "started") {
        this.recoveryRequestKey = undefined;
        if (recovery === this.turnRecovery) this.setTurnRecovery(undefined);
      }
      await this.refreshQueueFromServer(sessionId);
    } catch (error) {
      // Same-text entries may be different accepted messages. Never delete by text.
      await this.refreshQueueFromServer(sessionId);
      throw error;
    }
  }

  async abort(): Promise<void> {
    if (!this.sessionId) {
      this.isStreaming = false;
      this.resolveIdleWaiters();
      return;
    }
    // Clear Executing chrome immediately — session/interrupt waits up to 5s for
    // terminal turn status, which left Esc looking like a no-op mid-tool.
    // Esc still probes the server when local activity is stale, but an idle
    // probe must not manufacture an aborted assistant message. startTurn
    // sets isStreaming before admission. Until we know the turn ID, leave
    // the marker to the server so it follows the admitted user message.
    const hasLiveTurn = this.isStreaming || this.streamState.imAssistantStreamOpen ||
      this.streamState.tools.pendingCalls.size > 0 || this.streamState.tools.startedCalls.size > 0;
    if (hasLiveTurn && this.expectedTurnId && this.expectedTurnId !== this.streamState.abortedTurnId) {
      this.streamState.abortedTurnId = this.expectedTurnId;
      for (const ev of abortUiSessionEvents(this.streamState)) {
        this.emitSessionEvent(ev);
      }
    }
    this.isStreaming = false;
    this.expectedTurnId = null;
    this.resolveIdleWaiters();
    // Don't leave a stale/wrong turn workspace recap after Esc (D03 on interrupt).
    if (hasLiveTurn) void this.seedWorkspaceFileChangesRecap();

    const interrupt = this.rpc.request("session/interrupt", {
      scope: { scope: "session", sessionId: this.sessionId },
    });
    try {
      await Promise.race([
        interrupt,
        new Promise<void>((_, reject) => {
          setTimeout(() => reject(new Error("session/interrupt timed out")), 10_000);
        }),
      ]);
    } catch {
      // Server may finish asynchronously; UI already cleared.
    }
  }

  async cancelRlmChild(): Promise<boolean> {
    return false;
  }

  async waitForIdle(): Promise<void> {
    if (!this.isStreaming) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  async waitForHeadlessCompletion() {
    await this.waitForIdle();
    return { enabled: false };
  }

  async executeBash(
    command: string,
    options?: { cwd?: string; excludeFromContext?: boolean; transient?: boolean; runId?: string },
  ): Promise<void> {
    const sessionId = await this.ensureSessionId();
    this.isBashRunning = true;
    this.lastStartedBashItemId = null;
    // Mount `$ <cmd>` once locally. command/exec deltas have no command field
    // and must not synthesize a second bash_start while this flag is set.
    this.streamState.userBashUiMounted = true;
    const runId = options?.runId;
    this.emitSessionEvent({
      type: "bash_start",
      command,
      excludeFromContext: Boolean(options?.excludeFromContext ?? true),
      transient: Boolean(options?.transient),
      runId,
    });
    try {
      const result = (await this.rpc.request("task/start", {
        kind: "process",
        sessionId,
        command,
        cwd: options?.cwd ?? this.cwd,
        idempotencyKey: newIdempotencyKey("bash"),
      })) as { itemId?: string; item_id?: string };
      const itemId = String(result?.itemId ?? result?.item_id ?? "") || null;
      this.lastStartedBashItemId = itemId;
      if (this.isBashRunning) {
        this.activeBashItemId = itemId;
        if (itemId) this.streamState.activeBashRuns.add(itemId);
      }
    } catch (error) {
      this.isBashRunning = false;
      this.activeBashItemId = null;
      this.streamState.userBashUiMounted = false;
      this.emitSessionEvent({
        type: "bash_end",
        exitCode: undefined,
        cancelled: false,
        truncated: false,
        errorMessage: error instanceof Error ? error.message : String(error),
        runId,
        transient: Boolean(options?.transient),
      });
      throw error;
    }
  }

  async executeBashAndWait(command: string): Promise<BashResult> {
    await this.executeBash(command);
    // bash_end can clear activeBashItemId before executeBash resolves.
    const itemId = this.lastStartedBashItemId;
    await this.waitForBashIdle();
    if (!itemId) {
      throw new Error("task/start did not return an itemId");
    }
    const read = (await this.rpc.request("task/read", {
      itemId,
    })) as { outputTail?: string; item?: { status?: string; exitCode?: number; item?: { exitCode?: number } } };
    const exitCode = read?.item?.exitCode ?? read?.item?.item?.exitCode;
    return {
      output: String(read?.outputTail ?? ""),
      exitCode: typeof exitCode === "number" ? exitCode : undefined,
      cancelled: read?.item?.status === "cancelled",
      truncated: false,
    };
  }

  async abortBash(): Promise<void> {
    if (!this.activeBashItemId) {
      this.isBashRunning = false;
      return;
    }
    try {
      await this.rpc.request("task/interrupt", { itemId: this.activeBashItemId });
    } catch {
      // best-effort
    }
    this.isBashRunning = false;
    this.activeBashItemId = null;
  }

  private async waitForBashIdle(): Promise<void> {
    if (!this.isBashRunning) return;
    await new Promise<void>((resolve) => {
      const check = () => {
        if (!this.isBashRunning) {
          resolve();
          return;
        }
        setTimeout(check, 50);
      };
      check();
    });
  }

  async setModel(provider: string, modelId: string): Promise<AgentConnectionModel> {
    if (this.providerLogout.unavailable(provider)) throw new Error(`Sign in to ${provider} with /login before selecting a model.`);
    const sessionId = await this.ensureSessionId();
    const generation = this.providerLogout.generation(provider);
    const transition = this.sessionTransitionGeneration;
    const selection = ++this.modelSelectionGeneration;
    const assertCurrent = () => {
      if (this.disposed || this.sessionId !== sessionId || this.sessionTransitionGeneration !== transition || this.modelSelectionGeneration !== selection || this.providerLogout.generation(provider) !== generation || this.providerLogout.unavailable(provider)) {
        throw new Error("Model selection was superseded by a session or authentication change. Select the model again.");
      }
    };
    await this.explicitLoginModels.pinSelected(provider, modelId);
    assertCurrent();
    await this.updateSessionMetadata({
      model: { provider, model: modelId },
    }, assertCurrent);
    const catalog = await this.getAvailableModels().catch(() => [] as AgentConnectionModel[]);
    const fromCatalog =
      findCatalogModel(catalog, { id: modelId, provider }) ??
      catalog.find((m) => m.id === modelId);
    const model =
      fromCatalog ??
      normalizeAgentModel({ provider, id: modelId, modelId, reasoning: true })!;
    assertCurrent();
    this.clearedModelSessions.delete(sessionId ?? "");
    this.model = model;
    this.applyAvailableThinkingLevelsFromModel(model);
    // Keep the new model window provisional until fresh Native usage arrives;
    // an immediate occupancy read can still describe the previous model.
    this.contextUsageWindowSource = "model-switch";
    this.ensureDefaultContextUsage();
    if (this.contextUsage) {
      this.emitSessionEvent({ type: "context_usage_update", contextUsage: this.contextUsage });
    }
    void this.refreshContextUsage();
    return model;
  }

  async cycleModel(direction: "forward" | "backward" = "forward") {
    const catalog = await this.getAvailableModels();
    if (catalog.length === 0) return undefined;
    const currentIdx = catalog.findIndex(
      (m) => m.id === this.model?.id && m.provider === this.model?.provider,
    );
    const base = currentIdx >= 0 ? currentIdx : direction === "forward" ? -1 : 0;
    const nextIdx =
      direction === "backward"
        ? (base - 1 + catalog.length) % catalog.length
        : (base + 1) % catalog.length;
    const next = catalog[nextIdx]!;
    const model = await this.setModel(next.provider, next.id);
    return {
      model,
      thinkingLevel: this.thinkingLevel,
      serviceTier: "default" as const,
    };
  }

  async setThinkingLevel(level: ThinkingLevel): Promise<void> {
    await this.updateSessionMetadata({ settings: { reasoningEffort: level } });
    this.thinkingLevel = level;
    this.emitSessionEvent({ type: "thinking_level_changed", level });
  }

  async setServiceTier(): Promise<void> {}

  async cycleThinkingLevel(): Promise<ThinkingLevel | undefined> {
    const idx = this.availableThinkingLevels.indexOf(this.thinkingLevel);
    const next =
      this.availableThinkingLevels[(idx + 1) % this.availableThinkingLevels.length] ?? "medium";
    await this.setThinkingLevel(next);
    return next;
  }

  async setTransport(): Promise<void> {}

  async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
    this.steeringMode = mode;
  }

  async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
    this.followUpMode = mode;
  }

  async setAutoCompactionEnabled(enabled: boolean): Promise<void> {
    this.autoCompactionEnabled = enabled;
  }

  async setAutoRetryEnabled(): Promise<void> {}

  async compact(customInstructions?: string) {
    if (!this.sessionId) {
      this.notifyStatus("Session is too short to compact — try again once it grows.");
      return { summary: "", firstKeptEntryId: "", tokensBefore: 0 };
    }
    const sessionId = this.sessionId;
    const transitionGeneration = this.sessionTransitionGeneration;
    const ensureCurrentSession = () => {
      if (this.sessionId !== sessionId || this.sessionTransitionGeneration !== transitionGeneration || this.disposed) {
        throw new Error("Compaction interrupted by session change");
      }
    };
    const tooShortMessage = "Session is too short to compact — try again once it grows";
    const commandText = customInstructions?.trim()
      ? `/compact ${customInstructions.trim()}`
      : "/compact";
    const command = {
      name: "compact" as const,
      args: customInstructions?.trim() ?? "",
      text: commandText,
    };
    // Match /refine: paint the slash row so manual compaction is visible even when
    // Native compaction turns are quiet or skipped.
    this.emitSessionEvent({
      type: "message_start",
      message: {
        role: "custom",
        customType: "session_slash_command",
        content: commandText,
        display: true,
        details: { command },
        timestamp: Date.now(),
      } as never,
    });
    // prepareCompaction returns null for short branches before any model call.
    // Do the same locally so /compact always paints a durable warning without
    // depending on async Native compaction-turn notifications.
    const messages = await this.getMessages();
    ensureCurrentSession();
    if (messages.length < 4) {
      this.emitSessionEvent({
        type: "compaction_start",
        reason: "manual",
        customInstructions,
      });
      this.emitSessionEvent({
        type: "compaction_end",
        reason: "manual",
        result: undefined,
        aborted: false,
        willRetry: false,
        errorMessage: tooShortMessage,
        errorSeverity: "warning",
        customInstructions,
      });
      this.emitSessionEvent({
        type: "message_start",
        message: {
          role: "custom",
          customType: "session_slash_command_result",
          content: tooShortMessage,
          display: true,
          details: {
            command,
            success: false,
            severity: "warning",
            error: tooShortMessage,
          },
          timestamp: Date.now(),
        } as never,
      });
      throw new Error(tooShortMessage);
    }

    this.isCompacting = true;
    this.lastCompactionSkipMessage = null;
    this.lastCompactionSkipItemId = undefined;
    this.emitSessionEvent({
      type: "compaction_start",
      reason: "manual",
      customInstructions,
    });
    try {
      // Native compact is async (admits a Compaction turn). Wait for the
      // projected compaction_end — do not treat turn/start as completion.
      await this.rpc.request("session/compact/start", {
        sessionId,
        customInstructions,
      });
      ensureCurrentSession();
      await this.waitForCompactionIdle(transitionGeneration);
      ensureCurrentSession();
      const skipMessage = this.lastCompactionSkipMessage;
      // The projected compaction_end owns both the durable summary card and
      // error/warning UI. Do not append a slash-command outcome after waiting:
      // a queued follow-up may already own the active transcript cell.
      if (skipMessage) throw new Error(skipMessage);
      return {
        summary: "",
        firstKeptEntryId: "",
        tokensBefore: 0,
        tokensAfter: 0,
      } as never;
    } catch (error) {
      ensureCurrentSession();
      this.isCompacting = false;
      const errorMessage = error instanceof Error ? error.message : String(error);
      const tooShort = /too short|skip|already compacted/i.test(errorMessage);
      if (tooShort && this.lastCompactionSkipMessage) {
        // Warning already emitted via projected compaction_end.
        throw error;
      }
      if (tooShort && errorMessage === tooShortMessage) {
        // Preflight path already emitted compaction_end.
        throw error;
      }
      this.emitSessionEvent({
        type: "compaction_end",
        reason: "manual",
        result: undefined,
        aborted: false,
        willRetry: false,
        errorMessage: tooShort ? tooShortMessage : errorMessage,
        errorSeverity: tooShort ? "warning" : "error",
        customInstructions,
      });
      throw error;
    }
  }

  private async waitForCompactionIdle(transitionGeneration: number): Promise<void> {
    if (!this.isCompacting) return;
    await new Promise<void>((resolve) => {
      const started = Date.now();
      const check = () => {
        if (transitionGeneration !== this.sessionTransitionGeneration || this.disposed || !this.isCompacting || Date.now() - started > 120_000) {
          resolve();
          return;
        }
        setTimeout(check, 50);
      };
      check();
    });
  }

  async refine(options?: { instructions?: string; rollbackId?: string; global?: boolean }) {
    const sessionId = await this.ensureSessionId();
    const args = options?.instructions?.trim() ?? "";
    const commandText = args ? `/refine ${args}` : "/refine";
    const command = {
      name: "refine" as const,
      args,
      text: commandText,
    };
    // The TUI paints the /refine row + loader from session slash command messages.
    this.emitSessionEvent({
      type: "message_start",
      message: {
        role: "custom",
        customType: "session_slash_command",
        content: commandText,
        display: true,
        details: { command },
        timestamp: Date.now(),
      } as never,
    });
    try {
      const result = (await this.rpc.request("session/refine/run", {
        sessionId,
        instructions: options?.instructions,
        rollbackId: options?.rollbackId,
        global: options?.global,
      })) as {
        scheduled?: boolean;
        note?: string;
        reason?: string;
        refinementId?: string;
      };
      const scheduled = Boolean(result?.scheduled);
      const summary = scheduled
        ? (result.note ??
          "Refinement scheduled; it applies when the current turn ends (or immediately if idle).")
        : (result?.reason ?? "Refinement was not scheduled");
      this.emitSessionEvent({
        type: "message_start",
        message: {
          role: "custom",
          customType: "session_slash_command_result",
          content: summary,
          display: true,
          details: {
            command,
            success: scheduled,
            severity: scheduled ? "info" : "error",
            ...(scheduled ? {} : { error: summary }),
          },
          timestamp: Date.now(),
        } as never,
      });
      if (!scheduled) {
        this.emitSessionEvent({ type: "refine_failed", error: summary });
        const err = new Error(summary) as Error & { painted?: boolean };
        err.painted = true;
        throw err;
      }
      // Admission is not completion. The server publishes the durable
      // refinement result (including no-op/failure) as an item notification.
      return {
        id: result.refinementId ?? "",
        summary,
        scope: options?.global ? "global" : "local",
        appliedEdits: [],
      } as never;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!(error instanceof Error && (error as Error & { painted?: boolean }).painted)) {
        this.emitSessionEvent({
          type: "message_start",
          message: {
            role: "custom",
            customType: "session_slash_command_result",
            content: `Command failed: ${errorMessage}`,
            display: true,
            details: {
              command,
              success: false,
              severity: "error",
              error: errorMessage,
            },
            timestamp: Date.now(),
          } as never,
        });
        this.emitSessionEvent({
          type: "refine_failed",
          error: errorMessage,
        });
      }
      throw error;
    }
  }

  async abortCompaction(): Promise<void> {
    this.isCompacting = false;
  }
  async abortBranchSummary(): Promise<void> {}
  async abortRetry(): Promise<void> {
    // Native path has no separate retry cancel RPC — interrupt the active turn.
    await this.abort();
  }
  async reload(): Promise<void> {
    await Promise.all([this.getMessages(), this.refreshSessionSnapshot(), this.refreshContextUsage()]);
  }

  async newSession(options?: AgentConnectionNewSessionOptions): Promise<{ cancelled: boolean }> {
    const previous = this.pendingSessionCreation;
    const generation = this.sessionTransitionGeneration;
    const creation = (async () => {
      if (previous) {
        await previous.catch(() => undefined);
        if (generation !== this.sessionTransitionGeneration || this.disposed) return { cancelled: true };
      }
      const idempotencyKey = this.draftSessionIdempotencyKey;
      const result = await this.createSessionAndApplyPendingDefaults(options, idempotencyKey);
      if (!result.cancelled && idempotencyKey === this.draftSessionIdempotencyKey) {
        this.draftSessionIdempotencyKey = randomUUID();
      }
      return result;
    })();
    this.pendingSessionCreation = creation;
    try {
      const result = await creation;
      return { cancelled: result.cancelled };
    } finally {
      if (this.pendingSessionCreation === creation) this.pendingSessionCreation = undefined;
    }
  }

  private resetSessionState(): void {
    this.pendingInitialMessages = undefined;
    this.sessionHistoryRevision += 1;
    this.sessionId = null;
    this.rootSessionId = undefined;
    this.turnRecovery = undefined;
    this.recoveryRequestKey = undefined;
    this.recoveryRequestPending = false;
    this.activeSessionId = undefined;
    this.sessionName = undefined;
    this.sessionVersion = 0;
    this.expectedTurnId = null;
    this.activeTurnClock = undefined;
    this.messages = [];
    this.streamState = createStreamState();
    this.queue = { steering: [], followUp: [] };
    this.queueEntries = [];
    this.queueRevision += 1;
    this.sessionActions = emptySessionActions();
    this.isStreaming = false;
    this.isCompacting = false;
    this.goal = emptyGoalState();
    this.retiredGoalIds.clear();
    this.sessionAutoRefine = {};
    this.cumulativeUsage = undefined;
    this.contextUsage = emptyContextUsage();
    this.contextUsageRevision += 1;
  }

  private async createSessionNow(
    _options: AgentConnectionNewSessionOptions | undefined,
    idempotencyKey: string,
  ): Promise<SessionCreationResult> {
    const transitionGeneration = ++this.sessionTransitionGeneration;
    let cwd = this.cwd;
    if (this.workspaceTrust) {
      this.creationTrustGeneration = transitionGeneration;
      try {
        cwd = await this.workspaceTrust.require(cwd);
      } finally {
        if (this.creationTrustGeneration === transitionGeneration) this.creationTrustGeneration = undefined;
      }
    }
    if (this.disposed || transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };
    this.fireBeforeInvalidate();
    const result = (await this.rpc.request("session/new", {
      cwd,
      idempotencyKey,
    })) as { session?: Record<string, unknown> };

    const session = result?.session;
    const id = String(session?.id ?? "");
    if (!id || transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };

    this.resetSessionState();
    this.sessionId = id;
    // session/new creates independent roots only.
    this.rootSessionId = id;
    this.activeSessionId = id;
    this.sessionName = session?.title as string | undefined;
    this.cwd = String(session?.cwd ?? cwd);
    const usage = session?.usage as { total?: unknown; legacy?: unknown } | undefined;
    this.cumulativeUsage = nativeCumulativeUsage(usage?.total, usage?.legacy);
    this.contextUsageWindowSource = "bootstrap";
    this.ensureDefaultContextUsage();

    if (session?.model) {
      this.model = normalizeAgentModel(session.model as Record<string, unknown>) ?? this.model;
    }

    await this.createSubscription({ transitionGeneration });
    if (transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };
    this.emit({
      type: "session_replaced",
      state: this.buildState(),
      messages: [],
    });
    return { cancelled: false, sessionId: id };
  }

  private async settleCreationBeforeNavigation(): Promise<void> {
    while (this.pendingSessionCreation) {
      // Navigation may supersede a trust dialog before session/new starts.
      // Once a request has been sent, wait for its result before switching.
      if (this.creationTrustGeneration === this.sessionTransitionGeneration) {
        this.sessionTransitionGeneration++;
        this.pendingSessionCreation = undefined;
        return;
      }
      await this.pendingSessionCreation.catch(() => undefined);
    }
  }

  async switchSession(sessionPath: string, options?: AgentConnectionSwitchSessionOptions) {
    if (this.pendingSessionCreation) await this.settleCreationBeforeNavigation();
    const transitionGeneration = ++this.sessionTransitionGeneration;
    if (this.workspaceTrust) {
      await requireSessionWorkspace(this.rpc, this.workspaceTrust, sessionPath);
      if (this.disposed || transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };
    }
    this.fireBeforeInvalidate();
    const sessionId = sessionPath;
    const resumed = (await this.rpc.request("session/resume", { sessionId })) as {
      session?: Record<string, unknown>;
      lastContextOccupancy?: unknown;
      recovery?: Record<string, unknown> | null;
    };
    const session = resumed?.session;
    if (!session?.id || transitionGeneration !== this.sessionTransitionGeneration) {
      return { cancelled: true };
    }

    const resumedSessionId = String(session.id);
    this.pendingInitialMessages = undefined;
    this.sessionHistoryRevision += 1;
    this.sessionId = resumedSessionId;
    // A complete Native Session omits parent for independent roots and forks.
    // Incomplete payloads and children without a known nickname stay unlabeled.
    this.rootSessionId = session.parent == null &&
      typeof session.createdAt === "string" && typeof session.ephemeral === "boolean" ? resumedSessionId : undefined;
    this.turnRecovery = undefined;
    this.recoveryRequestKey = undefined;
    this.recoveryRequestPending = false;
    this.goal = emptyGoalState();
    this.retiredGoalIds.clear();
    this.goalRevision += 1;
    this.activeSessionId = this.sessionId;
    this.sessionName = (session.title ?? session.name) as string | undefined;
    this.cwd = String(session.cwd ?? session.directory ?? this.cwd);
    this.messages = [];
    this.streamState = createStreamState();
    // Source-session previews and compaction chrome are invalid immediately,
    // even when the target queue refresh is deferred or fails.
    this.queue = { steering: [], followUp: [] };
    this.queueEntries = [];
    this.queueRevision += 1;
    this.sessionActions = emptySessionActions();
    this.isCompacting = false;
    this.isStreaming = false;
    this.expectedTurnId = null;
    const usage = session.usage as { total?: unknown; legacy?: unknown } | undefined;
    this.cumulativeUsage = nativeCumulativeUsage(usage?.total, usage?.legacy);
    this.contextUsageRevision += 1;
    const resumedUsage = occupancyToContextUsage(resumed.lastContextOccupancy);
    this.contextUsage = (resumedUsage ?? emptyContextUsage()) as never;
    this.contextUsageWindowSource = resumedUsage && resumedUsage.contextWindow > 1 ? "server" : "bootstrap";
    this.ensureDefaultContextUsage();
    if (session.model) {
      this.model = normalizeAgentModel(session.model as Record<string, unknown>) ?? this.model;
    }
    this.setTurnRecovery(parseTurnRecovery(resumed.recovery));
    const historyLoadMode = options?.historyLoadMode ?? "blocking";
    const parent = session.parent as { kind?: string; sessionId?: unknown } | undefined;
    const parentSessionId = parent?.kind === "agent" && typeof parent.sessionId === "string"
      ? parent.sessionId
      : undefined;
    // Child titles and roles may differ from the nickname. The direct parent's
    // roster identifies this child (and its siblings) by session ID.
    const agentIdentity = parentSessionId && !this.agentNicknames.has(resumedSessionId)
      ? this.listSubAgentItems(parentSessionId).catch(() => {})
      : undefined;
    await Promise.all([
      this.createSubscription({
        supplementalRefreshMode: historyLoadMode === "blocking" ? "blocking" : "deferred",
        replay: historyLoadMode === "paged" ? "snapshotOnly" : undefined,
        transitionGeneration,
      }),
      agentIdentity,
    ]);
    if (transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };
    if (!this.isStreaming) void this.readTurnRecovery().catch(() => {});
    let messages: never[];
    if (historyLoadMode !== "blocking") {
      const promise = this.startInitialHistory(resumedSessionId, historyLoadMode);
      messages = [...this.messages] as never[];
      void this.refreshContextUsage(resumedSessionId);
      void promise.then(() => this.enrichModelFromCatalog(resumedSessionId)).catch(() => {});
      void this.refreshQueueFromServer(resumedSessionId).catch(() => {});
    } else {
      messages = await this.getMessages();
    }
    if (transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };
    void this.seedWorkspaceFileChangesRecap();
    this.emit({
      type: "session_replaced",
      state: this.buildState(),
      messages: messages as never,
    });
    // Push the resumed occupancy immediately; deferred refresh will update it if absent.
    if (this.contextUsage) {
      this.emitSessionEvent({
        type: "context_usage_update",
        contextUsage: this.contextUsage,
      });
    }
    return { cancelled: false };
  }

  async fork(entryId: string, options?: AgentConnectionForkOptions) {
    if (this.pendingSessionCreation) await this.settleCreationBeforeNavigation();
    const sessionId = this.requireSessionId();
    const transitionGeneration = ++this.sessionTransitionGeneration;
    const cut = options?.position === "before" ? "before" : "through";
    const atTurnId = await this.resolveForkTurnId(entryId, sessionId, transitionGeneration);
    if (sessionId !== this.sessionId || transitionGeneration !== this.sessionTransitionGeneration || this.disposed) {
      return { cancelled: true };
    }
    const result = (await this.rpc.request("session/fork", {
      sessionId,
      ...(atTurnId ? { atTurnId } : {}),
      cut,
    })) as { session?: { id?: string } };
    if (sessionId !== this.sessionId || transitionGeneration !== this.sessionTransitionGeneration || this.disposed) {
      return { cancelled: true };
    }
    if (!result?.session?.id) {
      throw new Error("session/fork did not return a session");
    }
    await this.switchSession(String(result.session.id));
    return { cancelled: false };
  }

  /**
   * Native fork wants a TurnId (or tip when omitted). Session-tree leaf/entry
   * ids are ItemIds — map them, and treat the current leaf as a tip fork.
   */
  private async resolveForkTurnId(entryId: string, sessionId: string, transitionGeneration: number): Promise<string | undefined> {
    const id = String(entryId ?? "").trim();
    if (!id) return undefined;
    if (id.startsWith("turn_")) return id;

    const tree = await this.getSessionTree();
    if (sessionId !== this.sessionId || transitionGeneration !== this.sessionTransitionGeneration || this.disposed) return undefined;
    if (tree.leafId && id === String(tree.leafId)) {
      // /clone at tip: omit atTurnId (server tip-fork semantics).
      return undefined;
    }

    const envelopes = await this.listAllItemEnvelopes();
    if (sessionId !== this.sessionId || transitionGeneration !== this.sessionTransitionGeneration || this.disposed) return undefined;
    const env = envelopes.find((row) => String(row.id ?? "") === id);
    const turnId = env ? String(env.turnId ?? env.turn_id ?? "") : "";
    if (turnId) return turnId;
    throw new Error(`Cannot fork: entry ${id} does not map to a user turn`);
  }

  private async listAllItemEnvelopes(): Promise<Array<Record<string, unknown>>> {
    const sessionId = this.sessionId;
    if (!sessionId) return [];
    const items: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    do {
      const page = (await this.rpc.request("session/items/list", {
        sessionId,
        ...(cursor ? { cursor } : {}),
        limit: 500,
      })) as { data?: unknown[]; nextCursor?: string | null };
      if (Array.isArray(page?.data)) {
        for (const row of page.data) {
          if (row && typeof row === "object") {
            items.push(row as Record<string, unknown>);
          }
        }
      }
      cursor = page?.nextCursor ?? undefined;
    } while (cursor);
    return items;
  }

  async navigateTree(
    targetId: string,
    options?: {
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
    },
  ) {
    const id = String(targetId ?? "").trim();
    if (!id) return { cancelled: true as const };
    const sessionId = this.requireSessionId();
    const transitionGeneration = this.sessionTransitionGeneration;
    try {
      const result = (await this.rpc.request("session/tree/navigate", {
        sessionId,
        entryId: id,
        ...(options?.summarize != null ? { summarize: options.summarize } : {}),
        ...(options?.customInstructions != null
          ? { customInstructions: options.customInstructions }
          : {}),
        ...(options?.replaceInstructions != null
          ? { replaceInstructions: options.replaceInstructions }
          : {}),
        ...(options?.label != null ? { label: options.label } : {}),
      })) as {
        leafId?: string | null;
        editorText?: string;
        cancelled?: boolean;
        aborted?: boolean;
      };
      if (result?.cancelled) return { cancelled: true as const, aborted: result.aborted };
      if (sessionId !== this.sessionId || transitionGeneration !== this.sessionTransitionGeneration) {
        return { cancelled: true as const };
      }
      // Navigation changes the active path without emitting item notifications.
      // A resolved deferred initial snapshot still contains the abandoned path.
      this.transcriptNavigationGeneration += 1;
      this.sessionHistoryRevision += 1;
      this.pendingInitialMessages = undefined;
      this.messages = [];
      this.streamState = createStreamState();
      return {
        cancelled: false as const,
        ...(result?.editorText != null ? { editorText: String(result.editorText) } : {}),
        ...(result?.aborted != null ? { aborted: Boolean(result.aborted) } : {}),
      };
    } catch {
      return { cancelled: true as const };
    }
  }

  async importFromJsonl(inputPath: string, cwdOverride?: string) {
    if (this.pendingSessionCreation) await this.settleCreationBeforeNavigation();
    const transitionGeneration = ++this.sessionTransitionGeneration;
    const requestedCwd = cwdOverride ?? this.cwd;
    const cwd = this.workspaceTrust ? await this.workspaceTrust.require(requestedCwd) : requestedCwd;
    if (this.disposed || transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };
    const resolvedPath = path.isAbsolute(inputPath) ? inputPath : path.resolve(cwd, inputPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new SessionImportFileNotFoundError(resolvedPath);
    }
    try {
      const result = (await this.rpc.request("session/import", {
        path: resolvedPath,
        cwd,
        format: "jsonl",
      })) as { sessionId?: string };
      if (!result?.sessionId) {
        throw new Error("session/import did not return a sessionId");
      }
      if (this.disposed || transitionGeneration !== this.sessionTransitionGeneration) return { cancelled: true };
      return this.switchSession(String(result.sessionId));
    } catch (error) {
      if (error instanceof SessionImportFileNotFoundError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/not a file|ENOENT|no such file/i.test(message)) {
        throw new SessionImportFileNotFoundError(resolvedPath);
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }

  async exportToHtml(outputPath?: string) {
    const path = resolveExportPath(outputPath, this.cwd);
    const result = (await this.rpc.request("session/export", {
      sessionId: this.requireSessionId(),
      format: "html",
      ...(path ? { path } : {}),
    })) as { path: string };
    return String(result.path);
  }

  async exportToJsonl(outputPath?: string) {
    const path = resolveExportPath(outputPath, this.cwd);
    const result = (await this.rpc.request("session/export", {
      sessionId: this.requireSessionId(),
      format: "jsonl",
      ...(path ? { path } : {}),
    })) as { path: string };
    return String(result.path);
  }

  async setSessionName(name: string): Promise<void> {
    await this.updateSessionMetadata({ title: name });
    this.sessionName = name;
    this.emitSessionEvent({ type: "session_info_changed", name });
  }

  async getRlmMaxDepthStatus(): Promise<never> {
    throw unsupported("getRlmMaxDepthStatus");
  }

  async setRlmMaxDepth(): Promise<never> {
    throw unsupported("setRlmMaxDepth");
  }

  async renameSavedSession(sessionPath: string, name: string): Promise<void> {
    await this.rpc.request("session/metadata/update", {
      sessionId: sessionPath,
      expectedVersion: 0,
      title: name,
    });
  }

  async deleteSavedSession(sessionPath: string) {
    await this.rpc.request("session/delete", { sessionId: sessionPath });
    // Only detach the deleted session. A different session may have been
    // opened while the RPC was in flight. Creating a replacement is explicit.
    if (this.sessionId === sessionPath) {
      this.fireBeforeInvalidate();
      this.sessionTransitionGeneration++;
      const subscriptionId = this.subscriptionId;
      this.subscriptionId = null;
      this.subscriptionCursors = [];
      this.resetSessionState();
      this.resolveIdleWaiters();
      if (subscriptionId) {
        void this.rpc.request("subscription/unsubscribe", { subscriptionId }).catch(() => {});
      }
    }
    return { ok: true as const, method: "unlink" as const };
  }

  async watchSession(activeSessionId: string) {
    const sessionId = String(activeSessionId ?? "").trim();
    if (!sessionId) return undefined;
    if (this.workspaceTrust) await requireSessionWorkspace(this.rpc, this.workspaceTrust, sessionId);
    if (this.disposed) return undefined;

    const listeners = new Set<AgentConnectionEventListener>();
    let closed = false;
    let subscriptionId: string | null = null;

    try {
      await this.rpc.request("session/resume", { sessionId });
      const sub = (await this.rpc.request("subscription/create", {
        selectors: [{ kind: "session", sessionId }],
        includeSnapshot: false,
        after: [],
      })) as { subscriptionId?: string };
      subscriptionId = sub?.subscriptionId ?? null;
      if (subscriptionId) this.watchedSessionSubs.set(sessionId, subscriptionId);
    } catch {
      return undefined;
    }

    this.sessionWatchers.set(sessionId, listeners);

    return {
      getMessages: async () => {
        if (this.workspaceTrust) await requireSessionWorkspace(this.rpc, this.workspaceTrust, sessionId);
        if (closed || this.disposed) return [] as never[];
        try {
          await this.rpc.request("session/resume", { sessionId });
        } catch {
          // best-effort
        }
        const items: unknown[] = [];
        let cursor: string | undefined;
        do {
          const page = (await this.rpc.request("session/items/list", {
            sessionId,
            ...(cursor ? { cursor } : {}),
            limit: 500,
          })) as { data?: unknown[]; nextCursor?: string | null };
          if (Array.isArray(page?.data)) items.push(...page.data);
          cursor = page?.nextCursor ?? undefined;
        } while (cursor);
        return nativeItemsToAgentMessages(items) as never;
      },
      getCommands: () => this.getCommands(),
      subscribe: (listener: AgentConnectionEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getToolDefinition: (name: string) => this.getToolDefinition(name),
      close: async () => {
        if (closed) return;
        closed = true;
        listeners.clear();
        this.sessionWatchers.delete(sessionId);
        this.watchedStreamStates.delete(sessionId);
        if (subscriptionId) {
          try {
            await this.rpc.request("subscription/unsubscribe", { subscriptionId });
          } catch {
            // ignore
          }
          this.watchedSessionSubs.delete(sessionId);
        }
      },
    };
  }

  /** Sync a single AuthStorage credential into Native `credential/set`. */
  async setCredentialFromAuth(provider: string, credential: AuthCredentialLike): Promise<unknown> {
    if (this.providerLogout.isLoggedOut(provider)) return;
    const params = credentialSetParamsFromAuth(provider, credential);
    return this.rpc.request("credential/set", params);
  }

  /** Block dispatch before either local or Native credential persistence can fail. */
  providerLogoutStarted(provider: string): void {
    this.authStateGeneration += 1;
    this.providerLogout.logout(provider);
    this.explicitLoginModels.clear(provider);
    if (this.selectedModel?.provider === provider && this.sessionId) this.clearedModelSessions.add(this.sessionId);
  }

  /** Explicit logout is fail-closed even when a server deletion fails. */
  async logoutProvider(provider: string, pendingWrites: Promise<void> = Promise.resolve()): Promise<void> {
    this.providerLogoutStarted(provider);
    const previous = this.providerLogouts.get(provider);
    const login = this.explicitProviderLogins.get(provider);
    const revoke = (async () => {
      await Promise.all([pendingWrites, previous, login].map(promise => Promise.resolve(promise).catch(() => {})));
      const listed = await this.listCredentials();
      // AuthStorage shares auth.json with Native and may already have removed
      // this key. Idempotent deletion is still required to invalidate live
      // routers that captured the credential before the file changed.
      const credentialIds = new Set([provider]);
      for (const entry of listed.credentials) {
        const credential = entry as { id?: string; provider?: string };
        if (credential.provider === provider && credential.id) credentialIds.add(credential.id);
      }
      for (const credentialId of credentialIds) await this.deleteCredential(credentialId);
    })();
    this.providerLogouts.set(provider, revoke);
    try { await revoke; } finally { if (this.providerLogouts.get(provider) === revoke) this.providerLogouts.delete(provider); }
  }

  /** Serialize explicit login against revocation, and never revive an older login. */
  async runExplicitProviderLogin(provider: string, login: (assertCurrent: () => void) => Promise<void>): Promise<void> {
    const generation = this.providerLogout.generation(provider);
    await this.providerLogouts.get(provider);
    if (generation !== this.providerLogout.generation(provider)) throw new Error("Login superseded by logout; sign in again.");
    const previous = this.explicitProviderLogins.get(provider);
    const assertCurrent = () => {
      if (generation !== this.providerLogout.generation(provider)) throw new Error("Login superseded by authentication change; sign in again.");
    };
    const operation = (async () => {
      await previous?.catch(() => {});
      assertCurrent();
      await login(assertCurrent);
    })();
    this.explicitProviderLogins.set(provider, operation);
    try {
      await operation;
      if (generation !== this.providerLogout.generation(provider)) throw new Error("Login superseded by logout; sign in again.");
      this.providerLoginCompleted(provider);
    } finally {
      if (this.explicitProviderLogins.get(provider) === operation) this.explicitProviderLogins.delete(provider);
    }
  }

  /** Explicit API-key login is allowed while automatic sync is blocked by logout. */
  async completeExplicitStoredLogin(provider: string, credential: AuthCredentialLike): Promise<void> {
    await this.rpc.request("credential/set", {
      ...credentialSetParamsFromAuth(provider, credential),
      configureConnection: true,
    });
  }

  /** Only an explicit successful login may undo a logout in this client. */
  providerLoginCompleted(provider: string): void { this.authStateGeneration += 1; this.providerLogout.login(provider); }

  /** Explicit user login, never invoked by startup sync or token refresh. */
  async completeExplicitOAuthLogin(provider: string, credential: AuthCredentialLike): Promise<void> {
    if (credential.type !== "oauth" || provider.startsWith("mcp:")) return;
    await this.rpc.request("credential/set", {
      ...credentialSetParamsFromAuth(provider, credential),
      configureConnection: true,
    });
    this.explicitLoginModels.clear(provider);
    const catalog = await this.getAvailableModels();
    const hasModels = catalog.some((model) => model.provider === provider && model.id !== "unknown");
    // Codex models are account-specific. One saved model must not prevent
    // rediscovery after restart or when signing in to a different account.
    if (provider === "openai-codex" || !hasModels) {
      try {
        await this.explicitLoginModels.discover(provider);
      } catch (error) {
        if (!hasModels) throw error;
      }
    }
  }

  async listCredentials(): Promise<{ credentials: unknown[] }> {
    return (await this.rpc.request("credential/list", {})) as { credentials: unknown[] };
  }

  async deleteCredential(credentialId: string): Promise<void> {
    const listed = await this.listCredentials();
    await this.rpc.request("credential/delete", { credentialId });
    const credential = listed.credentials.find((entry) => (entry as { id?: string }).id === credentialId) as { provider?: string } | undefined;
    if (credential?.provider) this.explicitLoginModels.clear(credential.provider);
  }

  /**
   * Push all stored AuthStorage credentials to the Native server.
   * Call after `/login` OAuth UI writes local auth.json.
   */
  async syncAuthStorage(authStorage: {
    list: () => string[];
    get: (provider: string) => AuthCredentialLike | undefined;
  }): Promise<void> {
    for (const provider of authStorage.list()) {
      if (provider.startsWith("mcp:")) continue;
      const credential = authStorage.get(provider);
      if (!credential) continue;
      try {
        await this.setCredentialFromAuth(provider, credential);
      } catch {
        // best-effort per provider
      }
    }
  }

  async readPermissionProfile() {
    await this.refreshPermissionProfile();
    return this.permissionProfile;
  }

  async updatePermissionProfile(profile: "default" | "autoReview" | "fullAccess") {
    await this.updateSessionMetadata({
      settings: { permissionProfile: profile },
    });
    this.permissionProfile = profile;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingReverse.clear();
    this.deferredReverseEmits = [];
    try {
      if (this.subscriptionId) {
        await this.rpc.request("subscription/unsubscribe", {
          subscriptionId: this.subscriptionId,
        });
      }
    } catch {
      // ignore
    }
    for (const [sessionId, subscriptionId] of this.watchedSessionSubs) {
      try {
        await this.rpc.request("subscription/unsubscribe", { subscriptionId });
      } catch {
        // ignore
      }
      this.watchedSessionSubs.delete(sessionId);
    }
    this.sessionWatchers.clear();
    this.watchedStreamStates.clear();
    this.subscriptionId = null;
    this.listeners.clear();
    this.rosterListeners.clear();
    this.resolveIdleWaiters();
  }

  /** Public RPC for Native roster / host helpers. */
  requestNative(method: string, params: unknown): Promise<unknown> {
    return this.rpc.request(method, params);
  }

  getSessionVersion(): number {
    return this.sessionVersion;
  }

  /** Subscribe to raw Native JSON-RPC notifications (Agents View roster). */
  onNativeNotification(handler: (method: string, params: unknown) => void): () => void {
    return this.rpc.onNotification(handler);
  }

  private syncActionsFromQueue(): void {
    const pendingAgentMessages = this.queueEntries.filter((entry) => entry.origin?.source === "agent").length;
    this.sessionActions = {
      queuedCount: this.queue.steering.length + this.queue.followUp.length,
      steering: [...this.queue.steering],
      followUps: [...this.queue.followUp],
      ...(pendingAgentMessages ? { pendingAgentMessages } : {}),
      ordered: this.queue.ordered,
    };
  }
}

function parseTurnRecovery(value: unknown): AgentConnectionTurnRecovery | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { turnId, revision, attempt, reason } = value as Partial<AgentConnectionTurnRecovery>;
  return typeof turnId === "string" && typeof revision === "number" &&
    typeof attempt === "number" && typeof reason === "string"
    ? { turnId, revision, attempt, reason } : undefined;
}

function unsupported(name: string): Error {
  return new Error(`unsupported in Devo Native adapter: ${name}`);
}

type ScheduleJobWire = {
  jobId: string;
  kind: "cron" | "heartbeat";
  status: "active" | "paused" | "stopped";
  sessionId: string;
  cwd?: string;
  schedule?: string;
  intervalMs?: number;
  prompt?: string;
  instruction?: string;
  deliveryMode?: "steer" | "followUp";
  label?: string;
  createdAt?: string;
  updatedAt?: string;
  nextRunAt?: string;
  lastRunAt?: string;
  runCount?: number;
};

function toAgentCronJob(job: ScheduleJobWire) {
  const status =
    job.status === "stopped"
      ? ("cancelled" as const)
      : job.status === "paused"
        ? ("paused" as const)
        : ("active" as const);
  const deliveryMode =
    job.deliveryMode === "followUp" ? ("follow_up" as const) : ("steer" as const);
  return {
    id: job.jobId,
    status,
    source: (job.kind === "heartbeat" ? "heartbeat" : "cron") as "cron" | "heartbeat",
    deliveryMode,
    activeSessionId: job.sessionId,
    sessionId: job.sessionId,
    sessionFile: "",
    cwd: job.cwd ?? "",
    label: job.label,
    prompt: job.prompt ?? job.instruction ?? "",
    schedule: {
      kind: (job.intervalMs != null ? "interval" : "cron") as "cron" | "interval",
      expression: job.schedule ?? (job.intervalMs != null ? `every ${job.intervalMs}ms` : ""),
      intervalMs: job.intervalMs,
    },
    createdAt: job.createdAt ?? new Date().toISOString(),
    updatedAt: job.updatedAt ?? new Date().toISOString(),
    nextRunAt: job.nextRunAt,
    lastRunAt: job.lastRunAt,
    runCount: job.runCount ?? 0,
  };
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return skillSelectorFirst(content)
    .map((c) => {
      if (!c || typeof c !== "object") return "";
      const part = c as { type?: string; text?: string; name?: string };
      if (part.type === "skill" && part.name) return `/skill:${part.name} `;
      return part.type === "text" || part.text != null ? String(part.text ?? "") : "";
    })
    .filter(Boolean)
    .join("");
}

export function normalizeAgentModel(model: Record<string, unknown> | null | undefined): AgentConnectionModel | null {
  if (!model || typeof model !== "object") return null;
  const explicitId = model.id ?? model.modelId ?? model.model_id;
  const rawId = String(explicitId ?? model.model ?? model.slug ?? "");
  if (!rawId) return null;
  // ModelInfo.provider is the wire API; prefer providerId for the vendor key.
  let normalizedProvider = String(model.providerId ?? model.provider_id ?? model.provider ?? "unknown");
  // Session snapshots can carry ModelBinding as provider=slug and model=slug.
  if (normalizedProvider.includes("/") && !looksLikeWireApi(normalizedProvider)) {
    normalizedProvider = normalizedProvider.slice(0, normalizedProvider.indexOf("/"));
  }
  if (normalizedProvider === "unknown" || looksLikeWireApi(normalizedProvider)) {
    const reference = typeof model.slug === "string" ? model.slug : rawId;
    const slash = reference.indexOf("/");
    if (slash >= 0) normalizedProvider = reference.slice(0, slash);
  }
  // Catalog IDs are opaque: publisher/model is an ID, not a provider/model reference.
  const prefix = `${normalizedProvider}/`;
  const normalizedId = explicitId == null && rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId;
  const input = Array.isArray(model.input)
    ? (model.input as string[])
    : modalitiesToInput(model.inputModalities ?? model.input_modalities);
  const capability = model.reasoningCapability ?? model.reasoning_capability;
  const capabilityLevels = Array.isArray((capability as { levels?: unknown } | null)?.levels)
    ? ((capability as { levels: unknown[] }).levels.map(String))
    : [];
  const thinkingLevelMap = coerceThinkingLevelMap(
    model.thinkingLevelMap ?? model.thinking_level_map,
  );
  const reasoning = Boolean(
    model.reasoning ??
      model.supportsReasoning ??
      (capabilityLevels.length > 0 || thinkingLevelMap != null),
  );
  // Match pi-ai getSupportedThinkingLevels: prefer server chip list, else map keys,
  // else capability levels as authored (never invent max↔xhigh renames).
  const availableThinkingLevels = Array.isArray(model.availableThinkingLevels)
    ? (model.availableThinkingLevels as string[])
    : Array.isArray(model.available_thinking_levels)
      ? (model.available_thinking_levels as string[])
      : thinkingLevelMap
        ? supportedThinkingLevelsFromMap(reasoning, thinkingLevelMap)
        : capabilityLevels.length > 0
          ? capabilityLevels
          : undefined;
  return {
    id: normalizedId,
    provider: normalizedProvider,
    name: String(model.name ?? model.displayName ?? model.display_name ?? normalizedId),
    api: (model.api as never) ?? "openai-completions",
    baseUrl: String(model.baseUrl ?? model.base_url ?? ""),
    reasoning,
    input: (input.length > 0 ? input : ["text"]) as never,
    cost: (model.cost as never) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: Number(model.contextWindow ?? model.context_window ?? 128000),
    maxTokens: Number(model.maxTokens ?? model.max_tokens ?? 8192),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(availableThinkingLevels && availableThinkingLevels.length > 0
      ? { availableThinkingLevels }
      : {}),
  } as AgentConnectionModel;
}

function findCatalogModel(
  catalog: AgentConnectionModel[],
  needle: { id?: string; provider?: string },
): AgentConnectionModel | undefined {
  const id = String(needle.id ?? "");
  const provider = String(needle.provider ?? "");
  if (!id) return undefined;
  return (
    catalog.find((m) => m.id === id && m.provider === provider) ??
    catalog.find((m) => m.id === id && (!provider || provider.includes("/") || provider === "unknown")) ??
    catalog.find((m) => m.id === id)
  );
}

function preferVendorProvider(current: string | undefined, catalogProvider: string): string {
  if (!current || current === "unknown" || current.includes("/") || looksLikeWireApi(current)) {
    return catalogProvider || current || "unknown";
  }
  return current;
}

const EXTENDED_THINKING_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

type ThinkingLevelMap = Record<string, string | null>;

function coerceThinkingLevelMap(value: unknown): ThinkingLevelMap | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: ThinkingLevelMap = {};
  for (const [key, mapped] of Object.entries(value as Record<string, unknown>)) {
    if (mapped === null) out[key] = null;
    else if (typeof mapped === "string") out[key] = mapped;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** pi-ai `getSupportedThinkingLevels` — UI chip names are map keys, not wire values. */
function supportedThinkingLevelsFromMap(
  reasoning: boolean,
  map: ThinkingLevelMap | undefined,
): ThinkingLevel[] {
  if (!reasoning) return ["off"];
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function thinkingLevelMapFromModel(
  model: AgentConnectionModel | null | undefined,
): ThinkingLevelMap | undefined {
  return coerceThinkingLevelMap(
    (model as { thinkingLevelMap?: unknown } | null | undefined)?.thinkingLevelMap,
  );
}

function thinkingLevelsFromModel(model: AgentConnectionModel | null | undefined): ThinkingLevel[] {
  const raw = (model as { availableThinkingLevels?: string[] } | null | undefined)?.availableThinkingLevels;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map(String) as ThinkingLevel[];
  }
  const map = thinkingLevelMapFromModel(model);
  if (map) {
    return supportedThinkingLevelsFromMap(Boolean(model?.reasoning), map);
  }
  return [];
}

/** Resolve a persisted/wire selection onto a UI chip (pi clamp + reverse map). */
function normalizeThinkingSelection(
  raw: string,
  levels: ThinkingLevel[],
  map?: ThinkingLevelMap,
): ThinkingLevel {
  const normalized =
    raw === "disabled" || raw === "none" ? "off" : raw.trim().toLowerCase();
  if (levels.length === 0) {
    return (EXTENDED_THINKING_LEVELS.includes(normalized as ThinkingLevel)
      ? normalized
      : "off") as ThinkingLevel;
  }
  if (levels.includes(normalized as ThinkingLevel)) {
    return normalized as ThinkingLevel;
  }
  if (map) {
    for (const level of levels) {
      if (map[level] === normalized) return level;
    }
  }
  return pickDefaultThinkingLevel(levels);
}

function pickDefaultThinkingLevel(levels: ThinkingLevel[]): ThinkingLevel {
  for (const preferred of ["medium", "high", "low", "xhigh", "max", "minimal", "off"] as ThinkingLevel[]) {
    if (levels.includes(preferred)) return preferred;
  }
  return levels[levels.length - 1] ?? "off";
}

function isOsTempExportPath(candidate: string): boolean {
  const tmpRoot = path.resolve(os.tmpdir());
  const resolved = path.resolve(candidate);
  return resolved === tmpRoot || resolved.startsWith(tmpRoot + path.sep);
}

function resolveExportPath(outputPath: string | undefined, cwd: string): string | undefined {
  if (!outputPath) return undefined;
  const resolved = path.resolve(cwd, outputPath);
  const relative = path.relative(path.resolve(cwd), resolved);
  const withinWorkspace = relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  // Vendored `/share` uses os.tmpdir(). Redirect only temporary paths outside
  // the session workspace; explicit exports inside a temporary workspace are
  // valid. The server remains authoritative for canonical-path authorization.
  if (isOsTempExportPath(resolved) && !withinWorkspace) return undefined;
  return resolved;
}

function looksLikeWireApi(value: string): boolean {
  return (
    value.includes("_") ||
    value === "openai-completions" ||
    value === "anthropic-messages" ||
    value.endsWith("messages") ||
    value.endsWith("completions")
  );
}

/** Server ACP permission option id → native approval-scope wire string. */
export function approvalScopeForOptionId(optionId: string): string {
  switch (optionId) {
    case "allow_session":
      return "session";
    case "allow_prefix_rule":
      return "commandPrefixPersist";
    case "allow_path_prefix":
      return "pathPrefix";
    case "allow_path_prefix_persist":
      return "pathPrefixPersist";
    case "allow_host":
      return "host";
    case "allow_host_persist":
      return "hostPersist";
    case "allow_once":
    case "reject_once":
    default:
      return "once";
  }
}

export function reverseRpcToExtensionUiRequest(requestId: string, method: string, params: unknown) {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  if (String(method).startsWith("approval/")) {
    // Native reverse requests carry the flat Approval item, whose summary
    // field is `actionSummary`; ACP-shaped params use `summary`/`command`.
    const summary =
      p.actionSummary ??
      p.summary ??
      p.reason ??
      p.command ??
      p.path ??
      p.toolName ??
      p.tool_name ??
      "";
    const detail = typeof summary === "string" && summary ? `\n${summary}` : "";
    const kind = String(method).replace(/^approval\//, "");
    const approvalIdRaw = p.approvalId ?? p.approval_id;
    const approvalId = typeof approvalIdRaw === "string" && approvalIdRaw ? approvalIdRaw : undefined;
    // Offer the server-provided scope choices (once / session / pathPrefix /
    // host / prefix-rule / deny) when present; fall back to a binary confirm.
    const optionRecords = Array.isArray(p.options)
      ? (p.options as Array<Record<string, unknown>>)
      : [];
    if (optionRecords.length > 0) {
      const labels = optionRecords
        .map((option) => (typeof option.name === "string" ? option.name : ""))
        .filter((label) => label.length > 0);
      if (labels.length > 0) {
        return {
          id: requestId,
          method: "select",
          approvalId,
          payload: {
            title: `Approve ${kind}?${detail}`,
            options: labels,
          },
        };
      }
    }
    return {
      id: requestId,
      method: "confirm",
      approvalId,
      payload: {
        title: "Approval required",
        message: `Approve ${kind}?${detail}`,
      },
    };
  }
  if (method === "userInput/request") {
    const requestIdRaw = p.requestId ?? p.request_id;
    return {
      id: requestId,
      method: "user_input",
      userInputRequestId: typeof requestIdRaw === "string" ? requestIdRaw : undefined,
      payload: { questions: p.questions },
    };
  }
  return {
    id: requestId,
    method: "notify",
    payload: { message: `Unhandled host request: ${method}` },
  };
}
