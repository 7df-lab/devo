import { resolveUserInputQuestions } from "./user-input-questions.js";
import { hydrateQueuedTextEvent } from "./transcript-hydration.js";
import { ActivityMonitor, type ActivitySnapshot } from "./activity-monitor.js";
import { ShellActivityPanel } from "./components/shell-activity-panel.js";
import type { ActivityLoadState } from "./components/subagent-summary-line.js";
import type { AgentConnectionShellTask } from "../agent-connection/types.js";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type ImageContent,
	type Message,
	type Model,
	type ServiceTier,
	supportsFastMode,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { BUILTIN_MCP_CATALOG } from "@earendil-works/pi-ai/mcp";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	SlashCommand,
} from "@earendil-works/pi-tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	FULLSCREEN_MIN_TRANSCRIPT_ROWS,
	Loader,
	type LoaderIndicatorOptions,
	Markdown,
	matchesKey,
	ProcessTerminal,
	Spacer,
	setKeybindings,
	Text,
	TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { spawnSync } from "child_process";
import {
	buildDaemonUpdateRestartReport,
	launchDaemonUpdateRestartCoordinator,
	resolveDaemonUpdateRestartSocketPath,
} from "../../cli/daemon-update-restart.js";
import {
	type CliSubprocessLaunchSpec,
	createCliSubprocessLaunchSpec,
	createUpdatedCliSubprocessLaunchSpec,
} from "../../cli/subprocess-launch.js";
import {
	APP_NAME,
	APP_TITLE,
	getAgentDir,
	getAgentTracesLogPath,
	getDebugLogPath,
	getShareViewerUrl,
	SELF_UPDATE_INTERACTIVE_CHILD_ENV,
	SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE,
	VERSION,
} from "../../config.js";
import {
	AGENT_MESSAGE_RECEIVED_PREVIEW_LABEL,
	isAgentSessionMessage,
	isHostFollowUpMessage,
	startsAgentRun,
} from "../../core/agent-messages.js";
import {
	type AgentTracePreviewResult,
	type AgentTraceUploadAllResult,
	type AgentTraceUploadResult,
	getPrimeAgentTraceCredential,
	previewAgentTraceFile,
	uploadAgentTraceFile,
	uploadAllAgentTraces,
} from "../../core/agent-traces.js";
import { isNoModelsAvailableMessage } from "../../core/auth-guidance.js";
import {
	type AgentCronJob,
	type AgentScheduledManagementAction,
	DEFAULT_SCHEDULED_DELIVERY_MODE,
} from "../../core/cron-jobs.js";
import { DEFAULT_THINKING_LEVEL } from "../../core/defaults.js";
import type {
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
} from "../../core/extensions/index.js";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../core/footer-data-provider.js";
import { GoalElapsedClock } from "../../core/goal-elapsed-clock.js";
import { emptyGoalState, formatGoalUsage, GOAL_CONTEXT_PREVIEW_LABEL, type GoalState } from "../../core/goals.js";
import type { KernelSentAgentMessage } from "../../core/kernel/index.js";
import { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.js";
import { runMcpManagementCommand } from "../../core/mcp/mcp-command.js";
import {
	ASYNC_BASH_COMPLETION_PREVIEW_LABEL,
	bashOutputToText,
	COMPACTION_OUTCOME_CUSTOM_TYPE,
	type CustomMessage,
	createScheduledPromptMessage,
	SCHEDULED_PROMPT_PREVIEW_LABEL,
	isCompactionOutcomeMessage,
	isRefinementOutcomeMessage,
	isSessionSlashCommandMessage,
	isSessionSlashCommandResultMessage,
	REFINEMENT_OUTCOME_CUSTOM_TYPE,
	SESSION_SLASH_COMMAND_CUSTOM_TYPE,
	SESSION_SLASH_COMMAND_RESULT_CUSTOM_TYPE,
} from "../../core/messages.js";
import { findExactModelReferenceMatch } from "../../core/model-resolver.js";
import { parseNewSessionCommand } from "../../core/new-session-command.js";
import { PRIME_INFERENCE_PROVIDER_ID, resolvePrimeAgentTracesBaseUrl } from "../../core/prime-inference-auth.js";
import { resolvePrimeInferencePostLoginModelAction } from "../../core/prime-inference-model-selection.js";
import { parseCommandArgs } from "../../core/prompt-templates.js";
import { formatMissingSessionCwdPrompt, MissingSessionCwdError } from "../../core/session-cwd.js";
import { SessionImportFileNotFoundError } from "../../core/session-import-errors.js";
import { resolveSessionPath, SessionSelectorError, SessionSelectorNotFoundError } from "../../core/session-resolver.js";
import type { ConversationDetailSetting } from "../../core/settings-manager.js";
import { measureAsync, printTimings, resetTimings } from "../../core/timings.js";
import { parseSkillBlock } from "../../core/skill-blocks.js";
import {
	BUILTIN_SLASH_COMMANDS,
	builtinSlashCommandTakesArgument,
	isBuiltinSlashCommandName,
	parseSlashCommand,
	PERMISSIONS_COMMAND_ENABLED,
	resolveBuiltinSlashCommandName,
} from "../../core/slash-commands.js";
import {
	captureAgentCommandUsed,
	captureOnboardingCompleted,
	type TelemetryOnboardingOutcome,
} from "../../core/telemetry.js";
import { type TruncationResult, truncateTail } from "../../core/tools/truncate.js";
import { spawnHidden, spawnSyncHidden } from "../../utils/child-process.js";
import { copyToClipboard } from "../../utils/clipboard.js";
import { readClipboardImage } from "../../utils/clipboard-image.js";
import { parseGitUrl } from "../../utils/git.js";
import { resizeImage } from "../../utils/image-resize.js";
import { getCwdRelativePath } from "../../utils/paths.js";
import { killTrackedDetachedChildren } from "../../utils/shell.js";
import { formatMissingRipgrepMessage, getInteractiveTool } from "../../utils/tools-manager.js";
import { checkForNewPiVersion } from "../../utils/version-check.js";
import type {
	AgentConnection,
	AgentConnectionEvent,
	AgentConnectionExtensionUiRequest,
	AgentConnectionExtensionUiResponse,
	AgentConnectionScheduledTask,
	AgentConnectionModel,
	AgentConnectionModelCatalog,
	AgentConnectionQueuedMessageMutationStatus,
	AgentConnectionQueueState,
	AgentConnectionResourceDiagnostic,
	AgentConnectionResourceSnapshot,
	AgentConnectionRlmChildAgentSnapshot,
	AgentConnectionSessionContext,
	AgentConnectionSessionEvent,
	AgentConnectionSessionTreeNode,
	AgentConnectionSideQuestionEvent,
	AgentConnectionSlashCommand,
	AgentConnectionSnapshot,
	AgentConnectionSourceInfo,
	AgentConnectionState,
	AgentConnectionToolDefinition,
} from "../agent-connection/index.js";
import { AgentConnectionPromptAdmissionError } from "../agent-connection/index.js";
import type { SessionSummary } from "../daemon/daemon-session-list.js";
import { getModelArgumentCompletions } from "../model-autocomplete.js";
import {
	checkForPackageUpdates,
	checkTmuxKeyboardSetup,
	formatPackageUpdateNotice,
	formatUpdateAvailableNotice,
} from "../shared/startup-notices.js";
import { AGENT_ACTIVITY_LABELS, AgentActivityTracker, formatTokenCount } from "./agent-activity.js";
import { type AuthenticationResult, getAnthropicSubscriptionAuthWarning, ProviderAuthFlows } from "./auth-flows.js";
import { AgentMessageComponent } from "./components/agent-message.js";
import { ArminComponent } from "./components/armin.js";
import { AssistantMessageComponent } from "./components/assistant-message.js";
import { BashExecutionComponent } from "./components/bash-execution.js";
import { BorderedLoader } from "./components/bordered-loader.js";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.js";
import { type FullPaneOverlayOptions, showFullPaneOverlay } from "./components/centered-overlay.js";
import {
	CompactionOutcomeMessageComponent,
	MalformedCompactionOutcomeMessageComponent,
} from "./components/compaction-outcome-message.js";
import { createCompactionSummaryCell, createNativeHostNotificationCell } from "./components/compact-transcript-cell.js";
import { ConfigurationMenuComponent, type ConfigurationMenuTab } from "./components/configuration-menu.js";
import { formatContextTree } from "./components/context-tree-format.js";
import {
	createConversationSpacing,
	createShellCompletionComponent,
} from "./components/conversation-components.js";
import { ConversationContainer } from "./components/conversation-container.js";
import { attachTranscriptPager } from "./transcript-pager.js";
import { CountdownTimer } from "./components/countdown-timer.js";
import { CustomEditor } from "./components/custom-editor.js";
import type { OpeningSessionEditor } from "./components/opening-session-editor.js";
import { FollowUpSuggestion } from "./follow-up-suggestion.js";
import { CustomMessageComponent } from "./components/custom-message.js";
import { DaxnutsComponent } from "./components/daxnuts.js";
import { DynamicBorder } from "./components/dynamic-border.js";
import { EarendilAnnouncementComponent } from "./components/earendil-announcement.js";
import { ExtensionDialogQueue } from "./components/extension-dialog-queue.js";
import { ExtensionEditorComponent } from "./components/extension-editor.js";
import { ExtensionInputComponent } from "./components/extension-input.js";
import { ExtensionSelectorComponent } from "./components/extension-selector.js";
import { FooterComponent } from "./components/footer.js";
import { type ScheduledManagerActionState, ScheduledManagerComponent } from "./components/scheduled-manager.js";
import { InjectedPromptMessageComponent, isInjectedPromptMessage } from "./components/injected-prompt-message.js";
import {
	formatConversationDetailStatus,
	formatKeyText,
	keyHint,
	keyText,
	rawKeyHint,
} from "./components/keybinding-hints.js";
import { createMermaidMarkdownTransform } from "./components/mermaid.js";
import type { AuthSelectorProvider } from "./components/oauth-selector.js";
import { PromptContextLine } from "./components/prompt-context-line.js";
import { styleArgumentTokens } from "./components/prompt-highlight.js";
import {
	MalformedRefinementOutcomeMessageComponent,
	RefinementOutcomeMessageComponent,
} from "./components/refinement-outcome-message.js";
import { SettingsSelectorComponent } from "./components/settings-selector.js";
import { SideQuestionComponent } from "./components/side-question.js";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.js";
import { SystemPromptComponent } from "./components/system-prompt.js";
import {
	isLeadingSlashCommand,
	SlashCommandMessageComponent,
	styleSlashCommandText,
} from "./components/slash-command-message.js";
import { SlashCommandResultMessageComponent } from "./components/slash-command-result-message.js";
import {
	countRosterSubagentStatuses,
	countSubtreeSubagentStatuses,
	SubagentSummaryLine,
} from "./components/subagent-summary-line.js";
import {
	PERMISSION_PROFILES,
	PermissionSelectorComponent,
	type PermissionProfile,
} from "./components/permission-selector.js";
import { ThinkingSelectorComponent } from "./components/thinking-selector.js";
import { WebSearchSelectorComponent } from "./components/web-search-selector.js";
import { ThemeSelectorComponent } from "./components/theme-selector.js";
import {
	selectLatestToolExpandHint,
	ToolExecutionComponent,
	type ToolExecutionDefinition,
} from "./components/tool-execution.js";
import { TreeSelectorComponent } from "./components/tree-selector.js";
import { UserMessageComponent } from "./components/user-message.js";
import { UserMessageSelectorComponent } from "./components/user-message-selector.js";
import { scopeScheduledTasksToSession } from "./scheduled-scope.js";
import {
	collectMarkedImages,
	evictImagesToBudget,
	formatImageMarker,
	imageMarkerIds,
	remapImageMarkers,
} from "./image-markers.js";
import type {
	InteractiveModeLocalSessionHost,
	InteractiveModeLocalToolRendererDefinition,
	InteractiveModeUiServices,
} from "./interactive-mode-services.js";
import {
	isOnboardingModelReady,
	type OnboardingStartupState,
	shouldRunDefaultProviderLoginFallback,
	shouldRunOnboarding,
} from "./onboarding.js";
import type { ClientPromptStashStore, PromptStash, PromptStashState } from "./prompt-stash-state.js";
import { QueueSelection, type QueueSelectionItem } from "./queue-selection.js";
import { formatResumeHint } from "./resume-hint.js";
import {
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getMarkdownTheme,
	getThemeByName,
	initTheme,
	onThemeChange,
	setRegisteredThemes,
	setTheme,
	setThemeInstance,
	stopThemeWatcher,
	Theme,
	type ThemeColor,
	theme,
} from "./theme/theme.js";
import { setWorkingPulseFrame, WORKING_ICON_INTERVAL_MS } from "./theme/working-icon.js";

import { ExpandableText, isExpandable, hasEditDiffsExpansion } from "./expandable-text.js";
export { ExpandableText } from "./expandable-text.js";
export { formatQueuedMessagePreview, styleQueuedMessagePreview } from "./queued-preview.js";
import { QueuedMessagesPreview, queueDeliveryLabel } from "./queued-preview.js";

interface PendingToolCallRenderInput {
	id: string;
	name: string;
	arguments: ToolCall["arguments"];
}

const SCHEDULED_LEGACY_PROMPT_MIN_TOLERANCE_MS = 15_000;
const SCHEDULED_LEGACY_PROMPT_MAX_TOLERANCE_MS = 120_000;
const MODEL_CATALOG_REFRESH_TTL_MS = 60_000;

export {
	BrandSplashHeader,
	type BrandSplashHeaderOptions,
	type BrandSplashMetadataLine,
	formatSplashCwd,
	truncatePathMiddle,
} from "./brand-splash-header.js";
import {
	BrandSplashHeader,
	type BrandSplashHeaderOptions,
	formatSplashCwd,
	truncatePathMiddle,
} from "./brand-splash-header.js";
import { mergeSubagentSnapshot } from "./brand-splash-header.js";

type StartupPromptBarrierOutcome = "admitted" | "retained" | "lifecycle-cancelled";

type GoalAnnouncementSnapshot = {
	goalId?: string;
	status: GoalState["status"];
	objective?: string;
	lastReason?: string;
	lastError?: string;
};

type ModelFallbackWarningAction = "show" | "suppress";

const THINKING_LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Very deep reasoning",
	max: "Maximum reasoning",
};

const SCHEDULED_ARGUMENT_COMPLETIONS: AutocompleteItem[] = [
	{
		value: "every ",
		label: "every <duration> <instruction>",
		description: "Set an interval, then add an instruction: /schedule every 5m Check build progress",
	},
	{
		value: "--steer ",
		label: "--steer <instruction>",
		description: "Deliver at the next model boundary without interrupting the response (default)",
	},
	{
		value: "--follow-up ",
		label: "--follow-up <instruction>",
		description: "Deliver as a follow-up after the current turn finishes",
	},
];

const TRACES_ARGUMENT_COMPLETIONS: AutocompleteItem[] = [
	{ value: "status", label: "status", description: "Show trace sharing status" },
	{ value: "on", label: "on", description: "Enable automatic trace uploads" },
	{ value: "off", label: "off", description: "Disable automatic trace uploads" },
	{ value: "preview", label: "preview", description: "Preview the current session trace" },
	{ value: "upload", label: "upload", description: "Alias of upload-current" },
	{ value: "upload-current", label: "upload-current", description: "Upload the current session trace" },
	{ value: "upload-all", label: "upload-all", description: "Upload all persisted traces" },
	{ value: "login", label: "login", description: "Configure an API key for trace uploads" },
];

const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);

// Cap on retained pasted-image bytes (base64). Images are resized below the
// inline limit before storing, so this holds many recent pastes; the oldest are
// evicted past the cap to keep a long session bounded.
const MAX_PASTED_IMAGE_BYTES = 64 * 1024 * 1024;
const INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT = 400;

function initialRenderMessages(messages: AgentMessage[]): AgentMessage[] {
	if (messages.length <= INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT) {
		return messages;
	}
	const toolCallMessages = new Map<string, { index: number; message: Extract<AgentMessage, { role: "assistant" }> }>();
	for (const [index, message] of messages.entries()) {
		if (message.role !== "assistant") {
			continue;
		}
		for (const content of message.content) {
			if (content.type === "toolCall") {
				toolCallMessages.set(content.id, { index, message });
			}
		}
	}

	const initialStartIndex = messages.length - INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT;
	for (let startIndex = initialStartIndex; startIndex < messages.length; startIndex++) {
		const visibleMessages = messages.slice(startIndex);
		const visibleToolCallIds = new Set<string>();
		for (const message of visibleMessages) {
			if (message.role !== "assistant") {
				continue;
			}
			for (const content of message.content) {
				if (content.type === "toolCall") {
					visibleToolCallIds.add(content.id);
				}
			}
		}

		const requiredToolCallIdsByMessage = new Map<
			number,
			{ message: Extract<AgentMessage, { role: "assistant" }>; toolCallIds: Set<string> }
		>();
		for (const message of visibleMessages) {
			if (message.role !== "toolResult" || visibleToolCallIds.has(message.toolCallId)) {
				continue;
			}
			const toolCallMessage = toolCallMessages.get(message.toolCallId);
			if (!toolCallMessage || toolCallMessage.index >= startIndex) {
				continue;
			}
			const requiredMessage = requiredToolCallIdsByMessage.get(toolCallMessage.index) ?? {
				message: toolCallMessage.message,
				toolCallIds: new Set<string>(),
			};
			requiredMessage.toolCallIds.add(message.toolCallId);
			requiredToolCallIdsByMessage.set(toolCallMessage.index, requiredMessage);
		}

		if (visibleMessages.length + requiredToolCallIdsByMessage.size > INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT) {
			continue;
		}

		const requiredToolCallMessages = [...requiredToolCallIdsByMessage.entries()]
			.sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
			.map(([, { message, toolCallIds }]) => ({
				...message,
				content: message.content.filter((content) => content.type !== "toolCall" || toolCallIds.has(content.id)),
			}));
		return omitOrphanToolResults([...requiredToolCallMessages, ...visibleMessages]);
	}

	return [];
}

function omitOrphanToolResults(messages: AgentMessage[]): AgentMessage[] {
	const renderedToolCallIds = new Set<string>();
	const renderableMessages: AgentMessage[] = [];
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const content of message.content) {
				if (content.type === "toolCall") {
					renderedToolCallIds.add(content.id);
				}
			}
			renderableMessages.push(message);
		} else if (message.role === "toolResult") {
			if (renderedToolCallIds.has(message.toolCallId)) {
				renderableMessages.push(message);
			}
		} else {
			renderableMessages.push(message);
		}
	}
	return renderableMessages;
}

function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

function getPayloadString(payload: Record<string, unknown>, key: string): string | undefined {
	const value = payload[key];
	return typeof value === "string" ? value : undefined;
}

function getPayloadNumber(payload: Record<string, unknown>, key: string): number | undefined {
	const value = payload[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function getPayloadBoolean(payload: Record<string, unknown>, key: string): boolean | undefined {
	const value = payload[key];
	return typeof value === "boolean" ? value : undefined;
}

function getPayloadStringArray(payload: Record<string, unknown>, key: string): string[] | undefined {
	const value = payload[key];
	if (value === undefined) {
		return undefined;
	}
	return Array.isArray(value) && value.every((item): item is string => typeof item === "string") ? value : undefined;
}

function getPayloadNotifyType(payload: Record<string, unknown>, key: string): "info" | "warning" | "error" | undefined {
	const value = payload[key];
	return value === "info" || value === "warning" || value === "error" ? value : undefined;
}

function getPayloadWidgetPlacement(
	payload: Record<string, unknown>,
	key: string,
): "aboveEditor" | "belowEditor" | undefined {
	const value = payload[key];
	return value === "aboveEditor" || value === "belowEditor" ? value : undefined;
}

function getPayloadWorkingIndicatorOptions(
	payload: Record<string, unknown>,
	key: string,
): LoaderIndicatorOptions | undefined {
	const value = payload[key];
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const optionsPayload = value as Record<string, unknown>;
	const frames = getPayloadStringArray(optionsPayload, "frames");
	const intervalMs = getPayloadNumber(optionsPayload, "intervalMs");
	return {
		...(frames === undefined ? {} : { frames }),
		...(intervalMs === undefined ? {} : { intervalMs }),
	};
}

export {
	buildUpdateChildArgs,
	buildUpdateRelaunchArgs,
	resolveInteractiveUpdateDaemonSocketPath,
	tryExecUpdateRelaunch,
	updateArgsIncludeSelf,
} from "./interactive-update.js";
import {
	buildUpdateChildArgs,
	buildUpdateRelaunchArgs,
	resolveInteractiveUpdateDaemonSocketPath,
	tryExecUpdateRelaunch,
	updateArgsIncludeSelf,
} from "./interactive-update.js";

export interface InteractiveInitialPrompt {
	text: string;
	images?: ImageContent[];
}

export interface InteractiveModeOptions {
	/** Providers that were migrated to auth.json (shows warning) */
	migratedProviders?: string[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** One-off warning shown on startup. */
	startupNotice?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Additional text-only messages to send after the initial message. */
	initialMessages?: string[];
	/** Additional image-bearing prompts to send after the initial messages. */
	initialPrompts?: InteractiveInitialPrompt[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
	/** Run the configuration flow even if it was shown before or a model is already configured. */
	forceOnboarding?: boolean;
	/** Return after the configuration flow instead of opening chat; the host owns connection disposal. */
	exitAfterOnboarding?: boolean;
	/** Agent execution boundary. InteractiveMode never talks directly to AgentSession for core execution. */
	agentConnection: AgentConnection;
	/** Exact daemon socket to preserve across an interactive self-update restart. */
	daemonSocketPath?: string;
	/**
	 * Local-only host for in-process extension binding and callback-bearing session operations.
	 * This must remain optional adapter glue, not a generic execution dependency.
	 */
	localSessionHost?: InteractiveModeLocalSessionHost;
	/** Bind extension handlers in the local session host. Disabled for daemon/gateway-backed clients. */
	bindLocalSessionExtensions?: boolean;
	/** UI-local services used for settings, auth, resources, and rendering. Defaults to services from localSessionHost. */
	uiServices?: InteractiveModeUiServices;
	/** Extra cleanup for externally-owned UI service hosts. Runs after the connection is disposed and before process exit. */
	onShutdown?: () => void | Promise<void>;
	/** Allow returning from a full session to the agents view without stopping the daemon-owned agent. */
	returnToAgentsView?: boolean;
	/**
	 * When handing off to the agents view, leave `agentConnection` open so a
	 * Native (non-daemon) host can switch sessions without reconnecting.
	 */
	preserveAgentConnectionOnHandoff?: boolean;
	/** Enter fullscreen regardless of the persisted fullscreen preference. */
	forceFullscreen?: boolean;
	/**
	 * The agents view already surfaced global startup notices (app/extension updates, tmux setup),
	 * so this session must not repeat them in its chat stream. Distinct from `returnToAgentsView`,
	 * which also covers direct daemon attaches where the agents view was never shown.
	 */
	agentsViewOwnsStartupNotices?: boolean;
	/** Persisted RLM depth supplied by the daemon SessionSummary. */
	sessionDepth?: number;
	/** Whether the unified daemon/catalog projection had any direct children. */
	sessionHasChildren?: boolean;
	/** Client-owned stash store shared across chat views in this TUI process. */
	promptStashStore?: ClientPromptStashStore;
	/** Initial stable session id used to scope prompt stash state. */
	promptStashSessionId?: string;
	/** Draft begun in Agents View while the connection was attaching. */
	opening?: { ui: TUI; editor: OpeningSessionEditor };
	/** Override splash logo/title metadata (e.g. Devo product branding). */
	brandSplash?: Pick<BrandSplashHeaderOptions, "logo" | "title" | "getProxy">;
	/** Display / update-check version label. Defaults to package VERSION. */
	version?: string;
	/** Terminal window title prefix. Defaults to APP_TITLE. */
	appTitle?: string;
	/**
	 * Provider ids omitted from /login and the providers configuration tab.
	 * Devo sets this to exclude hosted-provider branding from the login surface.
	 */
	excludedLoginProviderIds?: ReadonlyArray<string>;
	/** Host connection setup performed only after an explicit successful login. */
	getStoredProviderCredentials?(): Promise<Array<{ provider: string; kind?: string }>>;
	onProviderLogoutStarted?(providerId: string): void;
	onProviderLoggedOut?(providerId: string): Promise<void>;
	onProviderAuthenticated?(providerId: string, authType: "oauth" | "api_key", kind: "provider" | "service"): Promise<void>;
	/**
	 * Builtin slash command names the host serves itself. Excluded builtins are
	 * hidden from autocomplete and skipped by the local command dispatch, so they
	 * fall through to `agentConnection.prompt()` (e.g. Devo's `/traces`).
	 */
	excludedBuiltinCommands?: ReadonlyArray<string>;
}

export type InteractiveModeRunResult =
	| {
			type: "agents_view" | "scoped_agents_view";
			source: Pick<AgentConnectionState, "activeSessionId" | "sessionFile" | "sessionId" | "sessionName" | "cwd">;
	  }
	| {
			type: "onboarding";
			onboardingCompleted: boolean;
			/** Keeps the source contract for existing session-view hosts. */
			source: Pick<AgentConnectionState, "activeSessionId" | "sessionFile" | "sessionId" | "sessionName" | "cwd">;
	  };

export function formatAgentDepthLabel(depth: number | undefined, hasChildren: boolean): string | undefined {
	if (depth === undefined || (depth === 0 && !hasChildren)) return undefined;
	return `depth ${depth}`;
}

export class InteractiveMode {
	private static readonly EXIT_HINT_DURATION_MS = 2000;
	private static readonly ESCAPE_REPEAT_WINDOW_MS = 500;

	private uiServices: InteractiveModeUiServices;
	private agentConnection: AgentConnection;
	private localSessionHost: InteractiveModeLocalSessionHost | undefined;
	private bindLocalSessionExtensions: boolean;
	private ui: TUI;
	private chatContainer: Container;
	private shortcutGuideContainer: Container;
	private pendingMessagesContainer: Container;
	private statusContainer: Container;
	private queuedMessagesContainer: Container;
	private sideQuestionContainer: Container;
	private defaultEditor: CustomEditor;
	private editor: EditorComponent;
	private readonly promptStashStore: ClientPromptStashStore | undefined;
	private promptStashSessionId: string | undefined;
	private promptStashState: PromptStashState;
	private editorComponentFactory: EditorFactory | undefined;
	private autocompleteProvider: AutocompleteProvider | undefined;
	private autocompleteProviderWrappers: AutocompleteProviderFactory[] = [];
	private fdPath: string | undefined;
	private mainContainer: Container;
	private mainViewContainer: Container;
	// prompt bar (editor + footer slot) — the only thing pinned to the bottom in fullscreen
	private promptDock: Container;
	// wraps the active footer so custom-footer swaps reflect in both layouts
	private footerSlot: Container;
	private fullscreenEnabled = false;
	private editorContainer: Container;
	private footer: FooterComponent;
	private footerDataProvider: FooterDataProvider;
	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	private keybindings: KeybindingsManager;
	private version: string;
	private appTitle: string;
	private isInitialized = false;
	private onInputCallback?: (text: string | undefined) => void;
	private submittedInputBehavior: "steer" | "followUp" = "steer";
	private latestEditorPromptStash: PromptStash | undefined;
	private pendingSubmittedPromptStash: PromptStash | undefined;
	private inputSubmissionGeneration = 0;
	private clipboardPasteGeneration = 0;
	private inputSubmissionsPending = 0;
	private pendingPromptStashReleases: { sessionId: string; state: PromptStashState }[] = [];
	private readonly retainedSubmissionGenerations = new WeakMap<PromptStash, number>();
	private admitPendingStartupPrompts: (() => Promise<StartupPromptBarrierOutcome>) | undefined;
	private agentsViewRequest: "agents_view" | "scoped_agents_view" | undefined;
	private loadingAnimation: Loader | undefined = undefined;
	private workingMessage: string | undefined = undefined;
	private workingVisible = true;
	private workingIndicatorOptions: LoaderIndicatorOptions | undefined = undefined;
	private workingStartedAt: number | undefined = undefined;
	// Start of the in-flight run; survives loader teardown so the elapsed display doesn't reset on re-entry.
	private turnStartedAt: number | undefined = undefined;
	private workingTimer: NodeJS.Timeout | undefined = undefined;
	private pulseTimer: NodeJS.Timeout | undefined = undefined;
	private pulseFrame = 0;
	private readonly activityTracker = new AgentActivityTracker();
	// Refresh ordering: a stale failure must never clobber a newer success.
	private contextUsageRefresh = { generation: 0, lastSuccessGeneration: 0 };

	private ctrlCExitHintExpiresAt = 0;
	private ctrlCExitHintTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	private escapeRepeatAction: "tree" | "clear" | undefined;
	private escapeRepeatExpiresAt = 0;
	private escapeRepeatTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	private anthropicSubscriptionWarningShown = false;

	private lastStatusSpacer: Spacer | undefined = undefined;
	private lastStatusText: Text | undefined = undefined;
	private webFeedback?: { text: Text; timeout: ReturnType<typeof setTimeout> };
	private lastGoalAnnouncement: GoalAnnouncementSnapshot | undefined = undefined;
	private readonly goalElapsedClock = new GoalElapsedClock();
	private goalTrayTimer: NodeJS.Timeout | undefined = undefined;

	private streamingComponent: AssistantMessageComponent | undefined = undefined;
	private streamingMessage: AssistantMessage | undefined = undefined;
	private sideQuestionComponent: SideQuestionComponent | undefined;
	private sideQuestionEvent: AgentConnectionSideQuestionEvent | undefined;
	private sideQuestionTurns: AgentConnectionSideQuestionEvent[] = [];
	private activeSideQuestionId: string | undefined;
	// Set while a ! bash command runs inside the side conversation: its
	// BashExecutionComponent renders inside the pane instead of the main chat.
	// bash_* events broadcast to every attached client, so runs correlate by
	// runId — the runId we generate here is echoed on our run's events.
	private sideQuestionBash: { runId: string; input: string; seedTranscript: boolean } | undefined;
	// The pane-mounted component of our own side run; bash_end seeds the side
	// transcript only when it ends this exact component.
	private sideQuestionBashComponent: BashExecutionComponent | undefined;
	// Holds the runId of a side bash abandoned at pane close: that run's
	// remaining bash_* events are swallowed (until its bash_end) instead of
	// leaking into the main transcript.
	private sideQuestionBashDiscarded: string | undefined;

	// User bash execution tracking (! / !! prefix), driven by bash_* session events
	private activeBashComponent: BashExecutionComponent | undefined = undefined;
	private pendingBashComponents: BashExecutionComponent[] = [];

	// Serializes session event handling; see subscribeToAgent
	private restoredStreamingItems = new Set<string>();
	private transcriptTurns: NonNullable<AgentConnectionSnapshot["transcriptTurns"]> = {};
	private streamingBirthPrefixes: NonNullable<AgentConnectionSnapshot["streamingPrefixes"]> = {};
	private completedTranscriptItems: Record<string, number> = {};
	private sessionEventQueue: Promise<void> = Promise.resolve();
	private sessionEventGeneration = 0;
	private treeNavigationRenderGeneration = 0;
	private fastModeToggleQueue: Promise<void> = Promise.resolve();

	private pendingTools = new Map<string, ToolExecutionComponent>();
	private ipythonToolComponents = new Map<string, ToolExecutionComponent>();
	private lateIpythonSentAgentMessages = new Map<string, KernelSentAgentMessage[]>();
	private pendingToolCreations = new Set<string>();
	private startedToolCalls = new Set<string>();
	private pendingToolGeneration = 0;
	private toolDefinitionCache = new Map<string, ToolExecutionDefinition | undefined>();

	// One summary line below the editor, backed by the existing child-status stream.
	private subagentSummaryLine: SubagentSummaryLine;
	private activityMonitor: ActivityMonitor;
	private activityStopped = false;
	private activityInvalidated = false;
	private scheduledActivityState: ActivityLoadState = "loading";
	private scheduledMutationRevision = 0;
	private shellActivityHandle: OverlayHandle | undefined;
	private shellActivity: ActivitySnapshot<AgentConnectionShellTask> = { status: "loading" };
	private subagentSnapshots = new Map<string, AgentConnectionRlmChildAgentSnapshot>();
	private rlmNodeId: string | undefined;
	private rosterBar: { summaries(): SessionSummary[]; dispose(): Promise<void> } | undefined;

	private conversationDetail: ConversationDetailSetting = "collapsed";

	private get toolOutputExpanded(): boolean {
		return this.conversationDetail === "expanded";
	}

	private get editDiffsExpanded(): boolean {
		return this.conversationDetail !== "collapsed";
	}

	private get hideThinkingBlock(): boolean {
		return this.conversationDetail === "collapsed";
	}

	private readonly mermaidMarkdownTransform = createMermaidMarkdownTransform({
		getMode: () => this.settingsManager.getMermaidRenderingMode(),
		theme,
	});

	private skillCommands = new Map<string, string>();
	private connectionCommands: AgentConnectionSlashCommand[] = [];
	/** Lazily built lookup for `excludedBuiltinCommands` (host-owned builtins). */
	private excludedBuiltinCommandNames?: Set<string>;
	private connectionModelCatalog: AgentConnectionModel[] = [];
	private connectionConfiguredProviders = new Set<string>();
	private connectionModelsFetchedAt = 0;
	// A local snapshot does not mean the public directory has been checked yet.
	private modelPickerCatalogCheckedAt?: number;
	private modelPickerRefreshFailed = false;
	private connectionModelsRefreshVersion = 0;
	private connectionModelsRefreshInFlight: { version: number; remote: boolean; promise: Promise<AgentConnectionModel[]> } | undefined;
	private closeConfigurationMenu: (() => void) | undefined;
	private configurationModelSelection: Promise<void> | undefined;
	private connectionState: AgentConnectionState | undefined;
	private connectionResourceSnapshot: AgentConnectionResourceSnapshot | undefined;
	private scheduledCatalog: AgentConnectionScheduledTask[] = [];
	private scheduledRefreshPromise: Promise<void> | undefined;
	private scheduledRefreshGeneration: number | undefined;
	private scheduledRefreshRequested = false;
	private scheduledManager: ScheduledManagerComponent | undefined;
	private readonly scheduledManagerActionState: ScheduledManagerActionState = {};
	private scheduledManagerHandle: OverlayHandle | undefined;
	private scheduledManagerRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	private scheduledManagerRefreshAt: number | undefined;

	// Registry of images pasted this session, keyed by the `[image #N]` marker
	// shown to the user. Insertion-ordered; the bytes persist (bounded by
	// MAX_PASTED_IMAGE_BYTES) so a marker resolves to its image whenever the text
	// reappears — on submit, undo, history recall, retry, or dequeue. A submission
	// attaches only the images whose markers are present in the sent text.
	private pastedImages = new Map<number, ImageContent>();
	private nextImageMarkerId = 1;

	private unsubscribe?: () => void;
	private readonly unsubscribeInvalidation: () => void;
	private signalCleanupHandlers: Array<() => void> = [];

	private autoCompactionLoader: Loader | undefined = undefined;
	private refineLoader: Loader | undefined = undefined;

	private retryLoader: Loader | undefined = undefined;
	private retryCountdown: CountdownTimer | undefined = undefined;
	private traceUploadAllAbortController: AbortController | undefined = undefined;

	private readonly queueSelection = new QueueSelection();
	private isApplyingQueueSelectionText = false;
	private queueMutationChain: Promise<void> = Promise.resolve();
	private pendingQueueEdit: symbol | undefined;
	private queueFeedback: string | undefined;
	private pendingQueueMove = false;

	private shutdownRequested = false;

	private extensionSelector: ExtensionSelectorComponent | undefined = undefined;
	/** Typed/pasted text received while the extension-selector dialog had
	 * focus; replayed into the composer when the dialog closes. */
	private pendingDialogInput = "";
	private extensionInput: ExtensionInputComponent | undefined = undefined;
	private extensionEditor: ExtensionEditorComponent | undefined = undefined;
	/** Serializes modal extension dialogs: they all render into the same
	 * editor container, so a second dialog presented while one is open would
	 * detach the first whose settle callbacks then never fire (its approval
	 * answer is never sent and the requesting turn hangs). */
	private extensionDialogQueue = new ExtensionDialogQueue();
	private extensionTerminalInputUnsubscribers = new Set<() => void>();
	private activeConnectionExtensionUiRequests = new Map<
		string,
		{ cancelLocal: () => void; approvalId?: string; userInputRequestId?: string }
	>();

	private extensionWidgetsAbove = new Map<string, Component & { dispose?(): void }>();
	private extensionWidgetsBelow = new Map<string, Component & { dispose?(): void }>();
	private widgetContainerAbove!: Container;
	private widgetContainerBelow!: Container;

	// One-line recap of the agent's recent work, rendered just above the editor.
	private recapContainer!: Container;
	private sessionRecap: string | undefined;

	private customFooter: (Component & { dispose?(): void }) | undefined = undefined;

	private headerContainer: Container;

	private builtInHeader: Component | undefined = undefined;

	private customHeader: (Component & { dispose?(): void }) | undefined = undefined;

	private getLocalSessionHost(): InteractiveModeLocalSessionHost {
		if (!this.localSessionHost) {
			throw new Error("Local session host is not available in connection-backed interactive mode");
		}
		return this.localSessionHost;
	}
	private get settingsManager() {
		return this.uiServices.settingsManager;
	}
	private get modelRegistry() {
		return this.uiServices.modelRegistry;
	}

	constructor(private options: InteractiveModeOptions) {
		const uiServices = options.uiServices ?? options.localSessionHost?.createUiServices();
		if (!uiServices) {
			throw new Error("InteractiveMode requires uiServices when no localSessionHost is supplied");
		}
		this.uiServices = uiServices;
		this.agentConnection = options.agentConnection;
		this.promptStashStore = options.promptStashStore;
		this.promptStashSessionId = options.promptStashSessionId;
		this.promptStashState =
			this.promptStashStore && this.promptStashSessionId
				? this.promptStashStore.forSession(this.promptStashSessionId)
				: {};
		this.hydratePromptStash();
		this.localSessionHost = options.localSessionHost;
		this.bindLocalSessionExtensions = options.bindLocalSessionExtensions ?? options.localSessionHost !== undefined;
		if (this.bindLocalSessionExtensions && !options.localSessionHost) {
			throw new Error("Local extension binding requires localSessionHost");
		}
		this.unsubscribeInvalidation = this.agentConnection.onBeforeSessionInvalidate(() => {
			this.activityInvalidated = true;
			this.scheduledMutationRevision += 1;
			this.activityMonitor?.stop();
			this.closeShellActivity();
			this.scheduledActivityState = "loading";
			this.shellActivity = { status: "loading" };
			this.subagentSummaryLine?.setShellState("loading");
			this.subagentSummaryLine?.setScheduledState("loading");
			this.resetExtensionUI();
			this.resetSideQuestion();
		});
		this.version = options.version ?? VERSION;
		this.appTitle = options.appTitle ?? APP_TITLE;
		this.ui = options.opening?.ui ?? new TUI(new ProcessTerminal(), this.settingsManager.getShowHardwareCursor());
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		this.ui.addInputListener((data) => {
			// Inline terminal scrollback does not report scroll position.
			if (this.ui.onScrollNearTop && !this.ui.isFullscreen() && !this.ui.hasOverlay() &&
				this.editorContainer.children[0] === this.defaultEditor && this.keybindings.matches(data, "tui.viewport.pageUp")) {
				this.ui.onScrollNearTop();
				return { consume: true };
			}
		});
		this.ui.onCopy = (text) => {
			void this.copyFullscreenSelection(text);
		};
		this.headerContainer = new Container();
		this.chatContainer = new ConversationContainer();
		this.shortcutGuideContainer = new Container();
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.queuedMessagesContainer = new Container();
		this.sideQuestionContainer = new Container();
		this.widgetContainerAbove = new Container();
		this.widgetContainerBelow = new Container();
		this.recapContainer = new Container();
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		options.opening?.editor.attachToChat(this.promptStashState);
		this.defaultEditor = options.opening?.editor ?? new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
			isArgumentCommand: builtinSlashCommandTakesArgument,
		});
		this.defaultEditor.getCompactRows = () => this.getCompactQueueEditorRows();
		this.editor = this.defaultEditor;
		this.mainContainer = new Container();
		this.mainViewContainer = new Container();
		this.promptDock = new Container();
		this.footerSlot = new Container();
		this.mainViewContainer.addChild(this.chatContainer);
		this.mainViewContainer.addChild(this.shortcutGuideContainer);
		this.mainViewContainer.addChild(this.pendingMessagesContainer);
		this.mainViewContainer.addChild(this.statusContainer);
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor as Component);
		this.subagentSummaryLine = new SubagentSummaryLine(
			() => this.getTrayLocationLabel(),
			() => this.getTrayContextLabel(),
			() => this.getTrayOverrideLabel({ includeQueueFeedback: true }),
			() => this.isInlinePickerOpen(),
			() => this.getTrayGoalLabel(),
		);
		this.subagentSummaryLine.getCompactLayout = () => this.getCompactQueueEditorRows() !== undefined;
		this.subagentSummaryLine.setOpenable(this.options.returnToAgentsView === true);
		this.subagentSummaryLine.onOpen = () => void this.openScopedAgentsView();
		this.subagentSummaryLine.onOpenScheduledTasks = () => void this.showScheduledManager();
		this.subagentSummaryLine.onOpenShells = () => this.showShellActivity();
		this.activityMonitor = new ActivityMonitor({
			getConnection: () => this.agentConnection,
			loadScheduledTasks: async () => {
				await this.refreshScheduledCatalog();
				return this.scheduledCatalog;
			},
			onScheduledTasks: (snapshot) => {
				this.scheduledActivityState = snapshot.status;
				this.subagentSummaryLine.setScheduledState(snapshot.status);
				if (snapshot.status === "ready") this.updateSubagentSummaryLine();
				this.ui.requestRender();
			},
			onShells: (snapshot) => {
				this.shellActivity = snapshot;
				this.subagentSummaryLine.setShellState(snapshot.status);
				if (snapshot.status === "ready") this.subagentSummaryLine.setShellCounts({
					total: snapshot.items.length,
					running: snapshot.items.filter((task) => task.state === "running").length,
				});
				this.ui.requestRender();
			},
		});
		this.subagentSummaryLine.onCancel = () => this.focusEditor();
		this.subagentSummaryLine.onChatAction = (data) => this.handleSubagentSummaryChatAction(data);
		this.footerDataProvider = new FooterDataProvider(this.uiServices.getInitialCwd());
		this.footer = new FooterComponent(this.footerDataProvider);
		this.footer.setAutoCompactEnabled(this.settingsManager.getCompactionEnabled());
		this.setGoalAnnouncementBaseline(emptyGoalState());

		setRegisteredThemes(this.uiServices.getThemes());
		initTheme(this.settingsManager.getTheme(), true);
	}

	private get promptStash(): PromptStash | undefined {
		return this.promptStashState.stash;
	}

	private set promptStash(stash: PromptStash | undefined) {
		this.promptStashState.stash = stash;
	}

	private hydratePromptStash(): void {
		for (const stash of [this.promptStash, ...(this.promptStashState?.queuedStashes ?? [])]) {
			if (!stash) continue;
			for (const [markerId, image] of stash.images ?? []) {
				this.pastedImages.set(markerId, image);
				this.nextImageMarkerId = Math.max(this.nextImageMarkerId, markerId + 1);
			}
			for (const markerId of imageMarkerIds(stash.text)) {
				this.nextImageMarkerId = Math.max(this.nextImageMarkerId, markerId + 1);
			}
		}
	}

	private bindPromptStashSession(sessionId: string): void {
		if (!this.promptStashStore || this.promptStashSessionId === sessionId) {
			return;
		}
		this.releasePromptStashSession();
		this.promptStashSessionId = sessionId;
		this.promptStashState = this.promptStashStore.forSession(sessionId);
		this.hydratePromptStash();
	}

	private releasePromptStashSession(): void {
		if (this.inputSubmissionsPending > 0) {
			// Capture the pair: a rebind may repoint the fields before the deferred
			// release fires, and repeated rebinds/teardowns each defer their own pair.
			if (
				this.promptStashSessionId &&
				!this.pendingPromptStashReleases.some((pending) => pending.sessionId === this.promptStashSessionId)
			) {
				this.pendingPromptStashReleases.push({
					sessionId: this.promptStashSessionId,
					state: this.promptStashState,
				});
			}
			return;
		}
		const pending = this.pendingPromptStashReleases;
		this.pendingPromptStashReleases = [];
		if (!this.promptStashStore) return;
		for (const release of pending) {
			this.promptStashStore.release(release.sessionId, release.state);
		}
		if (this.promptStashSessionId) {
			this.promptStashStore.release(this.promptStashSessionId, this.promptStashState);
		}
	}

	private completeDeferredPromptStashRelease(): void {
		const pending = this.pendingPromptStashReleases;
		if (pending.length === 0) return;
		this.pendingPromptStashReleases = [];
		if (!this.promptStashStore) return;
		for (const release of pending) {
			this.promptStashStore.release(release.sessionId, release.state);
		}
	}

	private getAutocompleteSourceTag(sourceInfo?: AgentConnectionSourceInfo): string | undefined {
		if (!sourceInfo) {
			return undefined;
		}

		const scopePrefix =
			sourceInfo.scope === "user" ? "user" : sourceInfo.scope === "project" ? "project" : "temporary";
		const source = sourceInfo.source.trim();

		if (source === "builtin") {
			return "builtin";
		}

		if (source === "auto" || source === "local" || source === "cli") {
			return scopePrefix;
		}

		if (source.startsWith("npm:")) {
			return `${scopePrefix}:${source}`;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			const ref = gitSource.ref ? `@${gitSource.ref}` : "";
			return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
		}

		return scopePrefix;
	}

	private getAutocompleteSourceLabel(sourceInfo?: AgentConnectionSourceInfo): string | undefined {
		const sourceTag = this.getAutocompleteSourceTag(sourceInfo);
		return sourceTag ? `#${sourceTag}` : undefined;
	}

	private getBuiltInCommandConflictDiagnostics(
		commands: readonly AgentConnectionSlashCommand[],
	): AgentConnectionResourceDiagnostic[] {
		return commands
			.filter((command) => command.source === "extension")
			.filter((command) => this.isEffectiveBuiltinSlashCommandName(command.registeredName ?? command.name))
			.map((command) => ({
				type: "warning" as const,
				message:
					command.name === (command.registeredName ?? command.name)
						? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
						: `Extension command '/${command.registeredName}' conflicts with built-in interactive command. Available as '/${command.name}'.`,
				path: command.sourceInfo.path,
			}));
	}

	private isRecognizedSlashCommand(name: string): boolean {
		return isBuiltinSlashCommandName(name) || this.connectionCommands.some((command) => command.name === name);
	}

	/**
	 * Whether `name` resolves to a builtin this host still serves locally.
	 * Excluded builtins stay recognized command names but are not executed or
	 * listed by InteractiveMode, so the host transport can serve them instead.
	 */
	private isEffectiveBuiltinSlashCommandName(name: string): boolean {
		return isBuiltinSlashCommandName(name) && !this.isExcludedBuiltinCommand(name);
	}

	private isExcludedBuiltinCommand(name: string): boolean {
		this.excludedBuiltinCommandNames ??= new Set(
			(this.options.excludedBuiltinCommands ?? []).map((entry) =>
				resolveBuiltinSlashCommandName(entry.startsWith("/") ? entry.slice(1) : entry),
			),
		);
		const canonical = resolveBuiltinSlashCommandName(name.startsWith("/") ? name.slice(1) : name);
		return this.excludedBuiltinCommandNames.has(canonical);
	}

	private createBaseAutocompleteProvider(): AutocompleteProvider {
		const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.filter(
			(command) => command.name !== "fast" || this.currentModelSupportsFastMode(),
		)
			.filter((command) => command.name !== "permissions" || PERMISSIONS_COMMAND_ENABLED)
			.filter((command) => !this.isExcludedBuiltinCommand(command.name))
			.map((command) => ({
				name: command.name,
				aliases: command.aliases,
				description: command.description,
				argumentHint: command.argumentHint,
				takesArgument: command.takesArgument === true,
			}));

		const modelCommand = slashCommands.find((command) => command.name === "model");
		if (modelCommand) {
			modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				getModelArgumentCompletions(prefix, this.getCachedModelCandidates());
		}

		const effortCommand = slashCommands.find((command) => command.name === "effort");
		if (effortCommand) {
			effortCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				this.getThinkingLevelCompletions(prefix);
			const levels = this.getAvailableThinkingLevels();
			if (levels.length > 0) {
				effortCommand.argumentHint = `[${levels.join("/")}]`;
			}
		}

		const permissionsCommand = slashCommands.find((command) => command.name === "permissions");
		if (permissionsCommand) {
			permissionsCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const term = prefix.trim().toLowerCase();
				const matches = term
					? PERMISSION_PROFILES.filter((profile) => profile.startsWith(term))
					: PERMISSION_PROFILES;
				return matches.map((profile) => ({
					value: profile,
					label: profile,
				}));
			};
		}

		const themeCommand = slashCommands.find((command) => command.name === "theme");
		if (themeCommand) {
			themeCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				this.getThemeCompletions(prefix);
		}

		const scheduledCommand = slashCommands.find((command) => command.name === "schedule");
		if (scheduledCommand) {
			scheduledCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				this.getScheduledArgumentCompletions(prefix);
		}

		const tracesCommand = slashCommands.find((command) => command.name === "traces");
		if (tracesCommand) {
			tracesCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				this.getTracesArgumentCompletions(prefix);
		}

		const connectionCommands = this.connectionCommands;
		const templateCommands: SlashCommand[] = connectionCommands
			.filter((cmd) => cmd.source === "prompt")
			.map((cmd) => ({
				name: cmd.name,
				description: cmd.description,
				sourceTag: this.getAutocompleteSourceLabel(cmd.sourceInfo),
				...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
			}));

		const extensionCommands: SlashCommand[] = connectionCommands
			.filter((cmd) => cmd.source === "extension")
			.filter((cmd) => !this.isEffectiveBuiltinSlashCommandName(cmd.name))
			.map((cmd) => ({
				name: cmd.name,
				description: cmd.description,
				sourceTag: this.getAutocompleteSourceLabel(cmd.sourceInfo),
				getArgumentCompletions: this.bindLocalSessionExtensions
					? this.getLocalSessionHost().getExtensionRunner().getCommand(cmd.name)?.getArgumentCompletions
					: undefined,
			}));

		this.skillCommands.clear();
		const skillCommandList: SlashCommand[] = [];
		if (this.settingsManager.getEnableSkillCommands()) {
			for (const skill of connectionCommands.filter((cmd) => cmd.source === "skill")) {
				if (skill.sourceInfo?.source === "builtin" && !this.settingsManager.getEnableBuiltinSkills()) continue;
				const commandName = skill.name;
				skillCommandList.push({
					name: commandName,
					description: skill.description,
					sourceTag: this.getAutocompleteSourceLabel(skill.sourceInfo),
				});
			}
		}

		return new CombinedAutocompleteProvider(
			[...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList],
			this.getCurrentCwd(),
			this.fdPath,
		);
	}

	private setupAutocompleteProvider(): void {
		let provider = this.createBaseAutocompleteProvider();
		for (const wrapProvider of this.autocompleteProviderWrappers) {
			provider = wrapProvider(provider);
		}

		this.autocompleteProvider = provider;
		this.defaultEditor.setAutocompleteProvider(provider);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAutocompleteProvider?.(provider);
		}
	}

	async init(): Promise<void> {
		if (this.isInitialized) return;
		resetTimings();

		this.registerSignalHandlers();

		this.ui.addChild(this.headerContainer);

		// Compact butterfly beside runtime metadata.
		// The model/cwd are read through live getters, so they fill in once the
		// connection state loads (rebindCurrentSession below). Onboarding, when
		// required, renders as a full-screen overlay on top of this header.
		if (this.options.verbose || !this.settingsManager.getQuietStartup()) {
			// Verbose: include the full keybinding cheatsheet below the header.
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);
			const verboseInstructions = this.options.verbose
				? [
						hint("app.clear", "to interrupt"),
						rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
						hint("app.input.clear", "to clear input"),
						hint("app.exit", "to exit (empty)"),
						hint("app.suspend", "to suspend"),
						keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
						rawKeyHint("/effort", "to set thinking level"),
						hint("app.model.select", "to select model"),
						hint("app.tools.expand", "to cycle conversation detail"),
						hint("app.subagents.focus", "to inspect subagents"),
						hint("app.editor.external", "for external editor"),
						hint("app.prompt.stash", "to stash prompt"),
						rawKeyHint("/", "for commands"),
						hint("app.message.followUp", "to queue as follow"),
						hint("app.message.navigateOlder", "to browse queued messages"),
						hint("app.clipboard.pasteImage", "to paste image"),
						rawKeyHint("drop files", "to attach"),
					].join("\n")
				: undefined;
			this.builtInHeader = new BrandSplashHeader(this.version, () => this.getCurrentCwd(), verboseInstructions, {
				topPadding: true,
				getModelId: () => this.getCurrentModelId(),
				...this.options.brandSplash,
			});
			this.headerContainer.addChild(this.builtInHeader);
			this.headerContainer.addChild(new Spacer(1));
		} else {
			// Quiet startup: skip the splash and surrounding padding entirely.
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}

		this.mainContainer.addChild(this.mainViewContainer);
		this.renderWidgets();
		this.mainContainer.addChild(this.widgetContainerAbove);
		this.renderRecap();
		this.mainContainer.addChild(this.sideQuestionContainer);
		this.mainContainer.addChild(this.recapContainer);
		this.mainContainer.addChild(this.queuedMessagesContainer);
		this.mainContainer.addChild(this.editorContainer);
		this.mainContainer.addChild(this.subagentSummaryLine);
		this.mainContainer.addChild(this.widgetContainerBelow);
		this.footerSlot.addChild(this.footer);
		this.mainContainer.addChild(this.footerSlot);
		for (const component of this.getPromptDockComponents()) {
			this.promptDock.addChild(component);
		}
		this.ui.addChild(this.mainContainer);
		this.ui.setFocus(this.editor);

		this.setupKeyHandlers();
		this.setupEditorSubmitHandler();
		if (this.options.opening) {
			this.latestEditorPromptStash = this.snapshotPromptStash(this.editor.getText());
		} else {
			this.ui.start();
		}
		this.fullscreenEnabled =
			(this.options.forceFullscreen === true || this.settingsManager.getFullscreen()) &&
			process.stdout.isTTY === true;
		if (this.fullscreenEnabled) {
			this.applyFullscreen(true);
		}
		this.isInitialized = true;

		// Optional helpers can involve a download. Start the editor and transcript independently.
		void getInteractiveTool("fd").then((result) => {
			if (!this.isInitialized || result.status !== "available") return;
			this.fdPath = result.path;
			if (this.autocompleteProvider) this.setupAutocompleteProvider();
		});
		void getInteractiveTool("rg").then((result) => {
			if (this.isInitialized && result.status === "unavailable") {
				this.showWarning(formatMissingRipgrepMessage(result));
			}
		});
		await this.initializeSessionTranscript();
		this.startPostRenderRefreshes();

		onThemeChange(() => {
			this.ui.invalidate();
			this.updateEditorBorderColor();
			this.ui.requestRender();
		});

		this.footerDataProvider.onBranchChange(() => {
			this.ui.requestRender();
		});

	}

	private updateTerminalTitle(): void {
		const cwdBasename = path.basename(this.getCurrentCwd());
		const sessionName = this.getCurrentSessionName();
		if (sessionName) {
			this.ui.terminal.setTitle(`${this.appTitle} - ${sessionName} - ${cwdBasename}`);
		} else {
			this.ui.terminal.setTitle(`${this.appTitle} - ${cwdBasename}`);
		}
	}

	async run(): Promise<InteractiveModeRunResult> {
		await this.init();
		this.restorePromptStashOnOpen();

		if (this.options.exitAfterOnboarding) {
			try {
				const onboardingCompleted = await this.runStartupOnboarding();
				const state = this.connectionState;
				return {
					type: "onboarding",
					onboardingCompleted,
					source: {
						activeSessionId: state?.activeSessionId,
						sessionFile: state?.sessionFile,
						sessionId: state?.sessionId ?? this.promptStashSessionId ?? "",
						sessionName: state?.sessionName,
						cwd: state?.cwd ?? this.getCurrentCwd(),
					},
				};
			} finally {
				this.isShuttingDown = true;
				this.unregisterSignalHandlers();
				try {
					await this.teardownSessionUi();
				} finally {
					await this.options.onShutdown?.();
				}
				// The host owns agentConnection and disposes it after run() returns.
			}
		}

		// Global, environment-scoped notices (app update, extension updates, tmux setup)
		// belong on the agents view, not in a conversation. When the agents view already
		// showed them, skip the checks here entirely. (This is narrower than
		// `returnToAgentsView`, which is also set for direct daemon attaches that never
		// rendered the agents view and still want the in-session fallback.)
		const ownsGlobalStartupNotices = !this.options.agentsViewOwnsStartupNotices;
		const newVersionPromise = ownsGlobalStartupNotices ? checkForNewPiVersion(this.version) : undefined;
		const packageUpdatesPromise = ownsGlobalStartupNotices
			? checkForPackageUpdates({
					cwd: this.getCurrentCwd(),
					agentDir: getAgentDir(),
					settingsManager: this.settingsManager,
				})
			: undefined;
		const tmuxKeyboardWarningPromise = ownsGlobalStartupNotices ? checkTmuxKeyboardSetup() : undefined;

		const {
			migratedProviders,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages,
			initialPrompts,
		} = this.options;

		if (migratedProviders && migratedProviders.length > 0) {
			this.showWarning(`Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		if (this.options.startupNotice) {
			this.showWarning(this.options.startupNotice);
		}

		const modelsJsonError = this.modelRegistry.getError();
		if (modelsJsonError) {
			this.showError(`models.json error: ${modelsJsonError}`);
		}

		const startupPrompts: InteractiveInitialPrompt[] = [
			...(initialMessage ? [{ text: initialMessage, images: initialImages }] : []),
			...(initialMessages ?? []).map((text) => ({ text })),
			...(initialPrompts ?? []),
		];
		// One drive loop owns startup-prompt delivery: it retries on a 250ms cadence
		// while a model is missing or admission fails transiently, shows every
		// admission error, and skips a prompt after three failed attempts.
		// `startupPromptsSettled` is the user-submission barrier (startup prompts
		// stay ahead of user prompts). Its outcome distinguishes completed admission
		// from lifecycle cancellation so a resumed submit does not mutate torn-down
		// editor state or consume the client-owned durable stash.
		let startupPromptsDone = false;
		const startupAdmissionAbort = new AbortController();
		let settleStartupPrompts = (_outcome: StartupPromptBarrierOutcome) => {};
		const startupPromptsSettled = new Promise<StartupPromptBarrierOutcome>((resolve) => {
			settleStartupPrompts = (outcome) => {
				startupPromptsDone = true;
				resolve(outcome);
			};
		});
		/** Resolves false when the run lifecycle ended before the 250ms retry delay elapsed. */
		const startupRetryDelay = () =>
			new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(true), 250);
				timer.unref?.();
				void startupPromptsSettled.then(() => {
					clearTimeout(timer);
					resolve(false);
				});
			});
		const deliverStartupPrompts = async () => {
			let failures = 0;
			for (let next = 0; next < startupPrompts.length; ) {
				// The run lifecycle can settle the barrier while a prompt is being
				// admitted; stop instead of prompting a session we already left.
				if (startupPromptsDone) return;
				if (!this.getCurrentModel()) {
					if (!(await startupRetryDelay())) return;
					continue;
				}
				const prompt = startupPrompts[next]!;
				try {
					await this.agentConnection.prompt(prompt.text, {
						images: prompt.images,
						streamingBehavior: next === 0 ? "steer" : "followUp",
						queueIfBusy: true,
						signal: startupAdmissionAbort.signal,
					});
					failures = 0;
					next++;
				} catch (error) {
					if (startupPromptsDone || startupAdmissionAbort.signal.aborted) return;
					// An uncertain daemon admission may already be session-owned. Retrying
					// would duplicate it; only an acknowledged pre-ownership cancellation is safe.
					if (error instanceof AgentConnectionPromptAdmissionError && error.status === "owned") {
						failures = 0;
						next++;
						continue;
					}
					if (error instanceof AgentConnectionPromptAdmissionError && !error.cancelled) {
						// This attempt may already be session-owned, so never retry it. Preserve
						// it and every not-yet-attempted startup prompt in original order.
						this.retainStartupPromptDrafts(startupPrompts.slice(next));
						this.showError(error.message);
						settleStartupPrompts("retained");
						return;
					}
					const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
					if (++failures < 3) {
						this.showError(errorMessage);
						if (!(await startupRetryDelay())) return;
						continue;
					}
					this.showError(`Skipping startup prompt after 3 failed attempts: ${errorMessage}`);
					failures = 0;
					next++;
				}
			}
		};
		this.admitPendingStartupPrompts = startupPrompts.length > 0 ? () => startupPromptsSettled : undefined;

		let deferredStartupNotificationsShown = false;
		const showDeferredStartupNotifications = () => {
			if (deferredStartupNotificationsShown) {
				return;
			}
			deferredStartupNotificationsShown = true;

			// The agents view owns these for daemon sessions. When there is no agents view,
			// show them once at the top of a fresh session, but never append them under a
			// restored conversation where they read as disconnected clutter.
			if (!ownsGlobalStartupNotices || !this.isNewChat()) {
				return;
			}

			void newVersionPromise
				?.then((newVersion) => {
					if (newVersion) {
						this.showNewVersionNotification(newVersion);
					}
				})
				.catch(() => {});

			void packageUpdatesPromise
				?.then((updates) => {
					if (updates.length > 0) {
						this.showPackageUpdateNotification(updates);
					}
				})
				.catch(() => {});

			void tmuxKeyboardWarningPromise
				?.then((warning) => {
					if (warning) {
						this.showWarning(warning);
					}
				})
				.catch(() => {});
		};

		let modelFallbackWarningShown = false;
		const showModelFallbackWarning = () => {
			if (modelFallbackWarningShown) {
				return;
			}
			const action = this.getModelFallbackWarningAction(modelFallbackMessage);
			modelFallbackWarningShown = true;
			if (action === "show" && modelFallbackMessage) {
				this.showWarning(modelFallbackMessage);
			}
		};

		if (this.options.forceOnboarding) {
			await this.runStartupOnboarding();
		}
		showDeferredStartupNotifications();
		showModelFallbackWarning();
		void this.maybeWarnAboutAnthropicSubscriptionAuth();
		void deliverStartupPrompts().then(
			() => settleStartupPrompts("admitted"),
			() => settleStartupPrompts("admitted"),
		);

		// Enter/Alt+Enter submit directly through AgentConnection. Wait for the
		// lifecycle signal exactly once; a returned editor value has already been
		// admitted and must never be submitted again here.
		try {
			await this.getUserInput();
		} finally {
			startupAdmissionAbort.abort();
			settleStartupPrompts("lifecycle-cancelled");
			this.admitPendingStartupPrompts = undefined;
		}

		const state = this.connectionState;
		return {
			type: this.agentsViewRequest ?? "agents_view",
			source: {
				activeSessionId: state?.activeSessionId,
				sessionFile: state?.sessionFile,
				sessionId: state?.sessionId ?? this.promptStashSessionId ?? "",
				sessionName: state?.sessionName,
				cwd: state?.cwd ?? this.getCurrentCwd(),
			},
		};
	}

	private getModelFallbackWarningAction(modelFallbackMessage: string | undefined): ModelFallbackWarningAction {
		if (!modelFallbackMessage) {
			return "suppress";
		}
		// The no-models warning is a snapshot from whichever process created the
		// session; trust the live connection over it (e.g. credentials only
		// visible to the daemon, or added after the snapshot was taken).
		if (isNoModelsAvailableMessage(modelFallbackMessage) && this.getCurrentModel()) {
			return "suppress";
		}
		return "show";
	}

	private getOnboardingState(): OnboardingStartupState {
		return {
			settingsManager: this.settingsManager,
			modelRegistry: this.modelRegistry,
			model: this.getCurrentModel(),
		};
	}

	private shouldRunOnboarding(): boolean {
		return shouldRunOnboarding(this.getOnboardingState());
	}

	private markOnboardingShown(): void {
		if (!this.settingsManager.getOnboardingShown()) {
			this.settingsManager.setOnboardingShown(true);
		}
	}

	private async runStartupOnboarding(): Promise<boolean> {
		if (!this.options.forceOnboarding && !this.shouldRunOnboarding()) {
			return false;
		}

		const startedAt = Date.now();
		let outcome: TelemetryOnboardingOutcome = "aborted";
		try {
			this.markOnboardingShown();
			await this.settingsManager.flush();
			const selectedModel = await this.runOnboardingFlow();
			const modelReady = isOnboardingModelReady(this.getOnboardingState());
			// A previously configured model must not count as a completed forced
			// onboarding if the user dismissed the configuration menu.
			const completed = selectedModel && modelReady;
			outcome = completed ? "success" : "aborted";
			return completed;
		} catch (error) {
			outcome = "error";
			throw error;
		} finally {
			const model = this.getCurrentModel();
			const authStatus = model ? this.modelRegistry.getProviderAuthStatus(model.provider) : undefined;
			const storedCredential = model ? this.modelRegistry.authStorage.get(model.provider) : undefined;
			void captureOnboardingCompleted({
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
				durationMs: Date.now() - startedAt,
				outcome,
				provider: model?.provider,
				authSource: authStatus?.source,
				storedCredentialType: storedCredential?.type,
			}).catch(() => {});
		}
	}

	private async runOnboardingFlow(): Promise<boolean> {
		this.modelRegistry.refresh();

		const availableModels = await this.getModelCandidates();
		if (
			shouldRunDefaultProviderLoginFallback(
				availableModels.length,
				PRIME_INFERENCE_PROVIDER_ID,
				this.options.excludedLoginProviderIds,
			)
		) {
			const authResult = await this.createAuthFlows().runPrimeInferenceLogin();
			if (authResult.status !== "success") {
				return false;
			}

			await this.prepareForModelSelectionAfterLogin(authResult);
		}

		let selectedModel = false;
		await this.showConfigurationMenu("models", undefined, () => {
			selectedModel = true;
		});
		return selectedModel;
	}

	private getMarkdownThemeWithSettings(): MarkdownTheme {
		return {
			...getMarkdownTheme(),
			codeBlockIndent: this.settingsManager.getCodeBlockIndent(),
		};
	}

	private formatDisplayPath(p: string): string {
		const home = os.homedir();
		let result = p;

		// Replace home directory with ~
		if (result.startsWith(home)) {
			result = `~${result.slice(home.length)}`;
		}

		return result;
	}

	private formatExtensionDisplayPath(path: string): string {
		let result = this.formatDisplayPath(path);
		result = result.replace(/\/index\.ts$/, "").replace(/\/index\.js$/, "");
		return result;
	}

	private formatContextPath(p: string): string {
		const cwd = path.resolve(this.getCurrentCwd());
		const absolutePath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
		const relativePath = getCwdRelativePath(absolutePath, cwd);
		if (relativePath !== undefined) {
			return relativePath;
		}

		return this.formatDisplayPath(absolutePath);
	}

	private getStartupExpansionState(): boolean {
		return this.options.verbose || this.toolOutputExpanded;
	}

	private getShortPath(fullPath: string, sourceInfo?: AgentConnectionSourceInfo): string {
		const baseDir = sourceInfo?.baseDir;
		if (baseDir && this.isPackageSource(sourceInfo)) {
			const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
			if (
				relativePath &&
				relativePath !== "." &&
				!relativePath.startsWith("..") &&
				!relativePath.startsWith(`..${path.sep}`) &&
				!path.isAbsolute(relativePath)
			) {
				return relativePath.replace(/\\/g, "/");
			}
		}

		const source = sourceInfo?.source ?? "";
		const npmMatch = fullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
		if (npmMatch && source.startsWith("npm:")) {
			return npmMatch[2];
		}

		const gitMatch = fullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
		if (gitMatch && source.startsWith("git:")) {
			return gitMatch[1];
		}

		return this.formatDisplayPath(fullPath);
	}

	private getCompactPathLabel(resourcePath: string, sourceInfo?: AgentConnectionSourceInfo): string {
		const shortPath = this.getShortPath(resourcePath, sourceInfo);
		const normalizedPath = shortPath.replace(/\\/g, "/");
		const segments = normalizedPath.split("/").filter((segment) => segment.length > 0 && segment !== "~");
		if (segments.length > 0) {
			return segments[segments.length - 1]!;
		}
		return shortPath;
	}

	private getCompactPackageSourceLabel(sourceInfo?: AgentConnectionSourceInfo): string {
		const source = sourceInfo?.source ?? "";
		if (source.startsWith("npm:")) {
			return source.slice("npm:".length) || source;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			return gitSource.path || source;
		}

		return source;
	}

	private getCompactExtensionLabel(resourcePath: string, sourceInfo?: AgentConnectionSourceInfo): string {
		if (!this.isPackageSource(sourceInfo)) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const sourceLabel = this.getCompactPackageSourceLabel(sourceInfo);
		if (!sourceLabel) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const shortPath = this.getShortPath(resourcePath, sourceInfo).replace(/\\/g, "/");
		const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
		const parsedPath = path.posix.parse(packagePath);

		if (parsedPath.name === "index") {
			return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
		}

		return `${sourceLabel}:${packagePath}`;
	}

	private getCompactDisplayPathSegments(resourcePath: string): string[] {
		return this.formatDisplayPath(resourcePath)
			.replace(/\\/g, "/")
			.split("/")
			.filter((segment) => segment.length > 0 && segment !== "~");
	}

	private getCompactNonPackageExtensionLabel(
		resourcePath: string,
		index: number,
		allPaths: Array<{ path: string; segments: string[] }>,
	): string {
		const segments = allPaths[index]?.segments;
		if (!segments || segments.length === 0) {
			return this.getCompactPathLabel(resourcePath);
		}

		for (let segmentCount = 1; segmentCount <= segments.length; segmentCount += 1) {
			const candidate = segments.slice(-segmentCount).join("/");
			const isUnique = allPaths.every((item, itemIndex) => {
				if (itemIndex === index) {
					return true;
				}
				return item.segments.slice(-segmentCount).join("/") !== candidate;
			});

			if (isUnique) {
				return candidate;
			}
		}

		return segments.join("/");
	}

	private getCompactExtensionLabels(
		extensions: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>,
	): string[] {
		const nonPackageExtensions = extensions
			.map((extension) => {
				const segments = this.getCompactDisplayPathSegments(extension.path);
				const lastSegment = segments[segments.length - 1];
				if (segments.length > 1 && (lastSegment === "index.ts" || lastSegment === "index.js")) {
					segments.pop();
				}
				return {
					path: extension.path,
					sourceInfo: extension.sourceInfo,
					segments,
				};
			})
			.filter((extension) => !this.isPackageSource(extension.sourceInfo));

		return extensions.map((extension) => {
			if (this.isPackageSource(extension.sourceInfo)) {
				return this.getCompactExtensionLabel(extension.path, extension.sourceInfo);
			}

			const nonPackageIndex = nonPackageExtensions.findIndex((item) => item.path === extension.path);
			if (nonPackageIndex === -1) {
				return this.getCompactPathLabel(extension.path, extension.sourceInfo);
			}

			return this.getCompactNonPackageExtensionLabel(extension.path, nonPackageIndex, nonPackageExtensions);
		});
	}

	private getDisplaySourceInfo(sourceInfo?: AgentConnectionSourceInfo): {
		label: string;
		scopeLabel?: string;
		color: "accent" | "muted";
	} {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "local") {
			if (scope === "user") {
				return { label: "user", color: "muted" };
			}
			if (scope === "project") {
				return { label: "project", color: "muted" };
			}
			if (scope === "temporary") {
				return { label: "path", scopeLabel: "temp", color: "muted" };
			}
			return { label: "path", color: "muted" };
		}

		if (source === "cli") {
			return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
		}

		const scopeLabel =
			scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
		return { label: source, scopeLabel, color: "accent" };
	}

	private getScopeGroup(sourceInfo?: AgentConnectionSourceInfo): "user" | "project" | "path" {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "cli" || scope === "temporary") return "path";
		if (scope === "user") return "user";
		if (scope === "project") return "project";
		return "path";
	}

	private isPackageSource(sourceInfo?: AgentConnectionSourceInfo): boolean {
		const source = sourceInfo?.source ?? "";
		return source.startsWith("npm:") || source.startsWith("git:");
	}

	private buildScopeGroups(items: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>): Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>>;
	}> {
		const groups: Record<
			"user" | "project" | "path",
			{
				scope: "user" | "project" | "path";
				paths: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
				packages: Map<string, Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>>;
			}
		> = {
			user: { scope: "user", paths: [], packages: new Map() },
			project: { scope: "project", paths: [], packages: new Map() },
			path: { scope: "path", paths: [], packages: new Map() },
		};

		for (const item of items) {
			const groupKey = this.getScopeGroup(item.sourceInfo);
			const group = groups[groupKey];
			const source = item.sourceInfo?.source ?? "local";

			if (this.isPackageSource(item.sourceInfo)) {
				const list = group.packages.get(source) ?? [];
				list.push(item);
				group.packages.set(source, list);
			} else {
				group.paths.push(item);
			}
		}

		return [groups.project, groups.user, groups.path].filter(
			(group) => group.paths.length > 0 || group.packages.size > 0,
		);
	}

	private formatScopeGroups(
		groups: Array<{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>>;
		}>,
		options: {
			formatPath: (item: { path: string; sourceInfo?: AgentConnectionSourceInfo }) => string;
			formatPackagePath: (item: { path: string; sourceInfo?: AgentConnectionSourceInfo }, source: string) => string;
		},
	): string {
		const lines: string[] = [];

		for (const group of groups) {
			lines.push(`  ${theme.fg("accent", group.scope)}`);

			const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPaths) {
				lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
			}

			const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [source, items] of sortedPackages) {
				lines.push(`    ${theme.fg("mdLink", source)}`);
				const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
				for (const item of sortedPackagePaths) {
					lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
				}
			}
		}

		return lines.join("\n");
	}

	private findSourceInfoForPath(
		p: string,
		sourceInfos: Map<string, AgentConnectionSourceInfo>,
	): AgentConnectionSourceInfo | undefined {
		const exact = sourceInfos.get(p);
		if (exact) return exact;

		let current = p;
		while (current.includes("/")) {
			current = current.substring(0, current.lastIndexOf("/"));
			const parent = sourceInfos.get(current);
			if (parent) return parent;
		}

		return undefined;
	}

	private formatPathWithSource(p: string, sourceInfo?: AgentConnectionSourceInfo): string {
		if (sourceInfo) {
			const shortPath = this.getShortPath(p, sourceInfo);
			const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
			const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
			return `${labelText} ${shortPath}`;
		}
		return this.formatDisplayPath(p);
	}

	private formatDiagnostics(
		diagnostics: readonly AgentConnectionResourceDiagnostic[],
		sourceInfos: Map<string, AgentConnectionSourceInfo>,
	): string {
		const lines: string[] = [];

		// Group collision diagnostics by name
		const collisions = new Map<string, AgentConnectionResourceDiagnostic[]>();
		const otherDiagnostics: AgentConnectionResourceDiagnostic[] = [];

		for (const d of diagnostics) {
			if (d.type === "collision" && d.collision) {
				const list = collisions.get(d.collision.name) ?? [];
				list.push(d);
				collisions.set(d.collision.name, list);
			} else {
				otherDiagnostics.push(d);
			}
		}

		// Format collision diagnostics grouped by name
		for (const [name, collisionList] of collisions) {
			const first = collisionList[0]?.collision;
			if (!first) continue;
			lines.push(theme.fg("warning", `  "${name}" collision:`));
			lines.push(
				theme.fg(
					"dim",
					`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
				),
			);
			for (const d of collisionList) {
				if (d.collision) {
					lines.push(
						theme.fg(
							"dim",
							`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
						),
					);
				}
			}
		}

		const formatMessageLines = (diagnostic: AgentConnectionResourceDiagnostic, indent: number): string[] => {
			const color = diagnostic.type === "error" ? "error" : "warning";
			const prefix = " ".repeat(indent);
			return diagnostic.message.split("\n").map((line) => theme.fg(color, `${prefix}${line}`));
		};

		for (const d of otherDiagnostics) {
			if (d.path) {
				const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
				lines.push(...formatMessageLines(d, 4));
			} else {
				lines.push(...formatMessageLines(d, 2));
			}
		}

		return lines.join("\n");
	}

	private showLoadedResources(options?: {
		extensions?: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
		force?: boolean;
		showDiagnosticsWhenQuiet?: boolean;
	}): void {
		const showListing = options?.force === true || this.options.verbose === true;
		const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
		if (!showListing && !showDiagnostics) {
			return;
		}

		const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);
		const diagnosticsHeader = (name: string, diagnostics: readonly AgentConnectionResourceDiagnostic[]): string => {
			if (diagnostics.some((diagnostic) => diagnostic.type === "collision")) {
				return `${name} conflicts`;
			}

			const errorCount = diagnostics.filter((diagnostic) => diagnostic.type === "error").length;
			const warningCount = diagnostics.filter((diagnostic) => diagnostic.type === "warning").length;
			if (errorCount > 0 && warningCount > 0) {
				return `${name} diagnostics`;
			}
			if (errorCount > 0) {
				return `${name} error${errorCount === 1 ? "" : "s"}`;
			}
			if (warningCount > 0) {
				return `${name} warning${warningCount === 1 ? "" : "s"}`;
			}

			return `${name} diagnostics`;
		};
		const formatCompactList = (items: string[], options?: { sort?: boolean }): string => {
			const labels = items.map((item) => item.trim()).filter((item) => item.length > 0);
			if (options?.sort !== false) {
				labels.sort((a, b) => a.localeCompare(b));
			}
			return theme.fg("dim", `  ${labels.join(", ")}`);
		};
		const addLoadedSection = (
			name: string,
			collapsedBody: string,
			expandedBody = collapsedBody,
			color: ThemeColor = "mdHeading",
		): void => {
			const section = new ExpandableText(
				() => `${sectionHeader(name, color)}\n${collapsedBody}`,
				() => `${sectionHeader(name, color)}\n${expandedBody}`,
				this.getStartupExpansionState(),
				0,
				0,
			);
			this.chatContainer.addChild(section);
			this.chatContainer.addChild(new Spacer(1));
		};

		const resourceSnapshot = this.connectionResourceSnapshot;
		const skills = resourceSnapshot?.skills ?? [];
		const prompts = resourceSnapshot?.prompts ?? [];
		const loadedThemes = resourceSnapshot?.themes ?? [];
		const contextFiles = resourceSnapshot?.contextFiles ?? [];
		const extensions = options?.extensions ?? resourceSnapshot?.extensions ?? [];
		const sourceInfos = new Map<string, AgentConnectionSourceInfo>();
		for (const extension of extensions) {
			if (extension.sourceInfo) {
				sourceInfos.set(extension.path, extension.sourceInfo);
			}
		}
		for (const skill of skills) {
			if (skill.sourceInfo) {
				sourceInfos.set(skill.filePath, skill.sourceInfo);
			}
		}
		for (const prompt of prompts) {
			if (prompt.sourceInfo) {
				sourceInfos.set(prompt.filePath, prompt.sourceInfo);
			}
		}
		for (const loadedTheme of loadedThemes) {
			if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
				sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
			}
		}

		if (showListing) {
			if (contextFiles.length > 0) {
				this.chatContainer.addChild(new Spacer(1));
				const contextList = contextFiles
					.map((f) => theme.fg("dim", `  ${this.formatDisplayPath(f.path)}`))
					.join("\n");
				const contextCompactList = formatCompactList(
					contextFiles.map((contextFile) => this.formatContextPath(contextFile.path)),
					{ sort: false },
				);
				addLoadedSection("Context", contextCompactList, contextList);
			}

			if (skills.length > 0) {
				const groups = this.buildScopeGroups(
					skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
				);
				const skillList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				const skillCompactList = formatCompactList(skills.map((skill) => skill.name));
				addLoadedSection("Skills", skillCompactList, skillList);
			}

			if (prompts.length > 0) {
				const groups = this.buildScopeGroups(
					prompts.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
				);
				const templateByPath = new Map(prompts.map((t) => [t.filePath, t]));
				const templateList = this.formatScopeGroups(groups, {
					formatPath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
					formatPackagePath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
				});
				const promptCompactList = formatCompactList(prompts.map((template) => `/${template.name}`));
				addLoadedSection("Prompts", promptCompactList, templateList);
			}

			if (extensions.length > 0) {
				const groups = this.buildScopeGroups(extensions);
				const extList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatExtensionDisplayPath(item.path),
					formatPackagePath: (item) =>
						this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
				});
				const extensionCompactList = formatCompactList(this.getCompactExtensionLabels(extensions));
				addLoadedSection("Extensions", extensionCompactList, extList, "mdHeading");
			}

			// Show loaded themes (excluding built-in)
			const customThemes = loadedThemes.filter((t) => t.sourcePath);
			if (customThemes.length > 0) {
				const groups = this.buildScopeGroups(
					customThemes.map((loadedTheme) => ({
						path: loadedTheme.sourcePath!,
						sourceInfo: loadedTheme.sourceInfo,
					})),
				);
				const themeList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				const themeCompactList = formatCompactList(
					customThemes.map(
						(loadedTheme) =>
							loadedTheme.name ?? this.getCompactPathLabel(loadedTheme.sourcePath!, loadedTheme.sourceInfo),
					),
				);
				addLoadedSection("Themes", themeCompactList, themeList);
			}
		}

		if (showDiagnostics) {
			const skillDiagnostics = resourceSnapshot?.diagnostics.skills ?? [];
			if (skillDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(skillDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Skill", skillDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const promptDiagnostics = resourceSnapshot?.diagnostics.prompts ?? [];
			if (promptDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(promptDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Prompt", promptDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const extensionDiagnostics: AgentConnectionResourceDiagnostic[] = [
				...(resourceSnapshot?.diagnostics.extensions ?? []),
			];

			if (this.bindLocalSessionExtensions) {
				const commandDiagnostics = this.getLocalSessionHost().getExtensionRunner().getCommandDiagnostics();
				extensionDiagnostics.push(...commandDiagnostics);
			}
			extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.connectionCommands));

			if (this.bindLocalSessionExtensions) {
				const shortcutDiagnostics = this.getLocalSessionHost().getExtensionRunner().getShortcutDiagnostics();
				extensionDiagnostics.push(...shortcutDiagnostics);
			}

			if (extensionDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(extensionDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Extension", extensionDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const themeDiagnostics = resourceSnapshot?.diagnostics.themes ?? [];
			if (themeDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(themeDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Theme", themeDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}
		}
	}

	/** Resume activity reads after a rejected transition only when the displayed session is still active. */
	private async withActivityTransition<T extends { cancelled: boolean }>(transition: () => Promise<T>): Promise<T> {
		const displayedSessionId = this.connectionState?.sessionId;
		let needsRecovery = true;
		try {
			const result = await transition();
			needsRecovery = result.cancelled;
			return result;
		} finally {
			if (needsRecovery) {
				// Only restore the still-displayed session. The transport may already
				// have switched internally before a subscription/history read failed.
				const state = await this.agentConnection.getState().catch(() => undefined);
				if (
					!this.activityStopped && displayedSessionId !== undefined &&
					state?.sessionId === displayedSessionId && this.connectionState?.sessionId === displayedSessionId
				) {
					this.activityInvalidated = false;
					this.activityMonitor.start();
				}
			}
		}
	}

	/**
	 * Initialize the extension system with TUI-based UI context.
	 */
	private async bindCurrentSessionExtensions(): Promise<void> {
		const localSessionHost = this.getLocalSessionHost();
		const uiContext = this.createExtensionUIContext();
		await localSessionHost.bindExtensions({
			uiContext,
			commandContextActions: {
				waitForIdle: () => this.agentConnection.waitForIdle(),
				newSession: async (options) => {
					this.stopWorkingLoader();
					try {
						const result =
							options?.setup || options?.withSession
								? await this.withActivityTransition(() => localSessionHost.newSession(options))
								: await this.withActivityTransition(() => this.agentConnection.newSession(
										options?.parentSession ? { parentSession: options.parentSession } : undefined,
									));
						if (!result.cancelled) {
							await this.renderCurrentSessionState();
							this.ui.requestRender();
						}
						return result;
					} catch (error: unknown) {
						return this.handleFatalRuntimeError("Failed to create session", error);
					}
				},
				fork: async (entryId, options) => {
					try {
						const result = options?.withSession
							? await this.withActivityTransition(() => localSessionHost.fork(entryId, options))
							: await this.withActivityTransition(() => this.agentConnection.fork(entryId, { position: options?.position }));
						if (!result.cancelled) {
							await this.renderCurrentSessionState();
							this.editor.setText("selectedText" in result ? (result.selectedText ?? "") : "");
							this.showStatus("Forked to new session");
						}
						return { cancelled: result.cancelled };
					} catch (error: unknown) {
						return this.handleFatalRuntimeError("Failed to fork session", error);
					}
				},
				navigateTree: async (targetId, options) => {
					const result = await this.agentConnection.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					if (result.cancelled) {
						return { cancelled: true };
					}

					await this.renderTreeNavigation(result);
					return { cancelled: false };
				},
				switchSession: async (sessionPath, options) => {
					return this.handleResumeSession(sessionPath, options);
				},
				reload: async () => {
					await this.handleReloadCommand();
				},
			},
			shutdownHandler: () => {
				this.shutdownRequested = true;
				if (!this.isAgentStreaming()) {
					void this.shutdown();
				}
			},
			onError: (error) => {
				this.showExtensionError(error.extensionPath, error.error, error.stack);
			},
		});

		setRegisteredThemes(this.uiServices.getThemes());
		await this.refreshConnectionCatalog();
		this.setupAutocompleteProvider();

		const extensionRunner = localSessionHost.getExtensionRunner();
		this.setupExtensionShortcuts(extensionRunner);
		this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true });
	}

	private applyRuntimeSettings(): void {
		this.footer.setAutoCompactEnabled(
			this.connectionState?.autoCompactionEnabled ?? this.settingsManager.getCompactionEnabled(),
		);
		this.footerDataProvider.setCwd(this.getCurrentCwd());
		this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor.setPaddingX(editorPaddingX);
		this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
		if (this.editor !== this.defaultEditor) {
			this.editor.setPaddingX?.(editorPaddingX);
			this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
		}
	}

	private getConnectionQueue(): AgentConnectionQueueState {
		return {
			steering: [...(this.connectionState?.sessionActions.steering ?? [])],
			followUp: [...(this.connectionState?.sessionActions.followUps ?? [])],
			ordered: this.connectionState?.sessionActions.ordered,
		};
	}

	private isCurrentConnectionGeneration(connection: AgentConnection, generation: number): boolean {
		return this.agentConnection === connection && this.sessionEventGeneration === generation;
	}

	private async refreshConnectionCatalogStateAndCommands(
		connection: AgentConnection,
		generation: number,
	): Promise<void> {
		const [state, commands] = await Promise.all([
			measureAsync("catalog.get_state", () => connection.getState()),
			measureAsync("catalog.get_commands", () => connection.getCommands().catch(() => [])),
		]);
		if (!this.isCurrentConnectionGeneration(connection, generation)) return;
		this.applyConnectionStateSnapshot(state);
		this.connectionCommands = commands;
	}

	private async refreshConnectionCatalogModelAndResources(
		connection: AgentConnection,
		generation: number,
	): Promise<void> {
		// This local read must not overwrite a newer auth or model-picker refresh.
		const modelRefreshVersion = this.connectionModelsRefreshVersion;
		const previousModelCatalog = this.connectionModelCatalog;
		const [modelCatalog, resources] = await Promise.all([
			measureAsync("catalog.get_model_catalog", () => connection.getModelCatalog()),
			measureAsync("catalog.get_resources", () => connection.getResourceSnapshot()),
		]);
		if (!this.isCurrentConnectionGeneration(connection, generation)) return;
		if (
			modelRefreshVersion === this.connectionModelsRefreshVersion &&
			previousModelCatalog === this.connectionModelCatalog
		) {
			this.applyConnectionModelCatalog(modelCatalog);
			this.connectionModelsFetchedAt = Date.now();
		}
		this.connectionResourceSnapshot = resources;
	}

	private applyAutoRefineDefaults(connection: AgentConnection, generation: number): void {
		if (!this.isCurrentConnectionGeneration(connection, generation)) return;
		// User-level autoRefine preference seeds unset session fields (idempotent:
		// once filled — or when the session carries explicit values — this no-ops).
		void connection.applyAutoRefineDefaults(this.settingsManager.getAutoRefineOverride()).catch(() => undefined);
	}

	private async refreshConnectionCatalog(): Promise<void> {
		this.invalidateConnectionModelRefresh();
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		await Promise.all([
			this.refreshConnectionCatalogStateAndCommands(connection, generation),
			this.refreshConnectionCatalogModelAndResources(connection, generation),
		]);
		this.applyAutoRefineDefaults(connection, generation);
	}

	private refreshScheduledCatalog(): Promise<void> {
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		// A new session must not reuse an in-flight snapshot from its predecessor.
		if (this.scheduledRefreshPromise && this.scheduledRefreshGeneration === generation) {
			this.scheduledRefreshRequested = true;
			return this.scheduledRefreshPromise;
		}
		this.scheduledRefreshRequested = false;
		const refresh = (async () => {
			do {
				this.scheduledRefreshRequested = false;
				const mutationRevision = this.scheduledMutationRevision;
				const scheduledTasks = await connection.listScheduledTasks();
				if (!this.isCurrentConnectionGeneration(connection, generation)) return;
				if (!this.activityStopped && !this.activityInvalidated && mutationRevision === this.scheduledMutationRevision) {
					this.applyScheduledCatalog(scheduledTasks);
				}
			} while (
				this.scheduledRefreshRequested &&
				this.isCurrentConnectionGeneration(connection, generation)
			);
		})().finally(() => {
			if (this.scheduledRefreshPromise === refresh) {
				this.scheduledRefreshPromise = undefined;
				this.scheduledRefreshGeneration = undefined;
			}
		});
		this.scheduledRefreshPromise = refresh;
		this.scheduledRefreshGeneration = generation;
		return refresh;
	}

	private applyScheduledCatalog(scheduledTasks: AgentConnectionScheduledTask[]): void {
		this.scheduledCatalog = scheduledTasks;
		this.scheduledActivityState = "ready";
		this.subagentSummaryLine.setScheduledState("ready");
		this.scheduleScheduledManagerRefresh();
		this.updateSubagentSummaryLine();
		this.ui.requestRender();
	}

	private getScopedScheduledTasks(): AgentConnectionScheduledTask[] {
		return scopeScheduledTasksToSession(this.scheduledCatalog, this.connectionState, this.subagentSnapshots.values());
	}

	private applyConnectionStateSnapshot(state: AgentConnectionState): void {
		this.bindPromptStashSession(state.sessionId);
		this.connectionState = state;
		this.scheduleScheduledManagerRefresh();
		this.footer.setAutoCompactEnabled(state.autoCompactionEnabled);
		this.sessionRecap = state.recap;
		this.renderRecap();
		this.updateWorkingPulse();
	}

	private patchConnectionState(patch: Partial<AgentConnectionState>): void {
		if (!this.connectionState) {
			return;
		}
		this.connectionState = { ...this.connectionState, ...patch };
		this.updateWorkingPulse();
	}

	/** Refresh the tray's context usage from the session after a turn or compaction completes. */
	private async refreshConnectionContextUsage(): Promise<void> {
		const generation = ++this.contextUsageRefresh.generation;
		const connection = this.agentConnection;
		const sessionId = this.connectionState?.sessionId;
		const stats = await connection?.getSessionStats?.().catch(() => undefined);
		if (!stats) return;
		// Drop results superseded by a newer successful refresh as well as results for a replaced session.
		if (
			generation < this.contextUsageRefresh.lastSuccessGeneration ||
			this.agentConnection !== connection ||
			this.connectionState?.sessionId !== sessionId
		) {
			return;
		}
		this.contextUsageRefresh.lastSuccessGeneration = generation;
		this.patchConnectionState({ contextUsage: stats.contextUsage });
	}

	private refreshQueueSelectionFromState(): void {
		const selected = this.queueSelection.selected;
		if (selected && !this.pendingQueueEdit && !this.pendingQueueMove) {
			this.refreshQueueSelectionAt(this.getConnectionQueue(), selected, selected.index);
		}
	}

	private updateConnectionStateFromEvent(event: AgentConnectionSessionEvent): void {
		if (!this.connectionState) {
			return;
		}
		switch (event.type) {
			case "context_usage_update":
				this.contextUsageRefresh.generation += 1;
				this.contextUsageRefresh.lastSuccessGeneration = this.contextUsageRefresh.generation;
				this.patchConnectionState({ contextUsage: event.contextUsage });
				this.ui.requestRender();
				break;
			case "session_usage_update":
				this.patchConnectionState({ cumulativeUsage: event.cumulativeUsage });
				break;
			case "agent_start": {
				const wasNewChat = this.isNewChat();
				this.patchConnectionState({ isStreaming: true, activeToolNames: [], turnRecovery: undefined });
				this.updatePendingMessagesDisplay();
				if (wasNewChat) {
					this.builtInHeader?.invalidate();
					this.subagentSummaryLine.invalidate();
				}
				break;
			}
			case "message_end": {
				const wasNewChat = this.isNewChat();
				this.patchConnectionState({ messageCount: this.connectionState.messageCount + 1 });
				if (wasNewChat) {
					this.builtInHeader?.invalidate();
					this.subagentSummaryLine.invalidate();
				}
				break;
			}
			case "agent_end":
				this.patchConnectionState({ isStreaming: false, activeToolNames: [], activeTurnStartedAt: undefined });
				break;
			case "session_lifecycle":
				if (event.action === "turn_recovery") {
					this.patchConnectionState(event.recovery
						? { turnRecovery: event.recovery, isStreaming: false, activeTurnStartedAt: undefined, retryAttempt: 0 }
						: { turnRecovery: undefined });
				}
				break;
			case "session_action_update":
				this.patchConnectionState({ sessionActions: event.actions });
				this.refreshQueueSelectionFromState();
				break;
			case "compaction_start":
				this.patchConnectionState({ isCompacting: true });
				break;
			case "compaction_end":
				this.patchConnectionState({ isCompacting: false });
				break;
			case "session_info_changed":
				this.patchConnectionState({ sessionName: event.name });
				break;
			case "thinking_level_changed":
				this.patchConnectionState({ thinkingLevel: event.level });
				break;
			case "service_tier_changed":
				this.patchConnectionState({ serviceTier: event.serviceTier });
				break;
			case "auto_retry_start":
				this.patchConnectionState({ retryAttempt: event.attempt });
				break;
			case "auto_retry_end":
				this.patchConnectionState({ retryAttempt: 0 });
				break;
			case "goal_update":
				this.patchConnectionState({ goal: event.goal });
				break;
			case "bash_start":
				this.patchConnectionState({ isBashRunning: true });
				break;
			case "bash_end":
				this.patchConnectionState({ isBashRunning: false });
				break;
		}
	}

	private getCurrentCwd(): string {
		return this.connectionState?.cwd ?? this.uiServices.getInitialCwd();
	}

	private getCurrentSessionName(): string | undefined {
		return this.connectionState?.sessionName ?? this.uiServices.getInitialSessionName();
	}

	private applyAuthStaleEvent(event: Extract<AgentConnectionSessionEvent, { type: "auth_stale" }>): void {
		let marked = false;
		for (const token of event.sourceTokens ?? []) {
			marked = this.modelRegistry.markProviderAuthSourceStale(token) || marked;
		}
		if (!marked) {
			this.modelRegistry.markProviderAuthStale(event.provider);
		}
		this.footer.invalidate();
		this.updateEditorBorderColor();
	}

	private getCurrentModel(): AgentConnectionModel | undefined {
		return this.connectionState?.model;
	}

	private getCurrentModelId(): string | undefined {
		return this.getCurrentModel()?.id;
	}

	private isAgentStreaming(): boolean {
		return this.connectionState?.isStreaming ?? false;
	}

	private isAgentCompacting(): boolean {
		return this.connectionState?.isCompacting ?? false;
	}

	private isBashRunning(): boolean {
		return this.connectionState?.isBashRunning ?? false;
	}

	private hasInterruptibleWork(): boolean {
		return (
			this.isAgentStreaming() ||
			this.isAgentCompacting() ||
			this.isBashRunning() ||
			this.getRetryAttempt() > 0 ||
			this.connectionState?.sessionActions.active !== undefined ||
			this.traceUploadAllAbortController !== undefined ||
			this.sideQuestionEvent?.status === "running"
		);
	}

	private getRetryAttempt(): number {
		return this.connectionState?.retryAttempt ?? 0;
	}

	private getQueuedActionCount(): number {
		return this.connectionState?.sessionActions.queuedCount ?? 0;
	}

	private getGoalState(): GoalState {
		return this.connectionState?.goal ?? emptyGoalState();
	}

	private getConnectionContextUsage(): AgentConnectionState["contextUsage"] {
		// Provider occupancy already includes the latest request output. Character
		// estimates from activity must not be added again or shown as actual usage.
		return this.connectionState?.contextUsage;
	}

	private async rebindCurrentSession(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		void this.rosterBar?.dispose();
		this.rosterBar = undefined;
		if (this.localSessionHost) {
			this.uiServices = this.localSessionHost.createUiServices();
		}
		const detail = this.settingsManager.readConversationDetail();
		if (detail !== this.conversationDetail) {
			this.setChatDetail(detail);
		}
		this.toolDefinitionCache.clear();
		this.applyRuntimeSettings();
		if (this.bindLocalSessionExtensions) {
			await measureAsync("rebind.local_session_extensions", () => this.bindCurrentSessionExtensions());
		} else {
			setRegisteredThemes(this.uiServices.getThemes());
			const connection = this.agentConnection;
			const generation = this.sessionEventGeneration;
			this.invalidateConnectionModelRefresh();
			await measureAsync("rebind.connection_state_and_commands", () =>
				this.refreshConnectionCatalogStateAndCommands(connection, generation),
			);
			this.applyAutoRefineDefaults(connection, generation);
			this.setupAutocompleteProvider();
		}
		this.subscribeToAgent();
		// A session_action_update in the unsubscribed gap above is lost; re-sync the queue post-subscription.
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		const sessionActions = await measureAsync("rebind.sync_queue_state", async () =>
			(await connection.getState()).sessionActions,
		);
		if (this.isCurrentConnectionGeneration(connection, generation)) {
			this.patchConnectionState({ sessionActions });
			this.refreshQueueSelectionFromState();
		}
		this.updatePendingMessagesDisplay();
		this.updateEditorBorderColor();
		this.updateTerminalTitle();
		this.setGoalAnnouncementBaseline(this.getGoalState());
		this.syncGoalTray(this.getGoalState());
		this.syncWorkingLoader();
	}

	/** Join initial replay to the same queue as live events before subscribing. */
	private async initializeSessionTranscript(): Promise<void> {
		const generation = this.sessionEventGeneration;
		const render = this.sessionEventQueue.then(async () => {
			if (generation !== this.sessionEventGeneration) return;
			await measureAsync("init.rebind_current_session", () => this.rebindCurrentSession());
			if (generation !== this.sessionEventGeneration) return;
			await measureAsync("init.render_initial_messages", () => this.renderInitialMessages());
		});
		// Publish the barrier synchronously, before rebind can subscribe and receive events.
		this.sessionEventQueue = render.catch(() => {});
		await render;
	}

	private startPostRenderRefreshes(): void {
		this.activityStopped = false;
		this.activityInvalidated = false;
		this.activityMonitor.start();
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		const refreshes: Promise<unknown>[] = [
			measureAsync("post_render.roster_bar", () => this.subscribeToRosterBar()).catch(() => undefined),
		];
		if (this.bindLocalSessionExtensions) {
			refreshes.push(
				measureAsync("post_render.provider_count", () => this.updateAvailableProviderCount()).catch(() => undefined),
			);
		} else {
			refreshes.push(
				measureAsync("post_render.model_resource_catalog", async () => {
					await this.refreshConnectionCatalogModelAndResources(connection, generation);
					if (!this.isCurrentConnectionGeneration(connection, generation)) return;
					void this.getConnectionAvailableModels({ refreshRemote: true }).then(() => {
						if (this.isCurrentConnectionGeneration(connection, generation)) this.setupAutocompleteProvider();
					}).catch(() => undefined);
					this.setupAutocompleteProvider();
					this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true });
					await measureAsync("post_render.provider_count", () => this.updateAvailableProviderCount());
				}).catch(() => undefined),
			);
		}
		void Promise.allSettled(refreshes).then(() => {
			if (this.isCurrentConnectionGeneration(connection, generation)) printTimings();
		});
	}

	private async handleFatalRuntimeError(prefix: string, error: unknown): Promise<never> {
		const message = error instanceof Error ? error.message : String(error);
		this.showError(`${prefix}: ${message}`);
		stopThemeWatcher();
		this.stop();
		process.exit(1);
	}

	private resetCurrentSessionRenderState(options?: { clearPromptStash?: boolean }): void {
		this.defaultEditor.followUp?.reset();
		this.clipboardPasteGeneration++;
		this.chatContainer.clear();
		this.shortcutGuideContainer.clear();
		this.pendingMessagesContainer.clear();
		this.queuedMessagesContainer.clear();
		this.pendingQueueEdit = undefined;
		this.queueFeedback = undefined;
		this.pendingQueueMove = false;
		// The selection and its stashed draft belong to the previous session;
		// every editor draft is cleared below, so discard rather than restore.
		this.queueSelection.reset();
		if (options?.clearPromptStash) {
			this.promptStash = undefined;
			if (this.promptStashState) this.promptStashState.queuedStashes = undefined;
		}
		// Clear every editor's prompt history, draft text, and queues, then prune
		// any pasted images no longer referenced by the remaining stashed draft.
		this.defaultEditor.clearHistory?.();
		this.defaultEditor.setText("");
		if (this.editor !== this.defaultEditor) {
			this.editor.clearHistory?.();
			this.editor.setText("");
		}
		const keepImageIds = this.liveImageMarkerIds();
		for (const markerId of this.pastedImages.keys()) {
			if (!keepImageIds.has(markerId)) {
				this.pastedImages.delete(markerId);
			}
		}
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		// The discarded component's loader interval keeps firing otherwise; no
		// bash_end will reach it once the reference is dropped.
		this.activeBashComponent?.setComplete(undefined, true);
		this.activeBashComponent = undefined;
		// Likewise: the next session's view may never see this refine settle.
		this.discardRefineLoader();
		this.pendingBashComponents = [];
		this.activityTracker.reset();
		this.resetPendingToolState();
		this.renderRecap();
		this.ipythonToolComponents.clear();
		this.lateIpythonSentAgentMessages.clear();
		this.resetSubagentSummary();
		this.setGoalAnnouncementBaseline(this.getGoalState());
		this.syncGoalTray(this.getGoalState());
	}

	private resetPendingToolState(): void {
		this.pendingToolGeneration++;
		this.pendingTools.clear();
		this.pendingToolCreations.clear();
		this.startedToolCalls.clear();
	}

	private async renderCurrentSessionState(): Promise<void> {
		// Replacement events own the session-scoped command catalog. The daemon
		// sends that event before its command response, but its handler may still
		// be refreshing commands when the response resolves.
		const generation = this.sessionEventGeneration;
		const render = this.sessionEventQueue.then(async () => {
			if (generation !== this.sessionEventGeneration) return;
			this.resetCurrentSessionRenderState();
			await this.renderInitialMessages();
			if (generation !== this.sessionEventGeneration) return;
			this.updatePendingMessagesDisplay();
			this.syncWorkingLoader();
		});
		// Fence events arriving during the read too, not only those already queued.
		this.sessionEventQueue = render.catch(() => {});
		await render;
	}

	private async refreshCommandCatalogForCurrentSession(): Promise<void> {
		try {
			this.connectionCommands = await this.agentConnection.getCommands();
		} catch {
			this.connectionCommands = [];
		}
		this.setupAutocompleteProvider();
	}

	private async renderResyncedSession(snapshot: AgentConnectionSnapshot): Promise<void> {
		this.defaultEditor?.followUp?.reset();
		this.completedTranscriptItems = snapshot.completedItemRevisions ?? {};
		this.transcriptTurns = snapshot.transcriptTurns ?? {};
		this.restoredStreamingItems = new Set(snapshot.streamingItemIds ?? []);
		this.streamingBirthPrefixes = snapshot.streamingPrefixes ?? {};
		const bashFinished = this.isBashRunning() && !snapshot.state.isBashRunning;
		this.applyConnectionStateSnapshot(snapshot.state);
		this.refreshQueueSelectionFromState();
		this.restoreTurnStartFromMessages(this.getSessionContextFromConnectionSnapshot(snapshot).messages, snapshot.activeTurnStartedAt);
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.rlmNodeId = snapshot.parent?.childId;
		this.replaceSubagentSummary(snapshot.children);
		await this.renderSessionContext(this.getSessionContextFromConnectionSnapshot(snapshot), {
			clearChat: true,
			updateFooter: true,
			loadOlderHistory: snapshot.loadOlderHistory,
		});
		await this.restoreStreamingMessageFromSnapshot(snapshot.streamingMessage);
		this.updatePendingMessagesDisplay();
		if (bashFinished) {
			if (this.activeBashComponent) {
				this.activeBashComponent.setComplete(undefined, false);
				this.activeBashComponent = undefined;
				if (!snapshot.state.isStreaming) {
					this.flushPendingBashComponents();
				}
			}
			// A transient side bash is not persisted in the session snapshot, so a
			// reconnect cannot replay its missed bash_end event. Release the pane's
			// local running state when the authoritative snapshot says bash ended.
			if (this.sideQuestionBash) {
				this.sideQuestionComponent?.finishBash();
				this.sideQuestionBash = undefined;
				this.sideQuestionBashComponent = undefined;
			}
			this.sideQuestionBashDiscarded = undefined;
		}
		this.updateTerminalTitle();
		this.setGoalAnnouncementBaseline(this.getGoalState());
		this.syncGoalTray(this.getGoalState());
		this.syncWorkingLoader();
	}

	private getCachedToolDefinition(toolName: string): ToolExecutionDefinition | undefined {
		return this.toolDefinitionCache.get(toolName);
	}

	private async loadToolDefinition(toolName: string): Promise<ToolExecutionDefinition | undefined> {
		if (this.toolDefinitionCache.has(toolName)) {
			return this.toolDefinitionCache.get(toolName);
		}
		const definition = this.createToolExecutionDefinition(
			toolName,
			await this.agentConnection.getToolDefinition(toolName),
			this.localSessionHost?.getToolRendererDefinition(toolName),
		);
		this.toolDefinitionCache.set(toolName, definition);
		return definition;
	}

	private getLatestStreamingToolCall(toolCallId: string): ToolCall | undefined {
		return this.streamingMessage?.content.find(
			(content): content is ToolCall => content.type === "toolCall" && content.id === toolCallId,
		);
	}

	private registerIpythonToolComponent(toolName: string, toolCallId: string, component: ToolExecutionComponent): void {
		if (toolName !== "ipython") {
			return;
		}
		this.ipythonToolComponents.set(toolCallId, component);
		for (const lateMessage of this.lateIpythonSentAgentMessages.get(toolCallId) ?? []) {
			component.appendSentAgentMessage(lateMessage);
		}
	}

	private async getOrCreatePendingToolComponent(
		toolCall: PendingToolCallRenderInput,
	): Promise<ToolExecutionComponent | undefined> {
		const existingComponent = this.pendingTools.get(toolCall.id);
		if (existingComponent) {
			existingComponent.updateArgs(toolCall.arguments);
			return existingComponent;
		}
		if (this.pendingToolCreations.has(toolCall.id)) {
			return undefined;
		}

		this.pendingToolCreations.add(toolCall.id);
		const generation = this.pendingToolGeneration;
		try {
			const toolDefinition = await this.loadToolDefinition(toolCall.name);
			if (generation !== this.pendingToolGeneration) {
				// Pending tool state was reset (abort/error) while loading; drop the stale component.
				return undefined;
			}
			const latestToolCall = this.getLatestStreamingToolCall(toolCall.id) ?? toolCall;
			const componentAfterLoad = this.pendingTools.get(latestToolCall.id);
			if (componentAfterLoad) {
				componentAfterLoad.updateArgs(latestToolCall.arguments);
				return componentAfterLoad;
			}

			const component = new ToolExecutionComponent(
				latestToolCall.name,
				latestToolCall.id,
				latestToolCall.arguments,
				{
					showImages: this.settingsManager.getShowImages(),
					agentLabel: this.connectionState?.agentLabel,
					shouldAddLeadingSpace: createConversationSpacing(this.chatContainer.children).shouldAddLeadingSpace,
				},
				toolDefinition,
				this.ui,
				this.getCurrentCwd(),
			);
			component.setExpanded(this.toolOutputExpanded);
			component.setEditDiffsExpanded(this.editDiffsExpanded);
			if (this.startedToolCalls.has(latestToolCall.id)) {
				component.markExecutionStarted();
			}
			selectLatestToolExpandHint(this.chatContainer.children, component);
			this.chatContainer.addChild(component);
			this.pendingTools.set(latestToolCall.id, component);
			this.registerIpythonToolComponent(latestToolCall.name, latestToolCall.id, component);
			return component;
		} finally {
			this.pendingToolCreations.delete(toolCall.id);
		}
	}

	private createToolExecutionDefinition(
		toolName: string,
		connectionDefinition: AgentConnectionToolDefinition | undefined,
		localRendererDefinition: InteractiveModeLocalToolRendererDefinition | undefined,
	): ToolExecutionDefinition | undefined {
		if (!connectionDefinition && !localRendererDefinition) {
			return undefined;
		}

		const definition: ToolExecutionDefinition = {
			...(connectionDefinition ?? {
				name: toolName,
				label: toolName,
				description: "",
				parameters: {},
			}),
		};
		if (localRendererDefinition?.renderShell !== undefined) {
			definition.renderShell = localRendererDefinition.renderShell;
		}
		if (localRendererDefinition?.renderCall !== undefined) {
			definition.renderCall = localRendererDefinition.renderCall;
		}
		if (localRendererDefinition?.renderResult !== undefined) {
			definition.renderResult = localRendererDefinition.renderResult;
		}
		return definition;
	}

	private async preloadToolDefinitions(toolNames: Iterable<string>): Promise<void> {
		const missingToolNames = Array.from(new Set(toolNames)).filter(
			(toolName) => !this.toolDefinitionCache.has(toolName),
		);
		if (missingToolNames.length === 0) {
			return;
		}
		await Promise.all(
			missingToolNames.map(async (toolName) => {
				const definition = this.createToolExecutionDefinition(
					toolName,
					await this.agentConnection.getToolDefinition(toolName),
					this.localSessionHost?.getToolRendererDefinition(toolName),
				);
				this.toolDefinitionCache.set(toolName, definition);
			}),
		);
	}

	private setupExtensionShortcuts(extensionRunner: ExtensionRunner): void {
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size === 0) return;

		const localSessionHost = this.getLocalSessionHost();
		const createContext = (): ExtensionContext => ({
			ui: this.createExtensionUIContext(),
			hasUI: true,
			cwd: this.getCurrentCwd(),
			sessionManager: localSessionHost.getSessionManager(),
			modelRegistry: this.modelRegistry,
			model: this.getCurrentModel(),
			isIdle: () => !this.isAgentStreaming(),
			signal: localSessionHost.getAbortSignal(),
			abort: () => this.agentConnection.abort(),
			hasPendingMessages: () => this.getQueuedActionCount() > 0,
			shutdown: () => {
				this.shutdownRequested = true;
			},
			getContextUsage: () => this.getConnectionContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await this.agentConnection.compact(options?.customInstructions);
						options?.onComplete?.(result);
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => localSessionHost.getSystemPrompt(),
		});

		this.defaultEditor.onExtensionShortcut = (data: string) => {
			for (const [shortcutStr, shortcut] of shortcuts) {
				if (matchesKey(data, shortcutStr as KeyId)) {
					Promise.resolve(shortcut.handler(createContext())).catch((err) => {
						this.showError(`Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
					});
					return true;
				}
			}
			return false;
		};
	}

	private setExtensionStatus(key: string, text: string | undefined): void {
		this.footerDataProvider.setExtensionStatus(key, text);
		this.ui.requestRender();
	}

	private getWorkingLoaderMessage(): string {
		const elapsed =
			this.workingStartedAt === undefined
				? undefined
				: this.formatWorkingElapsed(Date.now() - this.workingStartedAt);
		const status = this.activityTracker.getStatus();
		// The subagent count/recaps live in the tree above the loader, so the loader
		// message itself no longer repeats "N subagents running".
		if (!this.isAgentStreaming()) {
			return "";
		}
		if (this.workingMessage !== undefined) {
			// Extensions and tool bootstrap own the message; keep the plain "<message> <elapsed>" form.
			return elapsed === undefined ? this.workingMessage : `${this.workingMessage} ${elapsed}`;
		}
		const parts: string[] = [AGENT_ACTIVITY_LABELS[status.activity]];
		if (elapsed !== undefined) {
			parts.push(elapsed);
		}
		if (status.tokens > 0) {
			parts.push(`${status.direction === "down" ? "↓" : "↑"} ${formatTokenCount(status.tokens)} tokens`);
		}
		return parts.join(" · ");
	}

	private createWorkingLoader(): Loader {
		return new Loader(
			this.ui,
			(spinner) => theme.fg("accent", spinner),
			(text) => theme.fg("muted", text),
			this.getWorkingLoaderMessage(),
			this.workingIndicatorOptions,
		);
	}

	private formatWorkingElapsed(elapsedMs: number): string {
		const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
		if (totalSeconds < 60) {
			return `${totalSeconds}s`;
		}
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		if (minutes < 60) {
			return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
		}
		const hours = Math.floor(minutes / 60);
		const remainingMinutes = minutes % 60;
		if (hours < 24) {
			return `${hours}h ${remainingMinutes.toString().padStart(2, "0")}m ${seconds.toString().padStart(2, "0")}s`;
		}
		const days = Math.floor(hours / 24);
		const remainingHours = hours % 24;
		return `${days}d ${remainingHours.toString().padStart(2, "0")}h ${remainingMinutes.toString().padStart(2, "0")}m ${seconds.toString().padStart(2, "0")}s`;
	}

	private updateWorkingLoaderMessage(): void {
		this.loadingAnimation?.setMessage(this.getWorkingLoaderMessage());
	}

	private startWorkingTimer(): void {
		if (this.workingTimer) {
			clearInterval(this.workingTimer);
		}
		this.workingTimer = setInterval(() => this.updateWorkingLoaderMessage(), 1000);
		this.workingTimer.unref?.();
	}

	// Recover the in-flight run's start from a restored transcript so the elapsed timer survives re-attach.
	private restoreTurnStartFromMessages(messages: readonly AgentMessage[], activeTurnStartedAt?: number): void {
		this.turnStartedAt = undefined;
		if (!this.isAgentStreaming()) return;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (startsAgentRun(message)) {
				this.turnStartedAt = message.timestamp;
			} else if (message.role === "assistant" && message.stopReason !== "toolUse") {
				break;
			}
		}
		// Native snapshots identify the active turn; transcript messages alone can
		// mistake an intermediate assistant response for the previous turn boundary.
		if (Number.isFinite(activeTurnStartedAt)) this.turnStartedAt = activeTurnStartedAt;
		if (this.turnStartedAt !== undefined && this.workingStartedAt !== undefined) {
			this.workingStartedAt = this.turnStartedAt;
			this.updateWorkingLoaderMessage();
		}
	}

	private startWorkingLoader(): void {
		this.stopWorkingLoader();
		this.workingStartedAt = this.connectionState?.activeTurnStartedAt ?? this.turnStartedAt ?? Date.now();
		this.loadingAnimation = this.createWorkingLoader();
		this.statusContainer.addChild(this.loadingAnimation);
		this.startWorkingTimer();
	}

	private stopWorkingLoader(): void {
		if (this.workingTimer) {
			clearInterval(this.workingTimer);
			this.workingTimer = undefined;
		}
		this.workingStartedAt = undefined;
		if (this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.loadingAnimation = undefined;
		}
		this.statusContainer.clear();
	}

	private updateWorkingPulse(): void {
		const active =
			this.isAgentStreaming() ||
			this.chatContainer.children.some(
				(component) => component instanceof ToolExecutionComponent && component.hasRunningBackgroundShell(),
			);
		if (!active) {
			this.stopWorkingPulse();
			return;
		}
		if (!this.pulseTimer) {
			this.pulseTimer = setInterval(() => this.tickWorkingPulse(), WORKING_ICON_INTERVAL_MS);
			this.pulseTimer.unref?.();
		}
	}

	private tickWorkingPulse(): void {
		this.updateWorkingPulse();
		this.pulseFrame += 1;
		setWorkingPulseFrame(this.pulseFrame);
		this.ui.requestRender();
	}

	private stopWorkingPulse(): void {
		if (this.pulseTimer) {
			clearInterval(this.pulseTimer);
			this.pulseTimer = undefined;
		}
	}

	private shouldShowWorkingLoader(): boolean {
		// Background subagents (agent turn done, asyncio tasks still running) would
		// otherwise show a textless spinner; the subagent tree above the loader carries
		// that state, so the loader only shows while the main agent is itself streaming.
		return this.workingVisible && this.isAgentStreaming();
	}

	// Reconcile the loader with current state for transitions that fire no live
	// agent_start edge (returning from agents view, resuming mid-stream).
	private startCompactionLoader(
		reason: "manual" | "requested" | "overflow" | "threshold",
		customInstructions?: string,
	): void {
		if (this.settingsManager.getShowTerminalProgress()) {
			this.ui.terminal.setProgress(true);
		}
		// Keep editor active; submissions are queued during compaction.
		// Fully stop the working loader (not just detach) so it isn't orphaned.
		this.stopWorkingLoader();
		this.statusContainer.clear();
		const cancelHint = `(${keyText("app.clear")} to cancel)`;
		const focus = customInstructions ? ` (focus: ${truncateToWidth(customInstructions, 60, "…")})` : "";
		const label =
			reason === "manual"
				? `Compacting context${focus}... ${cancelHint}`
				: reason === "requested"
					? `Agent requested compaction, compacting context${focus}... ${cancelHint}`
					: `${reason === "overflow" ? "Context overflow detected, " : ""}Auto-compacting... ${cancelHint}`;
		this.autoCompactionLoader = new Loader(
			this.ui,
			(spinner) => theme.fg("muted", spinner),
			(text) => theme.fg("muted", text),
			label,
		);
		this.statusContainer.addChild(this.autoCompactionLoader);
		this.ui.requestRender();
	}

	/** Live status for a user-issued /refine, mirroring the compaction loader. */
	private startRefineLoader(): void {
		this.stopWorkingLoader();
		this.statusContainer.clear();
		this.refineLoader = new Loader(
			this.ui,
			(spinner) => theme.fg("muted", spinner),
			(text) => theme.fg("muted", text),
			"Refining continual harness state...",
		);
		this.statusContainer.addChild(this.refineLoader);
		this.ui.requestRender();
	}

	private stopRefineLoader(): void {
		if (!this.refineLoader) return;
		this.discardRefineLoader();
		this.statusContainer.clear();
		this.syncWorkingLoader();
	}

	/** Stops and removes the loader without remounting old-session state. */
	private discardRefineLoader(): void {
		if (!this.refineLoader) return;
		this.refineLoader.stop();
		this.statusContainer.removeChild(this.refineLoader);
		this.refineLoader = undefined;
	}

	private syncWorkingLoader(): void {
		// A compaction that started before this client attached (or while another
		// view was open) has no start-event edge; restore its loader from state.
		if (!this.autoCompactionLoader && this.isAgentCompacting()) {
			this.startCompactionLoader("manual");
			return;
		}
		// Compaction/retry own the status container while active; don't fight them.
		if (this.autoCompactionLoader || this.retryLoader) {
			return;
		}
		// Remount the refine loader if another owner (e.g. a compaction) cleared it.
		if (this.refineLoader) {
			if (!this.statusContainer.children.includes(this.refineLoader)) {
				this.statusContainer.clear();
				this.statusContainer.addChild(this.refineLoader);
			}
			return;
		}
		if (this.shouldShowWorkingLoader()) {
			// A bare `loadingAnimation != null` check isn't proof it's on screen:
			// other paths clear statusContainer without nulling it, orphaning the
			// loader. Re-attach unless it is actually mounted.
			if (!this.loadingAnimation || !this.statusContainer.children.includes(this.loadingAnimation)) {
				this.startWorkingLoader();
			}
		} else if (this.loadingAnimation) {
			this.stopWorkingLoader();
		}
		this.ui.requestRender();
	}

	private setWorkingVisible(visible: boolean): void {
		this.workingVisible = visible;
		if (!visible) {
			this.stopWorkingLoader();
			this.ui.requestRender();
			return;
		}
		if (this.shouldShowWorkingLoader() && !this.loadingAnimation) {
			this.statusContainer.clear();
			this.startWorkingLoader();
		}
		this.ui.requestRender();
	}

	private setWorkingIndicator(options?: LoaderIndicatorOptions): void {
		this.workingIndicatorOptions = options;
		this.loadingAnimation?.setIndicator(options);
		this.ui.requestRender();
	}

	private setHiddenThinkingLabel(_label?: string): void {
		// Retain the extension/daemon UI hook; conversation thinking no longer has a heading.
	}

	private setExtensionWidget(
		key: string,
		content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void {
		const placement = options?.placement ?? "aboveEditor";
		const removeExisting = (map: Map<string, Component & { dispose?(): void }>) => {
			const existing = map.get(key);
			if (existing?.dispose) existing.dispose();
			map.delete(key);
		};

		removeExisting(this.extensionWidgetsAbove);
		removeExisting(this.extensionWidgetsBelow);

		if (content === undefined) {
			this.renderWidgets();
			return;
		}

		let component: Component & { dispose?(): void };

		if (Array.isArray(content)) {
			const container = new Container();
			for (const line of content.slice(0, InteractiveMode.MAX_WIDGET_LINES)) {
				container.addChild(new Text(line, 1, 0));
			}
			if (content.length > InteractiveMode.MAX_WIDGET_LINES) {
				container.addChild(new Text(theme.fg("muted", "... (widget truncated)"), 1, 0));
			}
			component = container;
		} else {
			component = content(this.ui, theme);
		}

		const targetMap = placement === "belowEditor" ? this.extensionWidgetsBelow : this.extensionWidgetsAbove;
		targetMap.set(key, component);
		this.renderWidgets();
	}

	private clearExtensionWidgets(): void {
		for (const widget of this.extensionWidgetsAbove.values()) {
			widget.dispose?.();
		}
		for (const widget of this.extensionWidgetsBelow.values()) {
			widget.dispose?.();
		}
		this.extensionWidgetsAbove.clear();
		this.extensionWidgetsBelow.clear();
		this.renderWidgets();
	}

	private resetExtensionUI(): void {
		this.closeConfigurationMenu?.();
		this.cancelActiveConnectionExtensionUiRequests();
		this.closeScheduledManager();
		this.closeShellActivity();
		if (this.extensionSelector) {
			this.hideExtensionSelector();
		}
		if (this.extensionInput) {
			this.hideExtensionInput();
		}
		if (this.extensionEditor) {
			this.hideExtensionEditor();
		}
		this.ui.hideOverlay();
		this.clearExtensionTerminalInputListeners();
		this.setExtensionFooter(undefined);
		this.setExtensionHeader(undefined);
		this.clearExtensionWidgets();
		this.footerDataProvider.clearExtensionStatuses();
		this.footer.invalidate();
		this.autocompleteProviderWrappers = [];
		this.setCustomEditorComponent(undefined);
		this.setupAutocompleteProvider();
		this.defaultEditor.onExtensionShortcut = undefined;
		this.updateTerminalTitle();
		this.workingMessage = undefined;
		this.workingVisible = true;
		this.setWorkingIndicator();
		if (this.loadingAnimation) {
			this.updateWorkingLoaderMessage();
		}
	}

	private static readonly MAX_WIDGET_LINES = 10;

	private renderWidgets(): void {
		if (!this.widgetContainerAbove || !this.widgetContainerBelow) return;
		this.renderWidgetContainer(this.widgetContainerAbove, this.extensionWidgetsAbove, true);
		this.renderWidgetContainer(this.widgetContainerBelow, this.extensionWidgetsBelow, false);
		this.ui.requestRender();
	}

	private renderRecap(): void {
		if (!this.recapContainer) return;
		this.recapContainer.clear();
		this.recapContainer.addChild(
			new PromptContextLine(
				() => this.sessionRecap,
				(maxWidth) => this.getPromptContextLabel(maxWidth),
			),
		);
		this.ui.requestRender();
	}

	private renderWidgetContainer(
		container: Container,
		widgets: Map<string, Component & { dispose?(): void }>,
		leadingSpacer: boolean,
	): void {
		container.clear();

		if (widgets.size === 0) {
			return;
		}

		if (leadingSpacer) {
			container.addChild(new Spacer(1));
		}
		for (const component of widgets.values()) {
			container.addChild(component);
		}
	}

	private setExtensionFooter(
		factory:
			| ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void {
		if (this.customFooter?.dispose) {
			this.customFooter.dispose();
		}

		if (this.customFooter) {
			this.footerSlot.removeChild(this.customFooter);
		} else {
			this.footerSlot.removeChild(this.footer);
		}

		if (factory) {
			this.customFooter = factory(this.ui, theme, this.footerDataProvider);
			this.footerSlot.addChild(this.customFooter);
		} else {
			this.customFooter = undefined;
			this.footerSlot.addChild(this.footer);
		}

		this.ui.requestRender();
	}

	private setExtensionHeader(factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
		// Header may not be initialized yet if called during early initialization
		if (!this.builtInHeader) {
			return;
		}

		if (this.customHeader?.dispose) {
			this.customHeader.dispose();
		}

		// Find the index of the current header in the header container
		const currentHeader = this.customHeader || this.builtInHeader;
		const index = this.headerContainer.children.indexOf(currentHeader);

		if (factory) {
			this.customHeader = factory(this.ui, theme);
			if (isExpandable(this.customHeader)) {
				this.customHeader.setExpanded(this.toolOutputExpanded);
			}
			if (index !== -1) {
				this.headerContainer.children[index] = this.customHeader;
			} else {
				// If not found (e.g. builtInHeader was never added), add at the top
				this.headerContainer.children.unshift(this.customHeader);
			}
		} else {
			this.customHeader = undefined;
			if (isExpandable(this.builtInHeader)) {
				this.builtInHeader.setExpanded(this.toolOutputExpanded);
			}
			if (index !== -1) {
				this.headerContainer.children[index] = this.builtInHeader;
			}
		}

		this.ui.requestRender();
	}

	private addExtensionTerminalInputListener(
		handler: (data: string) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		const unsubscribe = this.ui.addInputListener(handler);
		this.extensionTerminalInputUnsubscribers.add(unsubscribe);
		return () => {
			unsubscribe();
			this.extensionTerminalInputUnsubscribers.delete(unsubscribe);
		};
	}

	private clearExtensionTerminalInputListeners(): void {
		for (const unsubscribe of this.extensionTerminalInputUnsubscribers) {
			unsubscribe();
		}
		this.extensionTerminalInputUnsubscribers.clear();
	}

	private createExtensionUIContext(): ExtensionUIContext {
		return {
			select: (title, options, opts) => this.showExtensionSelector(title, options, opts),
			confirm: (title, message, opts) => this.showExtensionConfirm(title, message, opts),
			input: (title, placeholder, opts) => this.showExtensionInput(title, placeholder, opts),
			notify: (message, type) => this.showExtensionNotify(message, type),
			onTerminalInput: (handler) => this.addExtensionTerminalInputListener(handler),
			setStatus: (key, text) => this.setExtensionStatus(key, text),
			setWorkingMessage: (message) => {
				this.workingMessage = message;
				if (this.loadingAnimation) {
					this.updateWorkingLoaderMessage();
				}
			},
			setWorkingVisible: (visible) => this.setWorkingVisible(visible),
			setWorkingIndicator: (options) => this.setWorkingIndicator(options),
			setHiddenThinkingLabel: (label) => this.setHiddenThinkingLabel(label),
			setWidget: (key, content, options) => this.setExtensionWidget(key, content, options),
			setFooter: (factory) => this.setExtensionFooter(factory),
			setHeader: (factory) => this.setExtensionHeader(factory),
			setTitle: (title) => this.ui.terminal.setTitle(title),
			custom: (factory, options) => this.showExtensionCustom(factory, options),
			pasteToEditor: (text) => this.editor.handleInput(`\x1b[200~${text}\x1b[201~`),
			setEditorText: (text) => this.editor.setText(text),
			getEditorText: () => this.editor.getExpandedText?.() ?? this.editor.getText(),
			editor: (title, prefill) => this.showExtensionEditor(title, prefill),
			addAutocompleteProvider: (factory) => {
				this.autocompleteProviderWrappers.push(factory);
				this.setupAutocompleteProvider();
			},
			setEditorComponent: (factory) => this.setCustomEditorComponent(factory),
			getEditorComponent: () => this.editorComponentFactory,
			get theme() {
				return theme;
			},
			getAllThemes: () => getAvailableThemesWithPaths(),
			getTheme: (name) => getThemeByName(name),
			setTheme: (themeOrName) => {
				if (themeOrName instanceof Theme) {
					setThemeInstance(themeOrName);
					this.ui.requestRender();
					return { success: true };
				}
				const result = setTheme(themeOrName, true);
				if (result.success) {
					if (this.settingsManager.getTheme() !== themeOrName) {
						this.settingsManager.setTheme(themeOrName);
					}
					this.ui.requestRender();
				}
				return result;
			},
			getToolsExpanded: () => this.toolOutputExpanded,
			setToolsExpanded: (expanded) => this.setToolsExpanded(expanded),
		};
	}

	private showExtensionSelector(
		title: string,
		options: string[],
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			this.extensionDialogQueue.run(() => {
				if (opts?.signal?.aborted) {
					resolve(undefined);
					this.extensionDialogQueue.release();
					return;
				}

				const onAbort = () => {
					resolve(undefined);
					this.hideExtensionSelector();
				};
				opts?.signal?.addEventListener("abort", onAbort, { once: true });

				this.extensionSelector = new ExtensionSelectorComponent(
					title,
					options,
					(option) => {
						opts?.signal?.removeEventListener("abort", onAbort);
						resolve(option);
						this.hideExtensionSelector();
					},
					() => {
						opts?.signal?.removeEventListener("abort", onAbort);
						resolve(undefined);
						this.hideExtensionSelector();
					},
					{
						tui: this.ui,
						timeout: opts?.timeout,
						// Never silently drop user input while a modal dialog has
						// focus: typed/pasted text is buffered and replayed into
						// the composer when the dialog closes. Without this, a
						// paste during an approval dialog vanished entirely.
						// Enter must not confirm the dialog while the user is
						// mid-composition: buffered text means they believe they
						// are typing in the composer, so Enter submits the
						// buffered text as a chat message (queued/steered when a
						// turn is active) and the dialog stays open for an
						// explicit decision. Before this, typing a message
						// during an approval dialog and pressing Enter silently
						// approved the gated command and left the message as an
						// unsent draft.
						onConfirmIntent: () => {
							const buffered = this.pendingDialogInput;
							if (!buffered) return false;
							this.pendingDialogInput = "";
							const submit = this.editor.onSubmit?.(buffered.trim());
							if (submit) {
								submit.catch((error) =>
									this.showError(error instanceof Error ? error.message : String(error)),
								);
							}
							return true;
						},
						onUnhandledInput: (text) => {
							// Reject anything carrying a control character:
							// unrecognized special keys arrive as raw escape
							// sequences (Home "\x1b[H", PageUp "\x1b[5~")
							// whose letters and brackets would otherwise land
							// in the composer as garbage after the dialog.
							if (
								text.length > 0 &&
								!/\p{C}/u.test(text) &&
								/[\p{L}\p{N}\p{P}\p{S} ]/u.test(text)
							) {
								this.pendingDialogInput += text;
							}
						},
					},
				);

				this.editorContainer.clear();
				this.editorContainer.addChild(this.extensionSelector);
				this.ui.setFocus(this.extensionSelector);
				this.ui.requestRender();
			});
		});
	}

	private hideExtensionSelector(): void {
		this.extensionSelector?.dispose();
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionSelector = undefined;
		this.ui.setFocus(this.editor);
		if (this.pendingDialogInput.length > 0) {
			const buffered = this.pendingDialogInput;
			this.pendingDialogInput = "";
			const current = this.editor.getText();
			this.editor.setText(current + buffered);
		}
		this.ui.requestRender();
		this.extensionDialogQueue.release();
	}

	private async showExtensionConfirm(
		title: string,
		message: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<boolean> {
		const result = await this.showExtensionSelector(`${title}\n${message}`, ["Yes", "No"], opts);
		return result === "Yes";
	}

	private async promptForMissingSessionCwd(error: MissingSessionCwdError): Promise<string | undefined> {
		const confirmed = await this.showExtensionConfirm(
			"Session cwd not found",
			formatMissingSessionCwdPrompt(error.issue),
		);
		return confirmed ? error.issue.fallbackCwd : undefined;
	}

	private showExtensionInput(
		title: string,
		placeholder?: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			this.extensionDialogQueue.run(() => {
				if (opts?.signal?.aborted) {
					resolve(undefined);
					this.extensionDialogQueue.release();
					return;
				}

				const onAbort = () => {
					resolve(undefined);
					this.hideExtensionInput();
				};
				opts?.signal?.addEventListener("abort", onAbort, { once: true });

				this.extensionInput = new ExtensionInputComponent(
					title,
					placeholder,
					(value) => {
						opts?.signal?.removeEventListener("abort", onAbort);
						resolve(value);
						this.hideExtensionInput();
					},
					() => {
						opts?.signal?.removeEventListener("abort", onAbort);
						resolve(undefined);
						this.hideExtensionInput();
					},
					{ tui: this.ui, timeout: opts?.timeout },
				);

				this.editorContainer.clear();
				this.editorContainer.addChild(this.extensionInput);
				this.ui.setFocus(this.extensionInput);
				this.ui.requestRender();
			});
		});
	}

	private hideExtensionInput(): void {
		this.extensionInput?.dispose();
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionInput = undefined;
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
		this.extensionDialogQueue.release();
	}

	private showExtensionEditor(
		title: string,
		prefill?: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			this.extensionDialogQueue.run(() => {
				if (opts?.signal?.aborted) {
					resolve(undefined);
					this.extensionDialogQueue.release();
					return;
				}

				const onAbort = () => {
					resolve(undefined);
					this.hideExtensionEditor();
				};
				opts?.signal?.addEventListener("abort", onAbort, { once: true });

				this.extensionEditor = new ExtensionEditorComponent(
					this.ui,
					this.keybindings,
					title,
					prefill,
					(value) => {
						opts?.signal?.removeEventListener("abort", onAbort);
						resolve(value);
						this.hideExtensionEditor();
					},
					() => {
						opts?.signal?.removeEventListener("abort", onAbort);
						resolve(undefined);
						this.hideExtensionEditor();
					},
				);

				this.editorContainer.clear();
				this.editorContainer.addChild(this.extensionEditor);
				this.ui.setFocus(this.extensionEditor);
				this.ui.requestRender();
			});
		});
	}

	private hideExtensionEditor(): void {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionEditor = undefined;
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
		this.extensionDialogQueue.release();
	}

	private setCustomEditorComponent(factory: EditorFactory | undefined): void {
		this.editorComponentFactory = factory;
		// Snapshot the current editor before replacing it. Paste markers are only
		// meaningful while their originating editor still owns the paste snapshot.
		const currentEditor = this.editor;
		const currentPromptStash = this.snapshotPromptStashFrom(currentEditor, currentEditor.getText());

		this.editorContainer.clear();

		if (factory) {
			// Create the custom editor with tui, theme, and keybindings
			const newEditor = factory(this.ui, getEditorTheme(), this.keybindings);

			// Restore before wiring the shared onChange callback: setText may emit a
			// change, and an empty custom editor cannot reconstruct the old snapshot.
			const canRestorePasteSnapshot =
				currentPromptStash.pasteSnapshot === undefined || newEditor.restorePasteSnapshot !== undefined;
			newEditor.setText(
				canRestorePasteSnapshot
					? currentPromptStash.text
					: (currentPromptStash.expandedText ?? currentPromptStash.text),
			);
			if (currentPromptStash.pasteSnapshot && newEditor.restorePasteSnapshot) {
				newEditor.restorePasteSnapshot(currentPromptStash.pasteSnapshot);
			}

			// Wire up callbacks from the default editor. onChange snapshots the
			// active editor while it still owns paste markers and attachments, so
			// submit remains exact even when an editor clears before calling onSubmit.
			newEditor.onSubmit = this.defaultEditor.onSubmit;
			newEditor.onChange = this.defaultEditor.onChange;

			// Copy appearance settings if supported
			if (newEditor.borderColor !== undefined) {
				newEditor.borderColor = this.defaultEditor.borderColor;
			}
			if (newEditor.setPaddingX !== undefined) {
				newEditor.setPaddingX(this.defaultEditor.getPaddingX());
			}

			// Set autocomplete if supported
			if (newEditor.setAutocompleteProvider && this.autocompleteProvider) {
				newEditor.setAutocompleteProvider(this.autocompleteProvider);
			}

			// If extending CustomEditor, copy app-level handlers
			// Use duck typing since instanceof fails across jiti module boundaries
			const customEditor = newEditor as unknown as Record<string, unknown>;
			if ("actionHandlers" in customEditor && customEditor.actionHandlers instanceof Map) {
				if (!customEditor.onEscape) {
					customEditor.onEscape = () => this.defaultEditor.onEscape?.();
				}
				if (!customEditor.onCtrlD) {
					customEditor.onCtrlD = () => this.defaultEditor.onCtrlD?.();
				}
				if (!customEditor.onPasteImage) {
					customEditor.onPasteImage = () => this.defaultEditor.onPasteImage?.();
				}
				if (!customEditor.onMoveBelowPrompt) {
					customEditor.onMoveBelowPrompt = () => this.defaultEditor.onMoveBelowPrompt?.();
				}
				if (!customEditor.onAgentsBack) {
					customEditor.onAgentsBack = () => this.defaultEditor.onAgentsBack?.();
				}
				if (!customEditor.onExtensionShortcut) {
					customEditor.onExtensionShortcut = (data: string) => this.defaultEditor.onExtensionShortcut?.(data);
				}
				// Copy action handlers (clear, suspend, model switching, etc.)
				for (const [action, handler] of this.defaultEditor.actionHandlers) {
					(customEditor.actionHandlers as Map<string, () => void>).set(action, handler);
				}
			}

			this.editor = newEditor;
		} else {
			// Restore the default editor with the same rich snapshot (or expanded
			// fallback text if this editor implementation cannot restore it).
			const canRestorePasteSnapshot =
				currentPromptStash.pasteSnapshot === undefined || this.defaultEditor.restorePasteSnapshot !== undefined;
			this.defaultEditor.setText(
				canRestorePasteSnapshot
					? currentPromptStash.text
					: (currentPromptStash.expandedText ?? currentPromptStash.text),
			);
			if (currentPromptStash.pasteSnapshot && this.defaultEditor.restorePasteSnapshot) {
				this.defaultEditor.restorePasteSnapshot(currentPromptStash.pasteSnapshot);
			}
			this.editor = this.defaultEditor;
		}
		this.latestEditorPromptStash = currentPromptStash;

		this.editorContainer.addChild(this.editor as Component);
		this.ui.setFocus(this.editor as Component);
		this.ui.requestRender();
	}

	private showExtensionNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.showError(message);
		} else if (type === "warning") {
			this.showWarning(message);
		} else {
			this.showStatus(message);
		}
	}

	/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
	private async showExtensionCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T> {
		const savedText = this.editor.getText();
		const isOverlay = options?.overlay ?? false;

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.editor.setText(savedText);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		return new Promise((resolve, reject) => {
			let component: Component & { dispose?(): void };
			let closed = false;

			const close = (result: T) => {
				if (closed) return;
				closed = true;
				if (isOverlay) this.ui.hideOverlay();
				else restoreEditor();
				// Note: both branches above already call requestRender
				resolve(result);
				try {
					component?.dispose?.();
				} catch {
					/* ignore dispose errors */
				}
			};

			Promise.resolve(factory(this.ui, theme, this.keybindings, close))
				.then((c) => {
					if (closed) return;
					component = c;
					if (isOverlay) {
						// Resolve overlay options - can be static or dynamic function
						const resolveOptions = (): OverlayOptions | undefined => {
							if (options?.overlayOptions) {
								const opts =
									typeof options.overlayOptions === "function"
										? options.overlayOptions()
										: options.overlayOptions;
								return opts;
							}
							// Fallback: use component's width property if available
							const w = (component as { width?: number }).width;
							return w ? { width: w } : undefined;
						};
						const handle = this.ui.showOverlay(component, resolveOptions());
						// Expose handle to caller for visibility control
						options?.onHandle?.(handle);
					} else {
						this.editorContainer.clear();
						this.editorContainer.addChild(component);
						this.ui.setFocus(component);
						this.ui.requestRender();
					}
				})
				.catch((err) => {
					if (closed) return;
					if (!isOverlay) restoreEditor();
					reject(err);
				});
		});
	}

	/**
	 * Show an extension error in the UI.
	 */
	private showExtensionError(extensionPath: string, error: string, stack?: string): void {
		const errorMsg = `Extension "${extensionPath}" error: ${error}`;
		const errorText = new Text(theme.fg("error", errorMsg), 1, 0);
		this.chatContainer.addChild(errorText);
		if (stack) {
			// Show stack trace in dim color, indented
			const stackLines = stack
				.split("\n")
				.slice(1) // Skip first line (duplicates error message)
				.map((line) => theme.fg("dim", `  ${line.trim()}`))
				.join("\n");
			if (stackLines) {
				this.chatContainer.addChild(new Text(stackLines, 1, 0));
			}
		}
		this.ui.requestRender();
	}

	private setupKeyHandlers(): void {
		this.defaultEditor.getHeaderLine = () => this.getQueueSelectionHeader();
		this.defaultEditor.followUp = new FollowUpSuggestion(() =>
			this.editor === this.defaultEditor && !this.hasInterruptibleWork() && !this.sideQuestionEvent &&
			this.connectionState?.goal?.status !== "active" &&
			!this.queueSelection.isBrowsing && !this.getQueuedActionCount() && !this.connectionState?.turnRecovery,
		);
		// Set up handlers on defaultEditor - they use this.editor for text access
		// so they work correctly regardless of which editor is active
		this.defaultEditor.onEscape = () => {
			this.handleEscape();
		};

		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onAction("app.interrupt", () => this.handleInterruptKey());
		this.defaultEditor.onAction("app.shortcuts", () => this.showShortcutGuide());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onAction("app.suspend", () => this.handleCtrlZ());

		// Global debug handler on TUI (works regardless of focus)
		this.ui.onDebug = () => {
			void this.handleDebugCommand();
		};
		this.defaultEditor.onAction("app.model.select", () => this.showModelSelector());
		this.defaultEditor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
		this.defaultEditor.onAction("app.subagents.focus", () => this.focusSubagentSummary());
		this.defaultEditor.onAction("app.heartbeats.open", () => {
			void this.showScheduledManager();
		});
		this.defaultEditor.onAction("app.editor.external", () => this.openExternalEditor());
		this.defaultEditor.onAction("app.prompt.stash", () => this.handlePromptStash());
		this.defaultEditor.onAction("app.message.followUp", () => this.handleFollowUp());
		this.defaultEditor.onAction("app.message.navigateOlder", () => this.browseQueueSelection(-1));
		this.defaultEditor.onAction("app.message.navigateNewer", () => this.browseQueueSelection(1));
		this.defaultEditor.onAction("app.message.moveEarlier", () => this.moveQueueSelection(-1));
		this.defaultEditor.onAction("app.message.moveLater", () => this.moveQueueSelection(1));
		this.defaultEditor.onAction("app.session.new", () => this.handleClearCommand());
		this.defaultEditor.onAction("app.session.tree", () => {
			void this.showTreeSelector();
		});
		this.defaultEditor.onAction("app.session.fork", () => {
			void this.showUserMessageSelector();
		});
		this.defaultEditor.onAction("app.session.resume", () => {
			void this.requestAgentsView();
		});
		this.defaultEditor.onAgentsBack = () => this.handleAgentsBack();
		this.defaultEditor.onMoveBelowPrompt = () => this.focusSubagentSummary();

		this.defaultEditor.onChange = (text: string) => {
			this.defaultEditor.followUp?.dismiss();
			if (!this.isApplyingQueueSelectionText && !this.pendingQueueEdit) this.queueFeedback = undefined;
			if (text.length > 0 && !this.isApplyingQueueSelectionText) {
				this.latestEditorPromptStash = this.snapshotPromptStashFrom(this.editor, text);
			}
			if (this.escapeRepeatAction && !this.isApplyingQueueSelectionText) {
				this.clearEscapeRepeat();
			}
			if (text.length > 0) {
				this.clearCtrlCExitHint();
			}
		};

		this.defaultEditor.onPasteImage = () => {
			this.handleClipboardImagePaste();
		};
	}

	private snapshotPromptStashFrom(editor: EditorComponent, text: string): PromptStash {
		const pasteSnapshot = editor.getPasteSnapshot?.();
		const images = this.getPromptStashImages(text);
		return {
			text,
			expandedText: pasteSnapshot ? (editor.getExpandedText?.() ?? text) : undefined,
			pasteSnapshot,
			...(images.length > 0 ? { images } : {}),
		};
	}

	private snapshotPromptStash(text: string): PromptStash {
		return this.snapshotPromptStashFrom(this.editor, text);
	}

	private restorePromptStashOnOpen(): void {
		if (!this.promptStash?.restoreOnOpen) return;
		// Land the restore notice in its own status block: init may have just posted
		// a notice (e.g. compaction) that showStatus would otherwise replace.
		this.lastStatusText = undefined;
		this.lastStatusSpacer = undefined;
		this.restorePromptStashIfEditorEmpty();
	}

	private stashDraftForAgentsView(): void {
		const text = this.editor.getText();
		if (!text.trim()) return;
		// Head of the durable queue so it restores first on return; an existing
		// manual stash stays queued behind it and keeps its manual-stash semantics.
		const existing = [this.promptStashState.stash, ...(this.promptStashState.queuedStashes ?? [])].filter(
			(stash): stash is PromptStash => stash !== undefined,
		);
		this.promptStashState.stash = { ...this.snapshotPromptStash(text), restoreOnOpen: true };
		this.promptStashState.queuedStashes = existing.length > 0 ? existing : undefined;
	}

	private handlePromptStash(): void {
		const text = this.editor.getText();
		if (!text.trim()) {
			if (!this.restorePromptStashIfEditorEmpty()) {
				this.showStatus("No prompt to stash");
			}
			return;
		}
		if (this.promptStash !== undefined) {
			this.showStatus("Prompt stash already has a draft");
			return;
		}
		this.promptStash = this.snapshotPromptStash(text);
		this.clipboardPasteGeneration++;
		this.editor.setText("");
		this.showStatus("Stashed prompt");
	}

	private restorePromptStashIfEditorEmpty(stash = this.promptStash): boolean {
		if (stash === undefined || this.editor.getText().trim()) {
			return false;
		}
		if (this.promptStash !== stash) {
			return false;
		}
		this.promptStash = this.promptStashState?.queuedStashes?.shift();
		if (this.promptStashState?.queuedStashes?.length === 0) this.promptStashState.queuedStashes = undefined;
		const canRestorePasteSnapshot =
			stash.pasteSnapshot === undefined || this.editor.restorePasteSnapshot !== undefined;
		this.clipboardPasteGeneration++;
		this.editor.setText(canRestorePasteSnapshot ? stash.text : (stash.expandedText ?? stash.text));
		if (stash.pasteSnapshot && this.editor.restorePasteSnapshot) {
			this.editor.restorePasteSnapshot(stash.pasteSnapshot);
		}
		this.latestEditorPromptStash = this.snapshotPromptStash(this.editor.getText());
		this.showStatus("Restored stashed prompt");
		return true;
	}

	private retainSubmittedDraft(
		stash: PromptStash,
		submissionGeneration: number,
		state: PromptStashState = this.promptStashState,
	): void {
		this.retainedSubmissionGenerations.set(stash, submissionGeneration);
		const ordered = [state.stash, ...(state.queuedStashes ?? [])].filter(
			(candidate): candidate is PromptStash => candidate !== undefined,
		);
		const insertAt = ordered.findIndex((candidate) => {
			const generation = this.retainedSubmissionGenerations.get(candidate);
			return generation !== undefined && generation > submissionGeneration;
		});
		ordered.splice(insertAt === -1 ? ordered.length : insertAt, 0, stash);
		state.stash = ordered.shift();
		state.queuedStashes = ordered.length > 0 ? ordered : undefined;
	}

	private retainStartupPromptDrafts(prompts: readonly InteractiveInitialPrompt[]): void {
		// Reserve every marker visible anywhere in the retained batch before assigning
		// any image. This prevents an early prompt's attachment from making a literal
		// marker in a later prompt resolve to the wrong image.
		const reserved = new Set(this.pastedImages.keys());
		for (const stash of [this.promptStash, ...(this.promptStashState.queuedStashes ?? [])]) {
			if (stash) for (const markerId of imageMarkerIds(stash.text)) reserved.add(markerId);
		}
		for (const prompt of prompts) {
			for (const markerId of imageMarkerIds(prompt.text)) reserved.add(markerId);
		}
		for (const markerId of reserved) {
			this.nextImageMarkerId = Math.max(this.nextImageMarkerId, markerId + 1);
		}
		const allocateMarker = () => {
			while (reserved.has(this.nextImageMarkerId)) this.nextImageMarkerId++;
			const markerId = this.nextImageMarkerId++;
			reserved.add(markerId);
			return markerId;
		};

		const retained: PromptStash[] = [];
		for (const prompt of prompts) {
			let text = prompt.text;
			// A startup prompt owns only the images passed with it. Remap literal
			// markers that already name registry data so restoring this draft cannot
			// accidentally attach an old or another prompt's image.
			const literalRemaps = new Map<number, number>();
			for (const markerId of imageMarkerIds(text)) {
				if (this.pastedImages.has(markerId) && !literalRemaps.has(markerId)) {
					literalRemaps.set(markerId, allocateMarker());
				}
			}
			text = remapImageMarkers(text, literalRemaps);

			const images: Array<readonly [number, ImageContent]> = [];
			for (const image of prompt.images ?? []) {
				const markerId = allocateMarker();
				images.push([markerId, image]);
				text += `${text.length > 0 && !/\s$/.test(text) ? " " : ""}${formatImageMarker(markerId)}`;
			}
			retained.push({
				text,
				...(images.length > 0 ? { images } : {}),
			});
			for (const [markerId, image] of images) this.pastedImages.set(markerId, image);
		}

		// Startup drafts form the head of the durable queue. Preserve any older
		// client draft after them, and let submissions released by the barrier append.
		const existing = [this.promptStashState.stash, ...(this.promptStashState.queuedStashes ?? [])].filter(
			(stash): stash is PromptStash => stash !== undefined,
		);
		const ordered = [...retained, ...existing];
		this.promptStashState.stash = ordered.shift();
		this.promptStashState.queuedStashes = ordered.length > 0 ? ordered : undefined;
	}

	private getPromptStashImages(text: string): readonly (readonly [number, ImageContent])[] {
		const images: Array<readonly [number, ImageContent]> = [];
		for (const markerId of imageMarkerIds(text)) {
			const image = this.pastedImages.get(markerId);
			if (image) {
				images.push([markerId, image]);
			}
		}
		return images;
	}

	private async handleClipboardImagePaste(): Promise<void> {
		const editor = this.editor;
		const submissionGeneration = this.inputSubmissionGeneration;
		const sessionGeneration = this.sessionEventGeneration;
		const pasteGeneration = this.clipboardPasteGeneration;
		// Clipboard access and image conversion can finish after a send, session
		// replacement, or shutdown. Never attach an old paste to the new draft.
		const isCurrent = () => !this.activityStopped && !this.isShuttingDown && this.editor === editor &&
			this.inputSubmissionGeneration === submissionGeneration &&
			this.sessionEventGeneration === sessionGeneration &&
			this.clipboardPasteGeneration === pasteGeneration;
		try {
			const image = await readClipboardImage();
			if (!image || !isCurrent()) {
				return;
			}

			// Resize down to the inline image size limit, mirroring the CLI @file
			// path, so large screenshots don't exceed provider limits. Fall back to
			// the raw bytes if resizing is unavailable.
			const raw: ImageContent = {
				type: "image",
				data: Buffer.from(image.bytes).toString("base64"),
				mimeType: image.mimeType,
			};
			const resized = await resizeImage(raw);
			if (!isCurrent()) return;
			const attachment: ImageContent = resized
				? { type: "image", data: resized.data, mimeType: resized.mimeType }
				: raw;

			// Register the image and insert a visible marker. The image is attached to
			// the prompt as multimodal content rather than written to disk, so a vision
			// model receives it directly.
			const markerId = this.nextImageMarkerId++;
			this.rememberPastedImage(markerId, attachment);
			this.editor.insertTextAtCursor?.(formatImageMarker(markerId));
			this.ui.requestRender();

			const model = this.getCurrentModel();
			if (model && !model.input.includes("image")) {
				this.showStatus("Current model does not support images; the attachment will be omitted.");
			}
		} catch {
			// Silently ignore clipboard errors (may not have permission, etc.)
		}
	}

	/**
	 * Thin path extraction only: expand `~` and collect absolute image paths for
	 * Native `LocalImage` inputs. File read/encode belongs on the server.
	 * Supports quoted paths and unquoted absolute paths that contain spaces
	 * (e.g. `C:\Users\…\Screenshot 2026-09-16 192230.png`).
	 */
	private extractLocalImagePathsFromText(text: string): {
		text: string;
		localImages: Array<{ path: string }>;
	} {
		// Preserve every argument for Native command validation, even when a
		// text-only model would normally omit a local image attachment.
		if (/^\/recover(?:\s|$)/iu.test(text.trimStart())) return { text, localImages: [] };
		const ext = String.raw`png|jpe?g|gif|webp`;
		const abs = String.raw`(?:~[/\\]|[A-Za-z]:[/\\]|\/)`;
		// Prefer quoted paths; otherwise allow spaces until an image extension.
		const pattern = new RegExp(
			String.raw`(?:^|[\s])(?:"(${abs}[^"\n<>|*?]+\.(?:${ext}))"|'(${abs}[^'\n<>|*?]+\.(?:${ext}))'|(${abs}(?:[^\s"'\`\n<>|*?]+(?:[ \t]+[^\s"'\`\n<>|*?]+)*)\.(?:${ext})))(?=$|[\s,;:!?.)\]}'"])`,
			"gi",
		);
		const localImages: Array<{ path: string }> = [];
		let out = text;
		const matches = [...text.matchAll(pattern)];
		for (const match of matches.reverse()) {
			const rawPath = match[1] ?? match[2] ?? match[3];
			if (!rawPath) continue;
			const expanded =
				rawPath.startsWith("~/") || rawPath.startsWith("~\\")
					? path.resolve(os.homedir(), rawPath.slice(2))
					: path.resolve(rawPath);
			localImages.unshift({ path: expanded });
			const full = match[0]!;
			const pathOffset = full.indexOf(rawPath);
			let start = match.index! + pathOffset;
			let end = start + rawPath.length;
			// Drop surrounding quotes when the match used a quoted form.
			if (
				start > 0 &&
				(out[start - 1] === '"' || out[start - 1] === "'") &&
				out[end] === out[start - 1]
			) {
				start -= 1;
				end += 1;
			}
			out = `${out.slice(0, start)}${out.slice(end)}`.replace(/[ \t]{2,}/g, " ");
		}
		return { text: out.trim(), localImages };
	}

	/**
	 * Record a pasted image, evicting the oldest entries once the retained bytes
	 * exceed {@link MAX_PASTED_IMAGE_BYTES} so a long session stays bounded. The
	 * just-added image and any whose marker is still referenced (editor or queues)
	 * are never evicted, so a live marker never loses its image.
	 */
	private rememberPastedImage(id: number, image: ImageContent): void {
		this.pastedImages.set(id, image);
		const keep = this.liveImageMarkerIds();
		keep.add(id);
		evictImagesToBudget(this.pastedImages, (img) => img.data.length, MAX_PASTED_IMAGE_BYTES, keep);
	}

	/**
	 * Marker ids still reachable — current editor text, prompt history (recallable
	 * with the up arrow), the compaction queue, and the connection queue. These are
	 * never evicted so a recall or resend never finds a marker with no image.
	 */
	private liveImageMarkerIds(): Set<number> {
		const ids = new Set<number>();
		const add = (text: string) => {
			for (const markerId of imageMarkerIds(text)) {
				ids.add(markerId);
			}
		};
		add(this.editor.getText());
		for (const stash of [this.promptStash, ...(this.promptStashState?.queuedStashes ?? [])]) {
			if (stash) add(stash.text);
		}
		for (const entry of this.editor.getHistory?.() ?? []) {
			add(entry);
		}
		const queue = this.getConnectionQueue();
		for (const msg of [...queue.steering, ...queue.followUp]) {
			add(msg);
		}
		return ids;
	}

	/**
	 * The images whose `[image #N]` markers are present in `text`, or undefined if
	 * none. Read-only: the registry is never cleared here, so deleting a marker
	 * simply drops its image while restoring the marker (undo, history, retry,
	 * dequeue) brings it back. Marker presence in the sent text is the single
	 * source of truth.
	 *
	 * Resolved against the current model: if it has no image input, attachments
	 * are dropped here (matching the paste-time hint) rather than sent and
	 * downgraded downstream.
	 */
	private collectImagesFor(text: string): ImageContent[] | undefined {
		const model = this.getCurrentModel();
		if (model && !model.input.includes("image")) {
			return undefined;
		}
		const images = collectMarkedImages(this.pastedImages, text);
		return images.length > 0 ? images : undefined;
	}

	private hasPastedImagesFor(text: string): boolean {
		return imageMarkerIds(text).some((id) => this.pastedImages.has(id));
	}

	private async handleSideQuestion(question: string): Promise<void> {
		if (!question) {
			this.showWarning("Usage: /btw <question>");
			return;
		}
		if (this.activeSideQuestionId) {
			this.showWarning("Wait for the current side question to finish or cancel it first.");
			return;
		}

		// Turns already answered in the open pane seed the follow-up's context.
		const previousTurns = this.sideQuestionTurns
			.filter((turn) => turn.answer)
			.map((turn) => ({ question: turn.question, answer: turn.answer }));
		const event: AgentConnectionSideQuestionEvent = {
			id: randomUUID(),
			question,
			answer: "",
			status: "running",
		};
		this.activeSideQuestionId = event.id;
		this.sideQuestionEvent = event;
		this.sideQuestionTurns.push(event);
		if (this.sideQuestionComponent) {
			this.sideQuestionComponent.addTurn(event);
		} else {
			this.sideQuestionComponent = new SideQuestionComponent(event, this.settingsManager.getEditorPaddingX());
			this.sideQuestionComponent.setExpanded(this.toolOutputExpanded);
			this.sideQuestionContainer.addChild(new Spacer(1));
			this.sideQuestionContainer.addChild(this.sideQuestionComponent);
		}
		this.ui.requestRender();

		try {
			await this.agentConnection.startSideQuestion(
				event.id,
				question,
				previousTurns.length > 0 ? previousTurns : undefined,
			);
		} catch (error) {
			this.handleSideQuestionEvent({
				...event,
				status: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private handleSideQuestionEvent(event: AgentConnectionSideQuestionEvent): void {
		if (event.id === this.activeSideQuestionId && event.status !== "running") {
			this.activeSideQuestionId = undefined;
		}
		if (event.id !== this.sideQuestionEvent?.id || !this.sideQuestionComponent) {
			return;
		}
		this.sideQuestionEvent = event;
		const turnIndex = this.sideQuestionTurns.findIndex((turn) => turn.id === event.id);
		if (turnIndex !== -1) {
			this.sideQuestionTurns[turnIndex] = event;
		}
		this.sideQuestionComponent.update(event);
		this.ui.requestRender();
	}

	private finishSideQuestionBash(
		event: Extract<AgentConnectionSessionEvent, { type: "bash_end" }>,
		rawOutput: string,
	): void {
		// Release the pane's running state before any early return so the cancel
		// hint cannot stay stuck if the pending state was already cleared.
		this.sideQuestionComponent?.finishBash();
		const bash = this.sideQuestionBash;
		if (!bash) {
			return;
		}
		this.sideQuestionBash = undefined;
		// The pane already rendered the run; this only seeds follow-up turns.
		if (!bash.seedTranscript || event.cancelled || event.errorMessage) {
			return;
		}
		const truncation = truncateTail(rawOutput);
		const output = truncation.content.replace(/\n+$/, "");
		this.sideQuestionTurns.push({
			id: `side-bash-${randomUUID()}`,
			question: bash.input,
			answer: bashOutputToText({
				output,
				exitCode: event.exitCode,
				cancelled: false,
				truncated: event.truncated || truncation.truncated,
				fullOutputPath: event.fullOutputPath,
			}),
			status: "complete",
		});
	}

	private clearSideQuestion(options: { abort?: boolean } = {}): void {
		const event = this.sideQuestionEvent;
		if (options.abort && event?.status === "running") {
			this.abortSideQuestion(event.id);
		}
		if (this.sideQuestionBash) {
			// A side-conversation bash run dies with its pane. Its bash_* events may
			// still be in flight (even bash_start), so swallow them until bash_end.
			const ownsRunningBash = this.sideQuestionBashComponent !== undefined;
			this.sideQuestionBashDiscarded = this.sideQuestionBash.runId;
			this.sideQuestionBash = undefined;
			this.sideQuestionBashComponent = undefined;
			// abort_bash is session-scoped. Before our matching bash_start arrives,
			// another client may own the slot, so only abort a run we have observed.
			if (ownsRunningBash) {
				void this.agentConnection.abortBash().catch(() => undefined);
			}
		}
		this.sideQuestionEvent = undefined;
		this.sideQuestionTurns = [];
		this.sideQuestionComponent = undefined;
		this.sideQuestionContainer.clear();
		if (this.isInitialized) {
			this.ui.requestRender();
		}
	}

	private resetSideQuestion(): void {
		this.clearSideQuestion({ abort: true });
		this.activeSideQuestionId = undefined;
	}

	private abortSideQuestion(id: string, reportError = false): void {
		void this.agentConnection
			.abortSideQuestion(id)
			.then((aborted) => {
				if (!aborted && this.activeSideQuestionId === id) {
					this.activeSideQuestionId = undefined;
				}
			})
			.catch((error) => {
				if (reportError) {
					this.showError(error instanceof Error ? error.message : String(error));
				}
			});
	}

	private async renderTreeNavigation(result: { editorText?: string }): Promise<void> {
		const generation = ++this.treeNavigationRenderGeneration;
		const sessionGeneration = this.sessionEventGeneration;
		// A second navigation can finish while the first snapshot is loading.
		// Serialize transcript replacement, and discard stale editor/status updates.
		const render = this.sessionEventQueue.then(async () => {
			if (generation !== this.treeNavigationRenderGeneration || sessionGeneration !== this.sessionEventGeneration) return;
			this.clearSideQuestion({ abort: true });
			this.chatContainer.clear();
			await this.renderInitialMessages();
			if (generation !== this.treeNavigationRenderGeneration || sessionGeneration !== this.sessionEventGeneration) return;
			if (result.editorText && !this.editor.getText().trim()) {
				this.clipboardPasteGeneration++;
				this.editor.setText(result.editorText);
			}
			this.showStatus("Navigated to selected point");
			// Replace visible rows from the abandoned path, rather than append.
			this.ui.requestRender(true);
		});
		this.sessionEventQueue = render.catch(() => {});
		await render;
	}

	private setupEditorSubmitHandler(): void {
		this.defaultEditor.onBeforeSubmit = () => {
			if (this.queueSelection?.isStale) return true;
			const selected = this.queueSelection?.selected;
			return selected !== undefined && (this.pendingQueueEdit !== undefined || selected.waitingReadOnly === true);
		};
		this.defaultEditor.onSubmit = async (text: string) => {
			const streamingBehavior = this.submittedInputBehavior;
			this.submittedInputBehavior = "steer";
			if (this.queueSelection?.isStale) {
				this.setEditorTextFromQueueSelection(text);
				return;
			}
			const selected = this.queueSelection?.selected;
			if (selected && (this.pendingQueueEdit || selected.waitingReadOnly)) {
				this.setEditorTextFromQueueSelection(text);
				return;
			}
			if (selected) {
				try {
					await this.applyQueueSelection(text);
				} catch (error) {
					this.showError(error instanceof Error ? error.message : String(error));
				}
				return;
			}
			this.queueFeedback = undefined;
			text = text.trim();
			if (!text) return;
			const submissionGeneration = ++this.inputSubmissionGeneration;
			this.inputSubmissionsPending++;
			this.clearShortcutGuide();
			// A barrier wait can resume after /new repointed the live session fields.
			const submissionStashState = this.promptStashState;
			const submissionSessionId = this.promptStashSessionId;
			const promptStashToRestore = this.promptStash;
			const liveEditorText = this.editor.getText();
			const submittedDraft =
				this.pendingSubmittedPromptStash ??
				(liveEditorText.trim() ? this.snapshotPromptStash(liveEditorText) : this.latestEditorPromptStash);
			this.pendingSubmittedPromptStash = undefined;
			let restorePromptStashAfterSubmit = true;
			let submissionOutcome: StartupPromptBarrierOutcome = "admitted";

			try {
				const slashCommand = parseSlashCommand(text);
				// Host-owned builtins (e.g. Devo /traces) are not executed locally;
				// they fall through to agentConnection.prompt() as plain text.
				const commandName =
					slashCommand && !this.isExcludedBuiltinCommand(slashCommand.name)
						? resolveBuiltinSlashCommandName(slashCommand.name)
						: undefined;
				const commandArgs = slashCommand?.args ?? "";
				const canonicalCommandText = commandName ? `/${commandName}${commandArgs ? ` ${commandArgs}` : ""}` : text;

				// Slash commands are disabled while a side conversation is open: they
				// act on the main session, which is confusing mid-side-chat. The notice
				// renders as a pane response and never reaches the model. A reply that
				// merely starts with "/" (e.g. an absolute path) is not a command and
				// falls through to the side-conversation capture below.
				if (
					this.sideQuestionComponent &&
					slashCommand !== undefined &&
					(isBuiltinSlashCommandName(slashCommand.name) ||
						this.connectionCommands.some((command) => command.name === slashCommand.name))
				) {
					this.editor.addToHistory?.(text);
					this.sideQuestionComponent.addTurn({
						id: `side-notice-${randomUUID()}`,
						question: text,
						answer:
							"Slash commands are not available in side conversations. Press esc to return to the main thread.",
						status: "complete",
					});
					this.ui.requestRender();
					return;
				}
				if (commandName) {
					void captureAgentCommandUsed({
						agentDir: getAgentDir(),
						settingsManager: this.settingsManager,
						commandName,
					}).catch(() => {});
				}

				if (commandName === "btw") {
					this.editor.setText("");
					await this.handleSideQuestion(commandArgs);
					return;
				}
				if (commandName === "settings" && !commandArgs) {
					await this.showSettingsSelector();
					this.editor.setText("");
					return;
				}
				if (commandName === "model") {
					const searchTerm = commandArgs || undefined;
					this.editor.setText("");
					await this.handleModelCommand(searchTerm);
					return;
				}
				if (commandName === "effort") {
					this.editor.setText("");
					this.handleEffortCommand(commandArgs);
					return;
				}
				if (commandName === "permissions") {
					this.editor.setText("");
					if (PERMISSIONS_COMMAND_ENABLED) {
						await this.handlePermissionCommand(commandArgs);
					} else {
						this.showStatus("/permissions is temporarily unavailable");
					}
					return;
				}
				if (commandName === "fast") {
					this.editor.setText("");
					if (commandArgs) {
						this.showError("Usage: /fast");
					} else {
						this.handleFastCommand();
					}
					return;
				}
				if (commandName === "export") {
					await this.handleExportCommand(canonicalCommandText);
					this.editor.setText("");
					return;
				}
				if (commandName === "import") {
					await this.handleImportCommand(canonicalCommandText);
					this.editor.setText("");
					return;
				}
				if (commandName === "share" && !commandArgs) {
					await this.handleShareCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "copy" && !commandArgs) {
					await this.handleCopyCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "name") {
					await this.handleNameCommand(canonicalCommandText);
					this.editor.setText("");
					return;
				}
				if (commandName === "rlm-max-depth") {
					this.editor.setText("");
					await this.handleRlmMaxDepthCommand(commandArgs);
					return;
				}
				if (commandName === "session" && !commandArgs) {
					this.echoLocalCommand(text);
					await this.handleSessionCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "system-prompt" && !commandArgs) {
					this.echoLocalCommand(text);
					await this.handleSystemPromptCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "web") {
					this.editor.setText("");
					if (commandArgs) {
						this.showWebFeedback("Usage: /web", "warning");
					} else {
						await this.handleWebCommand();
					}
					return;
				}
				if (commandName === "traces") {
					await this.handleTracesCommand(canonicalCommandText);
					this.editor.setText("");
					return;
				}
				if (commandName === "context" && !commandArgs) {
					this.echoLocalCommand(text);
					await this.handleContextCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "schedule") {
					await this.handleScheduledCommand(commandArgs);
					this.editor.setText("");
					return;
				}
				if (commandName === "schedules") {
					this.editor.setText("");
					await this.showScheduledManager();
					return;
				}
				if (commandName === "hotkeys" && !commandArgs) {
					this.echoLocalCommand(text);
					this.handleHotkeysCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "theme") {
					this.editor.setText("");
					this.handleThemeCommand(commandArgs);
					return;
				}
				if (commandName === "fork" && !commandArgs) {
					this.editor.setText("");
					await this.showUserMessageSelector();
					return;
				}
				if (commandName === "clone" && !commandArgs) {
					this.editor.setText("");
					await this.handleCloneCommand();
					return;
				}
				if (commandName === "tree" && !commandArgs) {
					this.editor.setText("");
					restorePromptStashAfterSubmit = false;
					await this.showTreeSelector();
					return;
				}
				if (commandName === "login" && !commandArgs) {
					this.editor.setText("");
					await this.showConfigurationMenu("providers");
					return;
				}
				if (commandName === "logout" && !commandArgs) {
					this.editor.setText("");
					await this.showLogoutSelector();
					return;
				}
				if (commandName === "mcp") {
					this.editor.setText("");
					await this.handleMcpCommand(commandArgs);
					return;
				}
				if (slashCommand?.name === "clear") {
					if (commandArgs) {
						this.editor.setText(text);
						this.showError("Usage: /clear");
					} else {
						this.editor.setText("");
						await this.handleClearCommand();
					}
					return;
				}
				if (slashCommand?.name === "new") {
					let options: ReturnType<typeof parseNewSessionCommand>;
					try {
						options = parseNewSessionCommand(text.slice(4));
					} catch (error) {
						this.editor.setText(text);
						this.showError(error instanceof Error ? error.message : String(error));
						return;
					}
					this.editor.setText("");
					await this.handleClearCommand(options);
					return;
				}
				if (commandName === "resume") {
					this.editor.setText("");
					await this.handleResumeCommand(commandArgs);
					return;
				}
				if (commandName === "reload" && !commandArgs) {
					this.editor.setText("");
					await this.handleReloadCommand();
					return;
				}
				if (commandName === "update") {
					this.editor.setText("");
					const updateArgs = parseCommandArgs(commandArgs);
					if (
						!updateArgsIncludeSelf(updateArgs) &&
						(this.isAgentCompacting() || this.isAgentStreaming() || this.isBashRunning())
					) {
						this.showWarning("Wait for the current work to finish before updating.");
						return;
					}
					await this.handleUpdateCommand(commandArgs);
					return;
				}
				if (commandName === "fullscreen") {
					this.editor.setText("");
					const arg = commandArgs?.trim().toLowerCase();
					if (arg && arg !== "on" && arg !== "off") {
						this.showError("Usage: /fullscreen [on|off]");
						return;
					}
					const enable = arg === "on" ? true : arg === "off" ? false : !this.fullscreenEnabled;
					this.setFullscreenMode(enable);
					return;
				}
				if (commandName === "debug" && !commandArgs) {
					await this.handleDebugCommand();
					this.editor.setText("");
					return;
				}
				if (text === "/arminsayshi") {
					this.handleArminSaysHi();
					this.editor.setText("");
					return;
				}
				if (text === "/dementedelves") {
					this.handleDementedDelves();
					this.editor.setText("");
					return;
				}
				if (commandName === "quit" && !commandArgs) {
					this.editor.setText("");
					await this.shutdown();
					return;
				}

				// Handle bash command (! for normal, !! for excluded from context)
				if (text.startsWith("!")) {
					const isExcluded = text.startsWith("!!");
					const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
					if (!command) {
						// Bare ! / !! is bash mode with nothing to run; don't send it as a prompt
						return;
					}
					if (this.isBashRunning()) {
						this.showWarning(
							`A bash command is already running. Press ${keyText("app.clear")} to cancel it first.`,
						);
						return;
					}
					// A streaming side turn blocks bash just like it blocks follow-up
					// replies: overlapping pane turns would seed out of order.
					if (this.sideQuestionComponent && this.activeSideQuestionId) {
						this.editor.setText(text);
						this.showWarning("Wait for the current side question to finish or cancel it first.");
						return;
					}
					// Inside a side conversation the command runs inside the pane (its
					// bash_start event mounts the usual BashExecutionComponent there),
					// stays out of the main-session context, and (for !, not !!) seeds
					// follow-up side questions.
					const sideBash = this.sideQuestionComponent
						? { runId: randomUUID(), input: text, seedTranscript: !isExcluded }
						: undefined;
					if (sideBash) {
						this.sideQuestionBash = sideBash;
					} else {
						this.clearSideQuestion({ abort: true });
					}
					this.editor.addToHistory?.(text);
					this.editor.setText("");
					// Optimistic: bash_start only fires after extension dispatch, and the
					// clear key must already route to abortBash in that window.
					this.patchConnectionState({ isBashRunning: true });
					try {
						await this.agentConnection.executeBash(command, {
							excludeFromContext: isExcluded || sideBash !== undefined,
							...(sideBash ? { transient: true, runId: sideBash.runId } : {}),
						});
					} catch (error) {
						// Re-sync rather than assume idle: the rejection may mean another
						// client's bash run already holds the slot.
						try {
							const state = await this.agentConnection.getState();
							this.patchConnectionState({ isBashRunning: state.isBashRunning });
						} catch {
							this.patchConnectionState({ isBashRunning: false });
						}
						if (this.sideQuestionBash === sideBash) {
							this.sideQuestionBash = undefined;
						}
						if (sideBash && this.sideQuestionBashDiscarded === sideBash.runId) {
							// The pane discarded this run, but it never started, so no
							// bash_end will arrive to consume the marker.
							this.sideQuestionBashDiscarded = undefined;
						}
						this.showError(error instanceof Error ? error.message : String(error));
					}
					return;
				}

				// An open side-question pane captures replies as follow-up side
				// questions; ! bash routed above and slash commands were rejected
				// earlier with a notice. Esc returns to the main thread.
				if (this.sideQuestionComponent) {
					// A follow-up submitted mid-bash would seed the transcript ahead of
					// the output it reacts to; make it wait like a running side turn.
					// The editor cleared its buffer before onSubmit fired, so blocked
					// paths put the draft back rather than merely skip clearing it.
					if (this.sideQuestionBash) {
						this.editor.setText(text);
						this.showWarning("Wait for the running command to finish or cancel it first.");
						return;
					}
					if (this.activeSideQuestionId) {
						this.editor.setText(text);
						await this.handleSideQuestion(text);
						return;
					}
					// Side questions are text-only end to end; a reply with pasted
					// images gets an in-pane notice instead of silently dropping them.
					if (this.hasPastedImagesFor(text)) {
						this.editor.setText(text);
						this.sideQuestionComponent.addTurn({
							id: `side-notice-${randomUUID()}`,
							question: text,
							answer: "Images are not supported in side conversations. Press esc to return to the main thread.",
							status: "complete",
						});
						this.ui.requestRender();
						return;
					}
					this.editor.addToHistory?.(text);
					await this.handleSideQuestion(text);
					return;
				}

				this.clearSideQuestion({ abort: true });
				this.flushPendingBashComponents();
				const model = this.getCurrentModel();
				const supportsImages = !model || model.input.includes("image");
				const { text: textWithoutPaths, localImages } = this.extractLocalImagePathsFromText(text);
				if (localImages.length > 0 && !supportsImages) {
					this.showStatus("Current model does not support images; the attachment will be omitted.");
				}
				const pastedImages = this.collectImagesFor(textWithoutPaths);
				const images =
					supportsImages && localImages.length > 0
						? [...(pastedImages ?? []), ...localImages]
						: pastedImages;
				const promptText = textWithoutPaths.length > 0 ? textWithoutPaths : text;
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				const promptStashAfterClear = this.promptStash;
				submissionOutcome = (await this.admitPendingStartupPrompts?.()) ?? "admitted";
				// Retention is not admission. Startup drafts were inserted synchronously
				// before the barrier settled, so append this blocked submission behind them
				// and never let it prompt or overtake them.
				if (submissionOutcome === "retained") {
					this.retainSubmittedDraft(submittedDraft ?? { text }, submissionGeneration);
					return;
				}
				// The barrier also settles when the run lifecycle ends; a submit resumed
				// by teardown must neither prompt nor mutate the editor/durable stash.
				if (
					submissionOutcome === "lifecycle-cancelled" ||
					this.isShuttingDown ||
					this.agentsViewRequest ||
					this.promptStashSessionId !== submissionSessionId
				) {
					// The editor is already torn down, but its shared session stash outlives
					// this view. Preserve the submitted draft in the stash of the session it
					// was typed for, without overwriting an explicit older stash.
					this.retainSubmittedDraft(submittedDraft ?? { text }, submissionGeneration, submissionStashState);
					submissionOutcome = "lifecycle-cancelled";
					return;
				}
				try {
					await this.agentConnection.prompt(promptText, {
						streamingBehavior,
						queueIfBusy: true,
						images,
					});
					if (slashCommand?.name.toLowerCase() === "skills" && submissionSessionId === this.promptStashSessionId) {
						await this.refreshCommandCatalogForCurrentSession();
					}
				} catch (error) {
					// Generation guards editor ownership, not draft durability: a stale
					// rejection must be retained rather than overwrite newer input or vanish.
					const rejectedDraft = submittedDraft ?? { text };
					const canRestore =
						!this.isShuttingDown &&
						!this.agentsViewRequest &&
						submissionGeneration === this.inputSubmissionGeneration &&
						this.editor.getText().length === 0;
					if (canRestore) {
						const canRestorePasteSnapshot =
							rejectedDraft.pasteSnapshot === undefined || this.editor.restorePasteSnapshot !== undefined;
						this.editor.setText(
							canRestorePasteSnapshot ? rejectedDraft.text : (rejectedDraft.expandedText ?? rejectedDraft.text),
						);
						if (rejectedDraft.pasteSnapshot && this.editor.restorePasteSnapshot) {
							this.editor.restorePasteSnapshot(rejectedDraft.pasteSnapshot);
						}
						this.latestEditorPromptStash = this.snapshotPromptStash(this.editor.getText());
						if (this.promptStash === promptStashAfterClear) this.promptStash = promptStashToRestore;
					} else {
						this.retainSubmittedDraft(rejectedDraft, submissionGeneration, submissionStashState);
					}
					this.showError(error instanceof Error ? error.message : String(error));
					return;
				}
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
			} finally {
				if (this.isShuttingDown || this.agentsViewRequest) {
					submissionOutcome = "lifecycle-cancelled";
				}
				if (
					submissionOutcome === "admitted" &&
					restorePromptStashAfterSubmit &&
					promptStashToRestore !== undefined &&
					submissionGeneration === this.inputSubmissionGeneration
				) {
					this.restorePromptStashIfEditorEmpty(promptStashToRestore);
				}
				this.inputSubmissionsPending--;
				if (this.inputSubmissionsPending === 0 && this.pendingPromptStashReleases.length > 0) {
					this.completeDeferredPromptStashRelease();
				}
			}
		};
	}

	private async subscribeToRosterBar(): Promise<void> {
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		if (!connection.subscribeAgentRoster) return;
		let rosterBar: typeof this.rosterBar;
		try {
			rosterBar = await connection.subscribeAgentRoster(() => {
				if (!this.isCurrentConnectionGeneration(connection, generation)) return;
				this.updateSubagentSummaryLine();
				this.ui.requestRender();
			});
		} catch {
			rosterBar = undefined;
		}
		if (!this.isCurrentConnectionGeneration(connection, generation)) {
			await rosterBar?.dispose();
			return;
		}
		this.rosterBar = rosterBar;
		this.updateSubagentSummaryLine();
	}

	private isReplayedItemEvent(event: Extract<AgentConnectionEvent, { type: "session_event" }>): boolean {
		const turn = event.sourceTurn;
		if (turn) {
			const phase = this.transcriptTurns?.[turn.id];
			if (phase === "terminal" || (phase === "started" && turn.phase === "started")) return true;
		}
		const source = event.sourceItem;
		if (!source) return false;
		if (event.event.type === "message_start" && this.restoredStreamingItems?.has(source.id)) return true;
		const revision = this.completedTranscriptItems?.[source.id];
		return typeof revision === "number" && (source.revision === undefined || source.revision <= revision);
	}

	private subscribeToAgent(): void {
		this.unsubscribe = this.agentConnection.subscribe(async (event) => {
			try {
				if (event.type === "session_event") {
					// Connection adapters dispatch without awaiting, so serialize events.
					// Replacement advances the generation before entering this queue, which
					// prevents already-queued source events from mutating the target UI.
					const generation = this.sessionEventGeneration;
					const run = this.sessionEventQueue.then(() => {
						if (generation !== this.sessionEventGeneration || this.isReplayedItemEvent(event)) return;
						this.defaultEditor?.followUp?.observe(event);
						return this.handleEvent(hydrateQueuedTextEvent(event, this.streamingBirthPrefixes ?? {}));
					});
					this.sessionEventQueue = run.catch(() => {});
					await run;
				} else if (event.type === "session_replaced") {
					const generation = ++this.sessionEventGeneration;
					const run = this.sessionEventQueue.then(async () => {
						if (generation !== this.sessionEventGeneration) return;
						resetTimings();
						this.resetSideQuestion();
						// onBeforeSessionInvalidate closed the previous dialogs. The new
						// subscription may already have issued a live request.
						this.applyConnectionStateSnapshot(event.state);
						this.resetCurrentSessionRenderState();
						await measureAsync("replace.rebind_current_session", () => this.rebindCurrentSession());
						if (generation !== this.sessionEventGeneration) return;
						await measureAsync("replace.render_initial_messages", () => this.renderInitialMessages());
						if (generation !== this.sessionEventGeneration) return;
						this.startPostRenderRefreshes();
						this.ui.requestRender();
					});
					this.sessionEventQueue = run.catch(() => {});
					await run;
				} else if (event.type === "session_resynced") {
					const generation = this.sessionEventGeneration;
					const run = this.sessionEventQueue.then(async () => {
						if (generation !== this.sessionEventGeneration) return false;
						await this.refreshCommandCatalogForCurrentSession?.();
						if (generation !== this.sessionEventGeneration) return false;
						await this.renderResyncedSession(event.snapshot);
						return true;
					});
					this.sessionEventQueue = run.then(() => undefined).catch(() => {});
					if (await run) this.ui.requestRender();
				} else if (event.type === "session_status") {
					this.sessionRecap = event.recap;
					this.patchConnectionState({ recap: event.recap });
					this.renderRecap();
				} else if (event.type === "side_question_event") {
					this.handleSideQuestionEvent(event.event);
				} else if (event.type === "extension_ui_request") {
					await this.handleConnectionExtensionUiRequest(event.request);
				} else if (event.type === "approval_resolved") {
					this.cancelConnectionExtensionUiRequests({ approvalId: event.approvalId });
				} else if (event.type === "server_request_resolved") {
					this.cancelConnectionExtensionUiRequests({ userInputRequestId: event.requestId });
				} else if (event.type === "connection_status") {
					this.goalElapsedClock.setConnected(event.status === "connected");
					this.showStatus(
						event.status === "connected" ? "Daemon reconnected" : "Daemon connection lost; reconnecting…",
						event.status === "reconnecting" ? "warning" : "dim",
					);
					if (event.status === "connected") {
						await this.refreshScheduledCatalog();
					}
				} else if (event.type === "heartbeats_changed") {
					await this.refreshScheduledCatalog();
				} else if (event.type === "closed") {
					this.goalElapsedClock.setConnected(false);
					this.stopGoalTrayTimer();
					this.showError(event.error ?? "Agent connection closed");
				}
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
		});
	}

	private async handleConnectionExtensionUiRequest(request: AgentConnectionExtensionUiRequest): Promise<void> {
		let response: AgentConnectionExtensionUiResponse | undefined;
		const expectsResponse = this.expectsConnectionExtensionUiResponse(request);

		try {
			if (expectsResponse) {
				// Abort the live dialog when the request is cancelled or the
				// race settles another way, so a dialog can never outlive its
				// request (or render after cancellation from the queue).
				const controller = new AbortController();
				let cancelLocal: (response: AgentConnectionExtensionUiResponse) => void = () => {};
				const cancelled = new Promise<AgentConnectionExtensionUiResponse>((resolve) => {
					cancelLocal = (cancelResponse) => {
						controller.abort();
						resolve(cancelResponse);
					};
				});
				this.activeConnectionExtensionUiRequests.set(request.id, {
					cancelLocal: () => cancelLocal({ cancelled: true }),
					approvalId: request.approvalId,
					userInputRequestId: request.userInputRequestId,
				});
				response = await Promise.race([
					this.resolveConnectionExtensionUiRequest(request, { signal: controller.signal }),
					cancelled,
				]);
				controller.abort();
			} else {
				response = await this.resolveConnectionExtensionUiRequest(request);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			response = { cancelled: true };
		}

		if (response === undefined) {
			this.activeConnectionExtensionUiRequests.delete(request.id);
			return;
		}

		if (!this.activeConnectionExtensionUiRequests.delete(request.id)) {
			return;
		}

		try {
			await this.agentConnection.respondToExtensionUiRequest(request.id, response);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private expectsConnectionExtensionUiResponse(request: AgentConnectionExtensionUiRequest): boolean {
		return (
			request.method === "user_input" ||
			request.method === "select" ||
			request.method === "confirm" ||
			request.method === "input" ||
			request.method === "editor"
		);
	}

	private cancelActiveConnectionExtensionUiRequests(): void {
		const requestIds = [...this.activeConnectionExtensionUiRequests.keys()];
		for (const requestId of requestIds) {
			const activeRequest = this.activeConnectionExtensionUiRequests.get(requestId);
			if (!activeRequest) {
				continue;
			}
			this.activeConnectionExtensionUiRequests.delete(requestId);
			activeRequest.cancelLocal();
			void this.agentConnection.respondToExtensionUiRequest(requestId, { cancelled: true }).catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
			});
		}
	}

	/**
	 * Another client (or another path server-side) answered a fanned-out
	 * reverse request first; any local dialog still showing it is stale and
	 * must be dismissed without sending a decision that would double-answer
	 * the request.
	 */
	private cancelConnectionExtensionUiRequests(match: {
		approvalId?: string;
		userInputRequestId?: string;
	}): void {
		for (const [requestId, activeRequest] of [...this.activeConnectionExtensionUiRequests]) {
			if (match.approvalId !== undefined && activeRequest.approvalId !== match.approvalId) {
				continue;
			}
			if (
				match.userInputRequestId !== undefined &&
				activeRequest.userInputRequestId !== match.userInputRequestId
			) {
				continue;
			}
			this.activeConnectionExtensionUiRequests.delete(requestId);
			activeRequest.cancelLocal();
			void this.agentConnection.respondToExtensionUiRequest(requestId, { cancelled: true }).catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
			});
		}
	}

	private async resolveConnectionExtensionUiRequest(
		request: AgentConnectionExtensionUiRequest,
		dialogOpts?: ExtensionUIDialogOptions,
	): Promise<AgentConnectionExtensionUiResponse | undefined> {
		const { payload } = request;
		switch (request.method) {
			case "user_input":
				return resolveUserInputQuestions(payload.questions, {
					select: (title, options) => this.showExtensionSelector(title, options, dialogOpts),
					input: (title) => this.showExtensionInput(title, "", dialogOpts),
				}, dialogOpts?.signal);
			case "select": {
				const title = getPayloadString(payload, "title");
				const options = getPayloadStringArray(payload, "options");
				if (!title || !options) {
					return { cancelled: true };
				}
				const value = await this.showExtensionSelector(title, options, {
					signal: dialogOpts?.signal,
					timeout: getPayloadNumber(payload, "timeout"),
				});
				return value === undefined ? { cancelled: true } : { value };
			}
			case "confirm": {
				const title = getPayloadString(payload, "title");
				const message = getPayloadString(payload, "message");
				if (!title || message === undefined) {
					return { cancelled: true };
				}
				const confirmed = await this.showExtensionConfirm(title, message, {
					signal: dialogOpts?.signal,
					timeout: getPayloadNumber(payload, "timeout"),
				});
				return { confirmed };
			}
			case "input": {
				const title = getPayloadString(payload, "title");
				if (!title) {
					return { cancelled: true };
				}
				const value = await this.showExtensionInput(title, getPayloadString(payload, "placeholder"), {
					signal: dialogOpts?.signal,
					timeout: getPayloadNumber(payload, "timeout"),
				});
				return value === undefined ? { cancelled: true } : { value };
			}
			case "editor": {
				const title = getPayloadString(payload, "title");
				if (!title) {
					return { cancelled: true };
				}
				const value = await this.showExtensionEditor(title, getPayloadString(payload, "prefill"), {
					signal: dialogOpts?.signal,
				});
				return value === undefined ? { cancelled: true } : { value };
			}
			case "notify": {
				const message = getPayloadString(payload, "message");
				if (message) {
					this.showExtensionNotify(message, getPayloadNotifyType(payload, "notifyType"));
				}
				return undefined;
			}
			case "setStatus": {
				const key = getPayloadString(payload, "statusKey");
				if (key) {
					this.setExtensionStatus(key, getPayloadString(payload, "statusText"));
				}
				return undefined;
			}
			case "setWorkingMessage": {
				this.workingMessage = getPayloadString(payload, "message");
				if (this.loadingAnimation) {
					this.updateWorkingLoaderMessage();
				}
				return undefined;
			}
			case "setWorkingVisible": {
				const visible = getPayloadBoolean(payload, "visible");
				if (visible !== undefined) {
					this.setWorkingVisible(visible);
				}
				return undefined;
			}
			case "setWorkingIndicator": {
				this.setWorkingIndicator(getPayloadWorkingIndicatorOptions(payload, "options"));
				return undefined;
			}
			case "setHiddenThinkingLabel": {
				this.setHiddenThinkingLabel(getPayloadString(payload, "label"));
				return undefined;
			}
			case "setWidget": {
				const key = getPayloadString(payload, "widgetKey");
				if (key) {
					const placement = getPayloadWidgetPlacement(payload, "widgetPlacement");
					this.setExtensionWidget(
						key,
						getPayloadStringArray(payload, "widgetLines"),
						placement ? { placement } : undefined,
					);
				}
				return undefined;
			}
			case "setTitle": {
				const title = getPayloadString(payload, "title");
				if (title) {
					this.ui.terminal.setTitle(title);
				}
				return undefined;
			}
			case "setEditorText": {
				const text = getPayloadString(payload, "text");
				if (text !== undefined) {
					this.editor.setText(text);
				}
				return undefined;
			}
			default:
				this.showStatus(`Unsupported extension UI request: ${request.method}`);
				return undefined;
		}
	}

	private async handleEvent(event: AgentConnectionSessionEvent): Promise<void> {
		if (!this.isInitialized) {
			await this.init();
		}

		this.footer.invalidate();
		this.updateConnectionStateFromEvent(event);
		if (
			event.type === "message_start" &&
			(event.message.role === "user" ||
				isAgentSessionMessage(event.message) ||
				isHostFollowUpMessage(event.message))
		) {
			this.clearShortcutGuide();
			this.renderRecap();
		}
		this.activityTracker.handleEvent(event);
		this.updateWorkingLoaderMessage();

		switch (event.type) {
			case "agent_start":
				this.resetPendingToolState();
				this.renderRecap();
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				if (this.retryCountdown) {
					this.retryCountdown.dispose();
					this.retryCountdown = undefined;
				}
				if (this.retryLoader) {
					this.retryLoader.stop();
					this.retryLoader = undefined;
				}
				this.stopWorkingLoader();
				if (this.workingVisible) {
					this.startWorkingLoader();
				}
				this.ui.requestRender();
				break;

			case "session_lifecycle":
			case "session_action_update": {
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
				break;
			}

			case "session_info_changed":
				this.updateTerminalTitle();
				this.footer.invalidate();
				this.ui.requestRender();
				break;

			case "thinking_level_changed":
				this.footer.invalidate();
				this.subagentSummaryLine.invalidate();
				this.updateEditorBorderColor();
				break;

			case "service_tier_changed":
				this.footer.invalidate();
				this.subagentSummaryLine.invalidate();
				break;

			case "bash_start": {
				if (this.activeBashComponent) {
					// Optimistic local start plus command/exec must share one chrome.
					break;
				}
				if (this.sideQuestionBashDiscarded !== undefined) {
					if (event.runId === this.sideQuestionBashDiscarded) {
						// The discarded side run now owns the bash slot. Abort only
						// after matching its identity so a foreign run is never killed.
						void this.agentConnection.abortBash().catch(() => undefined);
						break;
					}
					// A different run claimed the slot, so the discarded run lost the
					// race and can never start (its execute_bash will reject); render
					// this run normally instead of swallowing it.
					this.sideQuestionBashDiscarded = undefined;
				}
				const ownSideBash = this.sideQuestionBash !== undefined && event.runId === this.sideQuestionBash.runId;
				if (event.transient && !ownSideBash) {
					// Another client's side-conversation run: it renders only in that
					// client's pane, never in this window's chat.
					break;
				}
				const component = new BashExecutionComponent(event.command, this.ui, event.excludeFromContext, {
					suppressLeadingSpace: this.chatContainer.children.at(-1) instanceof AgentMessageComponent,
				});
				component.setExpanded(this.toolOutputExpanded);
				if (ownSideBash && this.sideQuestionComponent) {
					// Same component as the main thread, mounted inside the pane.
					this.sideQuestionComponent.addBash(component);
					this.sideQuestionBashComponent = component;
				} else if (this.isAgentStreaming()) {
					this.pendingMessagesContainer.addChild(component);
					this.pendingBashComponents.push(component);
				} else {
					this.chatContainer.addChild(component);
				}
				this.activeBashComponent = component;
				this.ui.requestRender();
				break;
			}

			case "bash_output":
				if (this.sideQuestionBashDiscarded !== undefined) {
					break;
				}
				if (this.activeBashComponent) {
					this.activeBashComponent.appendOutput(event.chunk);
					this.ui.requestRender();
				}
				break;

			case "bash_end": {
				if (this.sideQuestionBashDiscarded !== undefined) {
					// Only the discarded run's own end consumes the marker; bash_start
					// already cleared it for any other run that claimed the slot.
					this.sideQuestionBashDiscarded = undefined;
					this.activeBashComponent = undefined;
					this.ui.requestRender();
					break;
				}
				const component = this.activeBashComponent;
				if (component) {
					if (event.errorMessage) {
						component.setFailed(event.errorMessage);
					} else {
						component.setComplete(
							event.exitCode,
							event.cancelled,
							event.truncated ? ({ truncated: true } as TruncationResult) : undefined,
							event.fullOutputPath,
						);
					}
					this.activeBashComponent = undefined;
				} else if (event.errorMessage && !event.transient) {
					// Transient failures surface in the owning client's pane, not here.
					this.showError(`Bash command failed: ${event.errorMessage}`);
				}
				// Seed the side transcript only when our own pane-mounted run ended.
				if (component !== undefined && component === this.sideQuestionBashComponent) {
					this.sideQuestionBashComponent = undefined;
					this.finishSideQuestionBash(event, component.getOutput());
				}
				this.ui.requestRender();
				break;
			}

			case "message_start":
				// The run's first starter anchors the elapsed display; mid-turn steering must not restart it.
				if (this.turnStartedAt === undefined && startsAgentRun(event.message)) {
					this.turnStartedAt = event.message.timestamp;
					if (this.workingStartedAt !== undefined) {
						this.workingStartedAt = event.message.timestamp;
						this.updateWorkingLoaderMessage();
					}
				}
				if (event.message.role === "custom") {
					if (isSessionSlashCommandMessage(event.message) && event.message.details.command.name === "refine" && !event.message.details.queued) {
						this.startRefineLoader();
					}
					// The /refine result row is the user refine's settle edge; refine_complete
					// alone can belong to an agent/auto refinement the queued /refine waited on.
					if (
						isSessionSlashCommandResultMessage(event.message) &&
						event.message.details.command.name === "refine"
					) {
						this.stopRefineLoader();
					}
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "user") {
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "assistant") {
					this.startAssistantStreamingMessage(event.message);
					this.ui.requestRender();
				}
				break;

			case "message_update":
				if (event.message.role === "assistant") {
					this.streamingMessage = event.message;
					this.ensureAssistantStreamingComponent(event.message).updateContent(this.streamingMessage, true);

					for (const content of this.streamingMessage.content) {
						if (content.type === "toolCall") {
							await this.getOrCreatePendingToolComponent(content);
						}
					}
					this.ui.requestRender();
				}
				break;

			case "message_end":
				if (event.message.role === "user") break;
				if (event.message.role === "assistant") {
					this.streamingMessage = event.message;
					let errorMessage: string | undefined;
					if (this.streamingMessage.stopReason === "aborted") {
						const retryAttempt = this.getRetryAttempt();
						const elapsedSuffix =
							this.workingStartedAt === undefined
								? ""
								: ` · ${this.formatWorkingElapsed(Date.now() - this.workingStartedAt)}`;
						errorMessage =
							retryAttempt > 0
								? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}${elapsedSuffix}`
								: `Operation aborted${elapsedSuffix}`;
						this.streamingMessage.errorMessage = errorMessage;
					}
					this.ensureAssistantStreamingComponent(event.message).updateContent(this.streamingMessage, false);

					if (this.streamingMessage.stopReason === "aborted" || this.streamingMessage.stopReason === "error") {
						if (!errorMessage) {
							errorMessage = this.streamingMessage.errorMessage || "Error";
						}
						for (const [, component] of this.pendingTools.entries()) {
							component.updateResult({
								content: [{ type: "text", text: errorMessage }],
								isError: true,
							});
						}
						this.resetPendingToolState();
					} else {
						// Native text and reasoning can end while a separate tool item
						// is still streaming. Only finish calls owned by this message.
						for (const content of this.streamingMessage.content) {
							if (content.type === "toolCall") {
								this.pendingTools.get(content.id)?.setArgsComplete();
							}
						}
					}
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
					this.footer.invalidate();
				}
				this.ui.requestRender();
				break;

			case "tool_pending": {
				// Args may still be streaming — queued / "waiting for code", not running.
				await this.getOrCreatePendingToolComponent({
					id: event.toolCallId,
					name: event.toolName,
					arguments: event.args,
				});
				this.ui.requestRender();
				break;
			}

			case "tool_args_update": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateArgs(event.args);
					this.ui.requestRender();
				} else {
					// Delta arrived before pending — create with current args, still not running.
					await this.getOrCreatePendingToolComponent({
						id: event.toolCallId,
						name: event.toolName ?? "tool",
						arguments: event.args,
					});
					this.ui.requestRender();
				}
				break;
			}

			case "tool_args_complete": {
				if (event.toolCallId) {
					this.pendingTools.get(event.toolCallId)?.setArgsComplete();
				} else {
					for (const [, component] of this.pendingTools.entries()) {
						component.setArgsComplete();
					}
				}
				this.ui.requestRender();
				break;
			}

			case "tool_execution_start": {
				this.startedToolCalls.add(event.toolCallId);
				let component = this.pendingTools.get(event.toolCallId);
				if (!component) {
					component = await this.getOrCreatePendingToolComponent({
						id: event.toolCallId,
						name: event.toolName,
						arguments: event.args,
					});
				} else if (event.args && typeof event.args === "object" && Object.keys(event.args).length > 0) {
					component.updateArgs(event.args);
				}
				component?.setArgsComplete();
				component?.markExecutionStarted();
				this.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					if (event.args && typeof event.args === "object" && Object.keys(event.args).length > 0) {
						component.updateArgs(event.args);
					}
					if (event.partialResult != null) {
						component.updateResult({ ...event.partialResult, isError: false }, true);
					}
					this.ui.requestRender();
				}
				break;
			}

			case "tool_execution_end": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.result, isError: event.isError });
					this.pendingTools.delete(event.toolCallId);
					this.startedToolCalls.delete(event.toolCallId);
					this.ui.requestRender();
				}
				break;
			}

			case "ipython_sent_agent_message": {
				const messages = this.lateIpythonSentAgentMessages.get(event.toolCallId) ?? [];
				if (!messages.some((message) => message.id === event.message.id)) {
					messages.push(event.message);
					this.lateIpythonSentAgentMessages.set(event.toolCallId, messages);
				}
				this.ipythonToolComponents.get(event.toolCallId)?.appendSentAgentMessage(event.message);
				this.ui.requestRender();
				break;
			}

			case "agent_end":
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				this.turnStartedAt = undefined;
				// Drops the loader; background subagents are shown by the tree, not the loader.
				this.syncWorkingLoader();
				if (this.streamingComponent) {
					if (this.streamingMessage) {
						this.streamingComponent.updateContent(this.streamingMessage, false);
					} else {
						this.chatContainer.removeChild(this.streamingComponent);
					}
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				this.flushPendingBashComponents();
				this.resetPendingToolState();
				this.renderRecap();

				// Auto-compaction can start server-side while this event is being handled.
				// Do not hold its start event behind a stats RPC; stale refreshes are discarded.
				void this.refreshConnectionContextUsage();

				await this.checkShutdownRequested();

				this.ui.requestRender();
				break;

			case "compaction_start": {
				this.startCompactionLoader(event.reason, event.customInstructions);
				break;
			}

			case "compaction_end": {
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				if (this.autoCompactionLoader) {
					this.autoCompactionLoader.stop();
					this.autoCompactionLoader = undefined;
					this.statusContainer.clear();
				}
				// Restore the working loader if streaming/subagents still warrant it.
				this.syncWorkingLoader();
				if (event.aborted) {
					if (event.reason === "manual") this.showError("Compaction cancelled");
				} else if (event.result) {
					try {
						await this.rebuildChatFromMessages();
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						this.showError(`Compaction succeeded, but the transcript could not be refreshed: ${message}`);
					}
					await this.refreshConnectionContextUsage();
					this.footer.invalidate();
				} else if (event.errorMessage && event.reason === "manual") {
					if (event.errorSeverity === "warning") this.showWarning(event.errorMessage);
					else this.showError(event.errorMessage);
				}
				this.ui.requestRender();
				break;
			}

			case "auto_retry_start": {
				// Design A: each failed attempt is a transcript line (full
				// error on the next line); countdown stays in the status area.
				this.showRetryAttemptFailure(
					event.attempt,
					event.maxAttempts,
					event.errorMessage || "Provider request failed",
				);
				this.stopWorkingLoader();
				this.statusContainer.clear();
				this.retryCountdown?.dispose();
				const retryMessage = (seconds: number) =>
					`Retrying (${event.attempt}/${event.maxAttempts}) in ${seconds}s... (${keyText("app.clear")} to cancel)`;
				this.retryLoader = new Loader(
					this.ui,
					(spinner) => theme.fg("warning", spinner),
					(text) => theme.fg("muted", text),
					retryMessage(Math.ceil(event.delayMs / 1000)),
				);
				this.retryCountdown = new CountdownTimer(
					event.delayMs,
					this.ui,
					(seconds) => {
						this.retryLoader?.setMessage(retryMessage(seconds));
					},
					() => {
						this.retryCountdown = undefined;
					},
				);
				this.statusContainer.addChild(this.retryLoader);
				this.ui.requestRender();
				break;
			}

			case "auto_retry_end": {
				if (this.retryCountdown) {
					this.retryCountdown.dispose();
					this.retryCountdown = undefined;
				}
				if (this.retryLoader) {
					this.retryLoader.stop();
					this.retryLoader = undefined;
					this.statusContainer.clear();
				}
				// Restore the working loader if streaming/subagents still warrant it.
				this.syncWorkingLoader();
				// Final failure: attempts already listed; summarize with full error.
				if (!event.success) {
					const finalError = (event.finalError || "Unknown error").trim() || "Unknown error";
					this.chatContainer.addChild(new Spacer(1));
					this.chatContainer.addChild(
						new Text(
							`${theme.fg("error", `Error: Retry failed after ${event.attempt} attempts`)}\n${theme.fg("error", finalError)}`,
							1,
							0,
						),
					);
				}
				this.ui.requestRender();
				break;
			}

			case "auth_stale": {
				this.applyAuthStaleEvent(event);
				this.ui.requestRender();
				break;
			}

			case "rlm_child_update":
				this.updateSubagentSummary(event.child);
				break;

			case "goal_update":
				this.handleGoalUpdate(event.goal, event.origin === "user");
				break;

			case "refine_failed":
				// This event has no request identity; the matching command result settles its loader.
				this.showError(`Refinement failed: ${event.error}`);
				break;

			case "refine_complete":
				break;
		}
	}

	private startAssistantStreamingMessage(message: AssistantMessage): void {
		this.streamingComponent = new AssistantMessageComponent(
			undefined,
			this.hideThinkingBlock,
			this.getMarkdownThemeWithSettings(),
			{
				expanded: this.toolOutputExpanded,
				precededByToolActivity: createConversationSpacing(this.chatContainer.children).precededByToolActivity,
				mermaidTransform: this.mermaidMarkdownTransform,
				cwd: this.getCurrentCwd(),
			},
		);
		this.streamingMessage = message;
		this.chatContainer.addChild(this.streamingComponent);
		this.streamingComponent.updateContent(this.streamingMessage, true);
	}

	private ensureAssistantStreamingComponent(message: AssistantMessage): AssistantMessageComponent {
		let component = this.streamingComponent;
		if (!component) {
			this.startAssistantStreamingMessage(message);
			component = this.streamingComponent;
		}
		if (!component) {
			throw new Error("Failed to create assistant streaming component");
		}
		return component;
	}

	private handleGoalUpdate(goal: GoalState, announceAlways = false): void {
		this.syncGoalTray(goal);
		// Dedup gate still runs (it refreshes the announcement baseline); an
		// explicit user /goal command announces even for an unchanged goal.
		const announce = announceAlways || this.shouldAnnounceGoalUpdate(goal);
		if (announce) {
			this.showStatus(this.formatGoalStatus(goal));
		} else {
			this.ui.requestRender();
		}
	}

	private syncGoalTray(goal: GoalState): void {
		this.goalElapsedClock.read(goal, this.connectionState?.sessionId ?? "");
		this.subagentSummaryLine.invalidate();
		this.updateGoalTrayTimer(goal);
	}

	private updateGoalTrayTimer(goal: GoalState): void {
		if (goal.status === "active") {
			if (!this.goalTrayTimer) {
				this.goalTrayTimer = setInterval(() => {
					this.subagentSummaryLine.invalidate();
					this.ui.requestRender();
				}, 1000);
				this.goalTrayTimer.unref?.();
			}
			return;
		}
		this.stopGoalTrayTimer();
	}

	private stopGoalTrayTimer(): void {
		if (!this.goalTrayTimer) {
			return;
		}
		clearInterval(this.goalTrayTimer);
		this.goalTrayTimer = undefined;
	}

	private setGoalAnnouncementBaseline(goal: GoalState): void {
		this.lastGoalAnnouncement = this.goalAnnouncementSnapshot(goal);
	}

	private goalAnnouncementSnapshot(goal: GoalState): GoalAnnouncementSnapshot {
		return {
			goalId: goal.goalId,
			status: goal.status,
			objective: goal.objective,
			lastReason: goal.lastReason,
			lastError: goal.lastError,
		};
	}

	private shouldAnnounceGoalUpdate(goal: GoalState): boolean {
		const previous = this.lastGoalAnnouncement;
		const next = this.goalAnnouncementSnapshot(goal);
		this.lastGoalAnnouncement = next;
		if (!previous) {
			return goal.status !== "idle";
		}
		if (previous.status !== next.status) {
			return true;
		}
		if (previous.goalId !== next.goalId) {
			return goal.status !== "idle";
		}
		switch (goal.status) {
			case "active":
				return false;
			case "paused":
			case "budget_limited":
			case "complete":
				return previous.lastReason !== next.lastReason;
			case "error":
				return previous.lastError !== next.lastError;
			case "idle":
				return false;
			default: {
				const _exhaustive: never = goal.status;
				return _exhaustive;
			}
		}
	}

	private formatGoalStatus(goal: GoalState): string {
		const usage = formatGoalUsage(goal);
		const usageText = usage ? ` (${usage})` : "";
		switch (goal.status) {
			case "idle":
				return "No active goal";
			case "active":
				return goal.objective
					? `Goal${this.formatGoalDetailSuffix(goal.objective, visibleWidth("Goal"))}`
					: "Pursuing goal";
			case "paused":
				return goal.lastReason
					? `Goal paused${this.formatGoalDetailSuffix(goal.lastReason, visibleWidth("Goal paused"))}`
					: "Goal paused (/goal resume)";
			case "budget_limited":
				if (goal.lastReason) {
					const prefix = `Goal budget limited${usageText}`;
					return prefix + this.formatGoalDetailSuffix(goal.lastReason, visibleWidth(prefix));
				}
				return `Goal budget limited${usageText}`;
			case "complete":
				return goal.lastReason
					? `Goal complete${this.formatGoalDetailSuffix(goal.lastReason, visibleWidth("Goal complete"))}`
					: "Goal complete";
			case "error":
				return goal.lastError
					? `Goal error${this.formatGoalDetailSuffix(goal.lastError, visibleWidth("Goal error"))}`
					: "Goal error";
			default: {
				const _exhaustive: never = goal.status;
				return _exhaustive;
			}
		}
	}

	private formatGoalDetailSuffix(value: string | undefined, prefixWidth: number): string {
		const detail = value?.replace(/\s+/g, " ").trim();
		if (!detail) {
			return "";
		}
		const availableWidth = Math.min(120, Math.max(1, this.ui.terminal.columns - prefixWidth - 2));
		if (availableWidth < 8) {
			return "";
		}
		return `: ${truncateToWidth(detail, availableWidth)}`;
	}

	private seedSubagentSummary(children: readonly AgentConnectionRlmChildAgentSnapshot[] | undefined): void {
		for (const child of children ?? []) {
			// Live updates can arrive before the initial snapshot; do not replace them
			// with the snapshot's older state.
			if (!this.subagentSnapshots.has(child.id) && child.status !== "cancelled") {
				this.subagentSnapshots.set(child.id, child);
			}
		}
		this.refreshSubagentSummary();
	}

	private replaceSubagentSummary(children: readonly AgentConnectionRlmChildAgentSnapshot[] | undefined): void {
		const next = new Map<string, AgentConnectionRlmChildAgentSnapshot>();
		for (const child of children ?? []) {
			if (child.status === "cancelled") continue;
			const previous = this.subagentSnapshots.get(child.id);
			next.set(child.id, previous ? mergeSubagentSnapshot(previous, child) : child);
		}
		this.subagentSnapshots = next;
		this.refreshSubagentSummary();
	}

	private updateSubagentSummary(child: AgentConnectionRlmChildAgentSnapshot): void {
		// "cancelled" also covers never-bound terminal runs; AgentSession owns that rule.
		if (child.status === "cancelled") {
			this.removeSubagentSnapshot(child.id);
		} else {
			const previous = this.subagentSnapshots.get(child.id);
			this.subagentSnapshots.set(child.id, previous ? mergeSubagentSnapshot(previous, child) : child);
		}
		this.refreshSubagentSummary();
	}

	private refreshSubagentSummary(): void {
		this.scheduleScheduledManagerRefresh();
		this.updateSubagentSummaryLine();
		this.updateWorkingPulse();
		this.syncWorkingLoader();
		this.updateWorkingLoaderMessage();
		this.ui.requestRender();
	}

	private updateSubagentSummaryLine(): void {
		const scheduledTasks = this.getScopedScheduledTasks();
		const nextRunAt = scheduledTasks
			.filter((scheduled) => scheduled.job.status === "active")
			.map((scheduled) => Date.parse(scheduled.job.nextRunAt ?? ""))
			.filter(Number.isFinite);
		this.subagentSummaryLine.setScheduledCounts({
			total: scheduledTasks.length,
			active: scheduledTasks.filter((scheduled) => scheduled.job.status === "active").length,
			paused: scheduledTasks.filter((scheduled) => scheduled.job.status === "paused").length,
			...(nextRunAt.length ? { nextRunAt: Math.min(...nextRunAt) } : {}),
		});
		this.subagentSummaryLine.setScheduledState(this.scheduledActivityState);
		const rosterSummaries = this.rosterBar?.summaries();
		// A client-owned session has no row on the public roster; only then do the
		// snapshots carry the bar. A public parent with zero roster children shows zero.
		const sessionOnRoster =
			rosterSummaries?.some((row) => row.sessionId === this.connectionState?.sessionId) === true;
		this.subagentSummaryLine.setSubagentCounts(
			rosterSummaries && sessionOnRoster
				? countRosterSubagentStatuses(rosterSummaries, {
						activeSessionId: this.connectionState?.activeSessionId,
						sessionId: this.connectionState?.sessionId,
						sessionFile: this.connectionState?.sessionFile,
					})
				: countSubtreeSubagentStatuses(this.subagentSnapshots.values(), this.rlmNodeId),
		);
		if (!this.subagentSummaryLine.isSelectable() && this.subagentSummaryLine.focused) this.focusEditor();
	}

	private removeSubagentSnapshot(id: string): void {
		this.subagentSnapshots.delete(id);
		for (const child of [...this.subagentSnapshots.values()]) {
			if (child.parentId === id) this.removeSubagentSnapshot(child.id);
		}
	}

	private resetSubagentSummary(): void {
		this.subagentSnapshots.clear();
		this.rlmNodeId = undefined;
		this.updateSubagentSummaryLine();
		this.scheduleScheduledManagerRefresh();
		// Clearing snapshots can drop the last running subagent; reconcile the
		// pulse and loader so neither lingers when nothing is in flight.
		this.updateWorkingPulse();
		this.syncWorkingLoader();
	}

	private focusEditor(): void {
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	private focusSubagentSummary(): boolean {
		if (this.isInlinePickerOpen() || this.queueSelection.isBrowsing || !this.subagentSummaryLine.isSelectable() || this.getTrayOverrideLabel())
			return false;
		this.ui.setFocus(this.subagentSummaryLine);
		this.ui.requestRender();
		return true;
	}

	private async openScopedAgentsView(): Promise<void> {
		if (!this.options.returnToAgentsView) {
			this.focusEditor();
			this.showStatus("The agents view needs the daemon; start without --no-daemon to browse sessions");
			return;
		}
		await this.returnToAgentsView("scoped_agents_view");
	}

	private handleSubagentSummaryChatAction(data: string): void {
		if (this.keybindings.matches(data, "app.tools.expand")) {
			this.toggleToolOutputExpansion();
			return;
		}
		this.focusEditor();
		this.editor.handleInput(data);
	}

	// Pickers mount either as overlays (model/provider/MCP menu) or in place of
	// the editor (thinking, settings, and scoped-model selectors); the tray stays
	// hidden while either surface is up. Autocomplete keeps focus in the editor.
	private isInlinePickerOpen(): boolean {
		const editorAutocomplete =
			this.editor instanceof CustomEditor && this.editor.focused && this.editor.isShowingAutocomplete();
		if (this.ui.hasOverlay() && !editorAutocomplete) return true;
		const editorChild = this.editorContainer.children[0];
		return editorChild !== undefined && editorChild !== this.editor;
	}

	private getTrayOverrideLabel(options?: { includeQueueFeedback: boolean }): string | undefined {
		if (this.isInlinePickerOpen()) return undefined;
		if (this.isCtrlCExitHintVisible()) {
			const clearKey = keyText("app.clear");
			return clearKey ? `Press ${clearKey} again to exit` : "Press again to exit";
		}
		if (options?.includeQueueFeedback && this.queueFeedback) return this.queueFeedback;
		const text = this.editor.getExpandedText?.() ?? this.editor.getText();
		if (this.queueSelection.isBrowsing || !this.isAgentStreaming() || !text.trim()) {
			return undefined;
		}
		return `${keyText("app.message.followUp")} to queue message`;
	}

	private getTrayLocationLabel(): string | undefined {
		if (this.isInlinePickerOpen()) return undefined;
		const sessionDepth = this.options.sessionDepth;
		const hasChildren = this.options.sessionHasChildren === true || (this.subagentSnapshots?.size ?? 0) > 0;
		// Depth is subagent-session context: a root session (depth 0) never shows
		// a depth label, even while its children run.
		const depthLabel = sessionDepth ? formatAgentDepthLabel(sessionDepth, hasChildren) : undefined;
		const agentsHint = this.getAgentsViewTrayHint();
		return [agentsHint, depthLabel].filter((label): label is string => label !== undefined).join("  ");
	}

	private isNewChat(): boolean {
		return (this.connectionState?.messageCount ?? 0) === 0 && this.connectionState?.isStreaming !== true;
	}

	private getPromptContextLabel(maxWidth: number): string | undefined {
		if (maxWidth < 1) return undefined;
		return theme.fg(
			"dim",
			truncateToWidth(formatConversationDetailStatus(this.toolOutputExpanded, this.editDiffsExpanded), maxWidth, ""),
		);
	}

	private getModelContextLabel(maxWidth = Number.MAX_SAFE_INTEGER): string | undefined {
		if (maxWidth < 1) return undefined;
		const model = this.getCurrentModel();
		const parts: string[] = [];
		if (model) {
			const providerPrefix = `${model.provider}/`;
			const modelId = model.id.startsWith(providerPrefix) ? model.id.slice(providerPrefix.length) : model.id;
			const effort = model.reasoning ? this.connectionState?.thinkingLevel : undefined;
			parts.push(effort ? `${modelId}:${effort.toLowerCase()}` : modelId);
			if (this.connectionState?.serviceTier === "priority") {
				parts.push("fast");
			}
		}
		const usage = this.getConnectionContextUsage();
		if (usage && typeof usage.tokens === "number" && typeof usage.percent === "number") {
			parts.push(`${formatTokenCount(usage.tokens)} (${Math.round(usage.percent)}%)`);
		}
		if (parts.length === 0) return undefined;
		return theme.fg("dim", truncateToWidth(parts.join(" · "), maxWidth, ""));
	}

	private getAgentsViewTrayHint(): string | undefined {
		if (!this.options.returnToAgentsView) {
			return undefined;
		}
		return keyHint("app.agents.back", "manage");
	}

	private getTrayContextLabel(): string | undefined {
		if (this.isInlinePickerOpen()) return undefined;
		return this.getModelContextLabel();
	}


	private getTrayGoalLabel(): string | undefined {
		const goal = this.getGoalState();
		const elapsed = this.goalElapsedClock.read(goal, this.connectionState?.sessionId ?? "");
		switch (goal.status) {
			case "active":
				return `Pursuing goal (${this.formatGoalElapsed(elapsed)})`;
			case "paused":
				return `Goal paused (${this.formatGoalElapsed(elapsed)})`;
			case "budget_limited":
				return `Goal budget limited (${this.formatGoalElapsed(elapsed)})`;
			case "idle":
			case "complete":
			case "error":
				return undefined;
			default: {
				const _exhaustive: never = goal.status;
				return _exhaustive;
			}
		}
	}

	private formatGoalElapsed(seconds: number): string {
		const totalSeconds = Math.max(0, Math.trunc(seconds));
		if (totalSeconds < 60) {
			return `${totalSeconds}s`;
		}
		const minutes = Math.floor(totalSeconds / 60);
		const remainingSeconds = totalSeconds % 60;
		if (minutes < 60) {
			return `${minutes}m ${remainingSeconds.toString().padStart(2, "0")}s`;
		}
		const hours = Math.floor(minutes / 60);
		const remainingMinutes = minutes % 60;
		return `${hours}h ${remainingMinutes.toString().padStart(2, "0")}m`;
	}

	private getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const textBlocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: message.content.filter((c: { type: string }) => c.type === "text");
		return textBlocks
			.map((c) => (c as { text: string }).text)
			.filter((t) => t.length > 0)
			.join(" ");
	}

	private createLegacyScheduledPromptMessage(
		message: Message,
		textContent: string,
	): ReturnType<typeof createScheduledPromptMessage> | undefined {
		const scheduled = this.connectionState?.heartbeat;
		if (
			message.role !== "user" ||
			!scheduled ||
			!this.isTextOnlyUserMessage(message) ||
			textContent.trim() !== scheduled.prompt.trim() ||
			!this.isLikelyScheduledPromptTimestamp(scheduled, message.timestamp)
		) {
			return undefined;
		}

		return createScheduledPromptMessage(scheduled, message.timestamp);
	}

	private isTextOnlyUserMessage(message: Message): boolean {
		if (message.role !== "user") {
			return false;
		}
		if (typeof message.content === "string") {
			return true;
		}
		return message.content.every((content) => content.type === "text");
	}

	private isLikelyScheduledPromptTimestamp(job: AgentCronJob, timestamp: number): boolean {
		const directRunTimes = [job.lastRunAt, job.nextRunAt]
			.map((value) => (value ? Date.parse(value) : Number.NaN))
			.filter((value) => Number.isFinite(value));
		const tolerance = this.scheduledLegacyPromptToleranceMs(job);
		if (directRunTimes.some((runAt) => Math.abs(timestamp - runAt) <= tolerance)) {
			return true;
		}
		return false;
	}

	private scheduledLegacyPromptToleranceMs(job: AgentCronJob): number {
		const intervalMs = job.schedule.intervalMs;
		if (!intervalMs || intervalMs <= 0) {
			return SCHEDULED_LEGACY_PROMPT_MAX_TOLERANCE_MS;
		}
		return Math.min(
			SCHEDULED_LEGACY_PROMPT_MAX_TOLERANCE_MS,
			Math.max(SCHEDULED_LEGACY_PROMPT_MIN_TOLERANCE_MS, intervalMs / 3),
		);
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	private showStatus(message: string, tone: "dim" | "warning" = "dim"): void {
		const children = this.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

		if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
			this.lastStatusText.setText(theme.fg(tone, message));
			this.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		const text = new Text(theme.fg(tone, message), 1, 0);
		this.chatContainer.addChild(spacer);
		this.chatContainer.addChild(text);
		this.lastStatusSpacer = spacer;
		this.lastStatusText = text;
		this.ui.requestRender();
	}

	private async copyFullscreenSelection(text: string): Promise<void> {
		try {
			await copyToClipboard(text);
			this.showStatus("Copied selection to clipboard");
		} catch (error) {
			this.showError(`Failed to copy selection: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	// Local slash commands (/context, /system-prompt, …) print into the chat
	// without round-tripping through the agent, so no user message event echoes
	// the typed command. Render the turn ourselves, mirroring the "user" case
	// above, so the output is anchored to a visible command instead of floating.
	private echoLocalCommand(text: string): void {
		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(
			new UserMessageComponent(text, this.getMarkdownThemeWithSettings(), (name) =>
				this.isRecognizedSlashCommand(name),
			),
		);
	}

	private addMessageToEditorHistory(message: AgentMessage): void {
		if (message.role !== "user") {
			return;
		}
		const textContent = this.getUserMessageText(message);
		if (textContent && !this.createLegacyScheduledPromptMessage(message, textContent)) {
			this.editor.addToHistory?.(textContent);
		}
	}

	private createDisplayedCustomMessageComponent(message: CustomMessage, chat = this.chatContainer): Component {
		if (isSessionSlashCommandMessage(message)) return new SlashCommandMessageComponent(message.content);
		if (isSessionSlashCommandResultMessage(message)) return new SlashCommandResultMessageComponent(message);
		if (
			message.customType === SESSION_SLASH_COMMAND_CUSTOM_TYPE ||
			message.customType === SESSION_SLASH_COMMAND_RESULT_CUSTOM_TYPE
		) {
			return new UserMessageComponent("[Malformed session command message]", this.getMarkdownThemeWithSettings());
		}
		if (isCompactionOutcomeMessage(message)) return new CompactionOutcomeMessageComponent(message);
		if (message.customType === COMPACTION_OUTCOME_CUSTOM_TYPE) {
			return new MalformedCompactionOutcomeMessageComponent();
		}
		if (isRefinementOutcomeMessage(message)) return new RefinementOutcomeMessageComponent(message);
		if (message.customType === REFINEMENT_OUTCOME_CUSTOM_TYPE) {
			return new MalformedRefinementOutcomeMessageComponent();
		}
		if (isAgentSessionMessage(message)) {
			return new AgentMessageComponent(message, this.getMarkdownThemeWithSettings(), {
				agentLabel: this.connectionState?.agentLabel,
				shouldAddLeadingSpace: createConversationSpacing(chat.children).shouldAddLeadingSpace,
			});
		}
		const shellCompletion = createShellCompletionComponent(message, chat.children);
		if (shellCompletion) return shellCompletion;
		if (isInjectedPromptMessage(message)) {
			return new InjectedPromptMessageComponent(message, this.getMarkdownThemeWithSettings());
		}
		const notification = createNativeHostNotificationCell(message, this.getMarkdownThemeWithSettings(), this.connectionState?.agentLabel);
		if (notification) return notification;
		return new CustomMessageComponent(
			message,
			this.bindLocalSessionExtensions
				? this.getLocalSessionHost().getExtensionRunner().getMessageRenderer(message.customType)
				: undefined,
			this.getMarkdownThemeWithSettings(),
		);
	}

	private addMessageToChat(message: AgentMessage, options?: { populateHistory?: boolean }, chat = this.chatContainer): void {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(message.command, this.ui, message.excludeFromContext, {
					suppressLeadingSpace: chat.children.at(-1) instanceof AgentMessageComponent,
				});
				component.setExpanded(this.toolOutputExpanded);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(
					message.exitCode,
					message.cancelled,
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
				);
				chat.addChild(component);
				break;
			}
			case "custom": {
				if (message.display) {
					const component = this.createDisplayedCustomMessageComponent(message, chat);
					if (isExpandable(component)) {
						component.setExpanded(this.toolOutputExpanded);
					}
					if (hasEditDiffsExpansion(component)) {
						component.setEditDiffsExpanded(this.editDiffsExpanded);
					}
					if (isSessionSlashCommandMessage(message) && chat.children.length > 0) {
						chat.addChild(new Spacer(1));
					}
					chat.addChild(component);
				}
				break;
			}
			case "compactionSummary": {
				const component = createCompactionSummaryCell(message, this.getMarkdownThemeWithSettings());
				component.setExpanded(this.toolOutputExpanded);
				chat.addChild(component);
				break;
			}
			case "branchSummary": {
				chat.addChild(new Spacer(1));
				const component = new BranchSummaryMessageComponent(message, this.getMarkdownThemeWithSettings());
				component.setExpanded(this.toolOutputExpanded);
				chat.addChild(component);
				break;
			}
			case "user": {
				const textContent = this.getUserMessageText(message);
				if (textContent) {
					const scheduledMessage = this.createLegacyScheduledPromptMessage(message, textContent);
					if (scheduledMessage) {
						if (chat.children.length > 0) {
							chat.addChild(new Spacer(1));
						}
						const component = new InjectedPromptMessageComponent(
							scheduledMessage,
							this.getMarkdownThemeWithSettings(),
						);
						component.setExpanded(this.toolOutputExpanded);
						chat.addChild(component);
						break;
					}

					if (chat.children.length > 0) {
						chat.addChild(new Spacer(1));
					}
					const skillBlock = parseSkillBlock(textContent);
					if (skillBlock) {
						const component = new SkillInvocationMessageComponent(
							skillBlock,
							this.getMarkdownThemeWithSettings(),
						);
						component.setExpanded(this.toolOutputExpanded);
						chat.addChild(component);
						if (skillBlock.userMessage) {
							const userComponent = new UserMessageComponent(
								skillBlock.userMessage,
								this.getMarkdownThemeWithSettings(),
								(name) => this.isRecognizedSlashCommand(name),
							);
							chat.addChild(userComponent);
						}
					} else {
						const userComponent = new UserMessageComponent(
							textContent,
							this.getMarkdownThemeWithSettings(),
							(name) => this.isRecognizedSlashCommand(name),
						);
						chat.addChild(userComponent);
					}
					if (options?.populateHistory) {
						this.editor.addToHistory?.(textContent);
					}
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					this.hideThinkingBlock,
					this.getMarkdownThemeWithSettings(),
					{
						expanded: this.toolOutputExpanded,
						precededByToolActivity: createConversationSpacing(chat.children).precededByToolActivity,
						mermaidTransform: this.mermaidMarkdownTransform,
						cwd: this.getCurrentCwd(),
					},
				);
				chat.addChild(assistantComponent);
				break;
			}
			case "toolResult": {
				break;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	/**
	 * Render session context to chat. Used for initial load and rebuild after compaction.
	 * @param sessionContext Session context to render
	 * @param options.updateFooter Update footer state
	 * @param options.populateHistory Add user messages to editor history
	 * @param options.clearChat Clear the current transcript immediately before rendering
	 * @param options.limitTranscript Limit transcript replay to the recent tail
	 */
	private orderMessagesForTranscript(messages: AgentMessage[]): AgentMessage[] {
		const summaryIndex = messages.findIndex((message) => message.role === "compactionSummary" && message.transcriptOrder !== "native");
		if (summaryIndex === -1) return messages;
		const summary = messages[summaryIndex];
		if (summary.role !== "compactionSummary") return messages;
		const remaining = messages.filter((_, index) => index !== summaryIndex);
		if (Number.isSafeInteger(summary.retainedMessageCount) && summary.retainedMessageCount! >= 0) {
			const boundary = Math.min(summary.retainedMessageCount!, remaining.length);
			return [...remaining.slice(0, boundary), summary, ...remaining.slice(boundary)];
		}

		// Compatibility for summaries created before retainedMessageCount was added.
		const retained: AgentMessage[] = [];
		const later: AgentMessage[] = [];
		for (const message of remaining) {
			(message.timestamp < summary.timestamp ? retained : later).push(message);
		}
		return [...retained, summary, ...later];
	}

	private async renderSessionContext(
		sessionContext: AgentConnectionSessionContext,
		options: {
			updateFooter?: boolean;
			populateHistory?: boolean;
			clearChat?: boolean;
			limitTranscript?: boolean;
			historyTarget?: ConversationContainer;
			restoredTools?: ReadonlyMap<string, ToolExecutionComponent>;
			loadOlderHistory?: AgentConnectionSnapshot["loadOlderHistory"];
		} = {},
	): Promise<void> {
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		const chat = options.historyTarget ?? this.chatContainer;
		if (!options.historyTarget) {
			this.ui.onScrollNearTop = undefined;
			this.resetPendingToolState();
			this.ipythonToolComponents.clear();
			this.lateIpythonSentAgentMessages.clear();
		}
		const transcriptMessages = this.orderMessagesForTranscript(sessionContext.messages);
		const messagesToRender = options.limitTranscript ? initialRenderMessages(transcriptMessages) : transcriptMessages;
		const renderedPendingTools = new Map<string, ToolExecutionComponent>();
		const toolNames: string[] = [];
		for (const message of messagesToRender) {
			if (message.role !== "assistant") {
				continue;
			}
			for (const content of message.content) {
				if (content.type === "toolCall") {
					toolNames.push(content.name);
				}
			}
		}
		await this.preloadToolDefinitions(toolNames);
		if (!this.isCurrentConnectionGeneration(connection, generation)) return;

		if (options.clearChat) {
			chat.clear();
		}

		if (options.updateFooter) {
			this.footer.invalidate();
			this.updateEditorBorderColor();
		}

		if (options.populateHistory) {
			for (const message of sessionContext.messages) {
				this.addMessageToEditorHistory(message);
			}
		}

		const renderOptions = { ...options, populateHistory: false };

		if (messagesToRender.length < sessionContext.messages.length) {
			chat.addChild(
				new Text(
					theme.fg(
						"dim",
						`Showing latest ${messagesToRender.length} of ${sessionContext.messages.length} messages for faster open.`,
					),
					1,
					0,
				),
			);
			chat.addChild(new Spacer(1));
		}

		for (const message of messagesToRender) {
			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				this.addMessageToChat(message, undefined, chat);
				// Render tool call components
				for (const content of message.content) {
					if (content.type === "toolCall") {
						// The live lane can finish during the older read. Keep the original
						// component even after it leaves the pending-tools map.
						const restored = options.restoredTools?.get(content.id);
						if (restored) {
							chat.addChild(restored);
							continue;
						}
						const component = new ToolExecutionComponent(
							content.name,
							content.id,
							content.arguments,
							{
								showImages: this.settingsManager.getShowImages(),
								agentLabel: this.connectionState?.agentLabel,
								shouldAddLeadingSpace: createConversationSpacing(chat.children).shouldAddLeadingSpace,
								includeImageDimensions: false,
							},
							this.getCachedToolDefinition(content.name),
							this.ui,
							this.getCurrentCwd(),
						);
						// Historical inputs are snapshots, not live argument streams.
						component.setArgsComplete();
						component.setExpanded(this.toolOutputExpanded);
						component.setEditDiffsExpanded(this.editDiffsExpanded);
						selectLatestToolExpandHint(chat.children, component);
						chat.addChild(component);
						if (!options.historyTarget) this.registerIpythonToolComponent(content.name, content.id, component);

						if (message.stopReason === "aborted" || message.stopReason === "error") {
							let errorMessage: string;
							if (message.stopReason === "aborted") {
								const retryAttempt = this.getRetryAttempt();
								errorMessage =
									retryAttempt > 0
										? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
										: message.errorMessage && message.errorMessage !== "Request was aborted"
											? message.errorMessage
											: "Operation aborted";
							} else {
								errorMessage = message.errorMessage || "Error";
							}
							component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
						} else {
							renderedPendingTools.set(content.id, component);
						}
					}
				}
			} else if (message.role === "toolResult") {
				// Match tool results to pending tool components
				const component = renderedPendingTools.get(message.toolCallId);
				if (component) {
					component.updateResult(message);
					renderedPendingTools.delete(message.toolCallId);
				}
			} else {
				// All other messages use standard rendering
				this.addMessageToChat(message, renderOptions, chat);
			}
		}

		if (options.historyTarget) return;
		if (options.loadOlderHistory) {
			attachTranscriptPager(this.ui, chat, options.loadOlderHistory,
				(window, historyTarget) => this.renderSessionContext(
					{ ...sessionContext, messages: window.messages },
					{ historyTarget, restoredTools: renderedPendingTools },
				),
				(window) => {
					this.completedTranscriptItems = { ...window.completedItemRevisions, ...this.completedTranscriptItems };
					this.transcriptTurns = { ...window.transcriptTurns, ...this.transcriptTurns };
				},
			);
		}
		this.updateWorkingPulse();
		for (const [toolCallId, component] of renderedPendingTools) {
			component.setIncludeImageDimensions(true);
			this.pendingTools.set(toolCallId, component);
		}
		this.ui.requestRender();
	}

	async renderInitialMessages(): Promise<void> {
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		const snapshot = await measureAsync("snapshot.initial_total", () => this.agentConnection.getInitialSnapshot());
		if (!this.isCurrentConnectionGeneration(connection, generation)) return;
		this.completedTranscriptItems = snapshot.completedItemRevisions ?? {};
		this.transcriptTurns = snapshot.transcriptTurns ?? {};
		this.restoredStreamingItems = new Set(snapshot.streamingItemIds ?? []);
		this.streamingBirthPrefixes = snapshot.streamingPrefixes ?? {};
		const context = this.getSessionContextFromConnectionSnapshot(snapshot);
		const state = snapshot.state;
		const streamingMessage = snapshot.streamingMessage;
		this.rlmNodeId = snapshot.parent?.childId;
		this.seedSubagentSummary(snapshot.children);
		this.applyConnectionStateSnapshot(state);
		this.restoreTurnStartFromMessages(context.messages, snapshot.activeTurnStartedAt);
		await measureAsync("transcript.render_context_to_request_render", () =>
			this.renderSessionContext(context, {
				updateFooter: true,
				populateHistory: true,
				limitTranscript: !snapshot.loadOlderHistory,
				loadOlderHistory: snapshot.loadOlderHistory,
			}),
		);
		if (!this.isCurrentConnectionGeneration(connection, generation)) return;
		await measureAsync("transcript.restore_streaming_snapshot", () =>
			this.restoreStreamingMessageFromSnapshot(streamingMessage),
		);

		// Show compaction info if session was compacted
		const compactionCount = state.compactionCount;
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.showStatus(`Session compacted ${times}`);
		}
	}

	private async restoreStreamingMessageFromSnapshot(message: AgentMessage | undefined): Promise<void> {
		if (message?.role === "assistant") {
			this.startAssistantStreamingMessage(message);
			for (const content of message.content) {
				if (content.type === "toolCall") {
					this.startedToolCalls.add(content.id);
					await this.getOrCreatePendingToolComponent(content);
				}
			}
		}
	}

	private getSessionContextFromConnectionSnapshot(snapshot: AgentConnectionSnapshot): AgentConnectionSessionContext {
		if (snapshot.sessionContext) {
			return snapshot.sessionContext;
		}
		return {
			messages: snapshot.messages,
			thinkingLevel: snapshot.state.thinkingLevel,
			serviceTier: snapshot.state.serviceTier,
			model: snapshot.state.model
				? { provider: snapshot.state.model.provider, modelId: snapshot.state.model.id }
				: null,
		};
	}

	async getUserInput(): Promise<string | undefined> {
		if (this.agentsViewRequest) {
			return undefined;
		}
		return new Promise((resolve) => {
			this.onInputCallback = (text: string | undefined) => {
				this.onInputCallback = undefined;
				resolve(text);
			};
		});
	}

	private async rebuildChatFromMessages(): Promise<void> {
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		// A queued turn can start while compaction history is loading. Install
		// the same item/revision fence as reconnect before releasing queued live
		// events, otherwise messages included in history are appended again.
		const snapshot = await connection.getInitialSnapshot();
		if (!this.isCurrentConnectionGeneration(connection, generation)) return;
		await this.renderResyncedSession(snapshot);
	}

	private handleEscape(): void {
		this.clearCtrlCExitHint();
		if (this.sideQuestionEvent) {
			this.clearEscapeRepeat();
			this.clearSideQuestion({ abort: true });
			return;
		}
		if (this.queueSelection?.isBrowsing) {
			if (!this.pendingQueueEdit) {
				this.queueFeedback = undefined;
				this.clearInputBar();
			}
			return;
		}
		const action = this.takeEscapeRepeatAction();
		if (action === "tree") {
			void this.showTreeSelector();
			return;
		}
		if (action === "clear") {
			this.clearInputBar();
			return;
		}

		this.armEscapeRepeat(this.hasInterruptibleWork() || this.editor.getText().length === 0 ? "tree" : "clear");
		this.interruptOrClearInput();
	}

	private armEscapeRepeat(action: "tree" | "clear"): void {
		this.clearEscapeRepeat();
		this.escapeRepeatAction = action;
		this.escapeRepeatExpiresAt = Date.now() + InteractiveMode.ESCAPE_REPEAT_WINDOW_MS;
		this.escapeRepeatTimer = setTimeout(() => {
			this.clearEscapeRepeat();
		}, InteractiveMode.ESCAPE_REPEAT_WINDOW_MS);
		this.escapeRepeatTimer.unref?.();
	}

	private takeEscapeRepeatAction(): "tree" | "clear" | undefined {
		if (!this.escapeRepeatAction || this.escapeRepeatExpiresAt <= Date.now()) {
			this.clearEscapeRepeat();
			return undefined;
		}
		const action = this.escapeRepeatAction;
		this.clearEscapeRepeat();
		return action;
	}

	private clearEscapeRepeat(): void {
		if (this.escapeRepeatTimer) {
			clearTimeout(this.escapeRepeatTimer);
			this.escapeRepeatTimer = undefined;
		}
		this.escapeRepeatAction = undefined;
		this.escapeRepeatExpiresAt = 0;
	}

	private handleCtrlC(): void {
		this.clearEscapeRepeat();
		if (this.isCtrlCExitHintVisible()) {
			void this.shutdown();
			return;
		}
		this.handleInterruptKey();
	}

	private handleInterruptKey(): void {
		this.clearEscapeRepeat();
		this.interruptOrClearInput();
		this.showCtrlCExitHint();
	}

	private interruptOrClearInput(): void {
		this.traceUploadAllAbortController?.abort(new Error("Trace upload cancelled"));
		if (this.sideQuestionEvent?.status === "running") {
			this.abortSideQuestion(this.sideQuestionEvent.id, true);
		}
		const retryInterrupt =
			this.getRetryAttempt() > 0 ? this.agentConnection.abortRetry() : undefined;
		if (this.isAgentCompacting()) {
			void this.agentConnection.abortCompaction();
			void this.agentConnection.abortBranchSummary();
		}
		if (this.isBashRunning()) {
			void this.agentConnection.abortBash();
		}
		// Always ask the server to interrupt. Gating on the local isStreaming
		// flag left server-initiated turns (goal continuations, agent wake
		// messages) uninterruptible whenever the flag desynced — the spinner
		// rendered from turn state while Esc aborted nothing. A retry-specific
		// abort already maps to session/interrupt on Native, so don't send both.
		// The request is a safe no-op when nothing is running, and the queue is
		// preserved server-side (draining resumes on the next submit or queued-
		// message edit).
		const interrupt = retryInterrupt ?? this.agentConnection.abort();
		void interrupt.catch((error) => {
			this.showError(error instanceof Error ? error.message : String(error));
		});
	}

	private showCtrlCExitHint(): void {
		if (this.ctrlCExitHintTimer) {
			clearTimeout(this.ctrlCExitHintTimer);
		}
		this.ctrlCExitHintExpiresAt = Date.now() + InteractiveMode.EXIT_HINT_DURATION_MS;
		this.ctrlCExitHintTimer = setTimeout(() => {
			this.ctrlCExitHintTimer = undefined;
			if (!this.isCtrlCExitHintVisible()) {
				this.ctrlCExitHintExpiresAt = 0;
				this.subagentSummaryLine.invalidate();
				this.ui.requestRender();
			}
		}, InteractiveMode.EXIT_HINT_DURATION_MS);
		this.ctrlCExitHintTimer.unref?.();
		this.subagentSummaryLine.invalidate();
		this.ui.requestRender();
	}

	private clearCtrlCExitHint(options: { render?: boolean } = {}): void {
		if (!this.ctrlCExitHintTimer && this.ctrlCExitHintExpiresAt === 0) {
			return;
		}
		if (this.ctrlCExitHintTimer) {
			clearTimeout(this.ctrlCExitHintTimer);
			this.ctrlCExitHintTimer = undefined;
		}
		this.ctrlCExitHintExpiresAt = 0;
		if (options.render !== false) {
			this.subagentSummaryLine.invalidate();
			this.ui.requestRender();
		}
	}

	private isCtrlCExitHintVisible(): boolean {
		return this.ctrlCExitHintExpiresAt > Date.now();
	}

	private handleCtrlD(): void {
		void this.shutdown();
	}

	/**
	 * Gracefully shutdown the agent.
	 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
	 * repaint the final frame while the process is exiting.
	 */
	private isShuttingDown = false;

	private async shutdown(): Promise<void> {
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;
		this.unregisterSignalHandlers();
		this.clearCtrlCExitHint({ render: false });

		// The loaded window already tells us whether there is a session to
		// resume. Computing exact /session counts would page the entire journal.
		const sessionState = this.connectionState;

		// Drain any in-flight Kitty key release events before stopping.
		// This prevents escape sequences from leaking to the parent shell over slow SSH.
		await this.ui.terminal.drainInput(1000);

		this.stop();
		try {
			await this.agentConnection.dispose();
		} finally {
			await this.options.onShutdown?.();
		}
		const resumeHint = formatResumeHint(sessionState);
		if (resumeHint && !this.options.exitAfterOnboarding) {
			console.log(resumeHint);
		}
		// A Ctrl+C/SIGHUP shutdown during explicit onboarding is an abort, not
		// a successful configuration. It cannot use the normal run() result path.
		process.exit(this.options.exitAfterOnboarding ? 1 : 0);
	}

	/**
	 * Tear down the session's terminal UI before handing the terminal back to the
	 * agents view. Drains in-flight Kitty/SSH key-release sequences so they don't
	 * leak into the parent UI, then stops the renderer and theme watcher. Safe to
	 * call from a crash path too; idempotent via stop().
	 */
	async teardownSessionUi(options: { preserveAltScreen?: boolean } = {}): Promise<void> {
		await this.ui.terminal.drainInput(1000).catch(() => undefined);
		this.releasePromptStashSession();
		this.stop({ preserveAltScreen: options.preserveAltScreen });
		stopThemeWatcher();
	}

	private handleAgentsBack(): boolean {
		if (this.editor.getText().trim()) {
			return false;
		}
		if (!this.options.returnToAgentsView) {
			void this.requestAgentsView();
			return true;
		}
		void this.returnToAgentsView();
		return true;
	}

	private async requestAgentsView(): Promise<void> {
		if (!this.options.returnToAgentsView) {
			this.showStatus("The agents view needs the daemon; start without --no-daemon to browse sessions");
			return;
		}
		await this.returnToAgentsView();
	}

	private async returnToAgentsView(request: "agents_view" | "scoped_agents_view" = "agents_view"): Promise<void> {
		if (this.isShuttingDown || this.agentsViewRequest) return;
		this.stashDraftForAgentsView();
		this.agentsViewRequest = request;
		this.isShuttingDown = true;
		this.unregisterSignalHandlers();

		await this.teardownSessionUi({ preserveAltScreen: true });
		let handoffComplete = false;
		try {
			try {
				if (!this.options.preserveAgentConnectionOnHandoff) {
					await this.agentConnection.dispose();
				}
			} finally {
				await this.options.onShutdown?.();
				this.onInputCallback?.(undefined);
				handoffComplete = true;
			}
		} finally {
			if (!handoffComplete) {
				this.ui.terminal.leaveAltScreen();
				this.ui.terminal.showCursor();
			}
		}
	}

	private emergencyTerminalExit(): never {
		this.isShuttingDown = true;
		this.unregisterSignalHandlers();
		killTrackedDetachedChildren();
		// The terminal is gone. Do not run normal shutdown because TUI and
		// extension cleanup can write restore sequences and re-trigger EIO.
		process.exit(129);
	}

	/**
	 * Last-resort handler for uncaught exceptions. The TUI puts stdin into raw
	 * mode and hides the cursor; without this handler, an uncaught throw tears
	 * down the process while leaving the terminal broken (no echo), requiring
	 * `stty sane` / console reset to recover.
	 *
	 * Unlike emergencyTerminalExit, the terminal is still alive here, so we
	 * call ui.stop() to restore cooked mode, the cursor, and disable bracketed
	 * paste / Kitty / modifyOtherKeys sequences.
	 */
	private uncaughtCrash(error: Error): never {
		if (this.isShuttingDown) {
			process.exit(1);
		}
		this.isShuttingDown = true;
		try {
			this.unregisterSignalHandlers();
		} catch {
			/* ignore */
		}
		try {
			killTrackedDetachedChildren();
		} catch {
			/* ignore */
		}
		try {
			this.ui.stop();
		} catch {
			/* ignore */
		}
		console.error(`${APP_NAME} exiting due to uncaughtException:`);
		console.error(error);
		process.exit(1);
	}

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 */
	private async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested) return;
		await this.shutdown();
	}

	private registerSignalHandlers(): void {
		this.unregisterSignalHandlers();

		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				// SIGHUP no longer hard-exits: graceful shutdown restores the
				// terminal first. A genuinely dead terminal surfaces as EIO on
				// restore writes, which the stdout/stderr error handler converts
				// into emergencyTerminalExit.
				killTrackedDetachedChildren();
				void this.shutdown();
			};
			process.prependListener(signal, handler);
			this.signalCleanupHandlers.push(() => process.off(signal, handler));
		}

		const terminalErrorHandler = (error: Error) => {
			if (isDeadTerminalError(error)) {
				this.emergencyTerminalExit();
			}
			throw error;
		};
		process.stdout.on("error", terminalErrorHandler);
		process.stderr.on("error", terminalErrorHandler);
		this.signalCleanupHandlers.push(() => process.stdout.off("error", terminalErrorHandler));
		this.signalCleanupHandlers.push(() => process.stderr.off("error", terminalErrorHandler));

		// Restore the terminal before the process dies on any uncaught throw.
		const uncaughtExceptionHandler = (error: Error) => this.uncaughtCrash(error);
		process.prependListener("uncaughtException", uncaughtExceptionHandler);
		this.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
	}

	private unregisterSignalHandlers(): void {
		for (const cleanup of this.signalCleanupHandlers) {
			cleanup();
		}
		this.signalCleanupHandlers = [];
	}

	private handleCtrlZ(): void {
		if (process.platform === "win32") {
			this.showStatus("Suspend to background is not supported on Windows");
			return;
		}

		// Keep the event loop alive while suspended. Without this, stopping the TUI
		// can leave Node with no ref'ed handles, causing the process to exit on fg
		// before the SIGCONT handler gets a chance to restore the terminal.
		const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

		// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
		// kill the backgrounded process. The handler is removed on resume.
		const ignoreSigint = () => {};
		process.on("SIGINT", ignoreSigint);

		// Set up handler to restore TUI when resumed
		process.once("SIGCONT", () => {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			this.ui.start();
			// ui.stop() left the alt screen before suspending; re-enter it
			if (this.fullscreenEnabled) {
				this.applyFullscreen(true);
			}
			this.ui.requestRender(true);
		});

		try {
			// Stop the TUI (restore terminal to normal mode)
			this.ui.stop();

			// Send SIGTSTP to process group (pid=0 means all processes in group)
			process.kill(0, "SIGTSTP");
		} catch (error) {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			throw error;
		}
	}

	private async handleFollowUp(): Promise<void> {
		if (this.queueSelection?.isStale) return;
		const selected = this.queueSelection?.selected;
		if (selected) {
			await this.switchQueueDelivery(selected);
			return;
		}
		const editorText = this.editor.getText();
		const text = (this.editor.getExpandedText?.() ?? editorText).trim();
		if (!text || !this.editor.onSubmit) return;

		// Unlike Enter, Alt+Enter does not go through Editor.submitValue(), so
		// capture and clear synchronously before an async/local handler can yield.
		this.pendingSubmittedPromptStash = this.snapshotPromptStash(editorText);
		this.editor.setText("");
		this.submittedInputBehavior = "followUp";
		// onSubmit consumes the behavior flag and bumps the generation synchronously;
		// capture the generation so an older failed submit never clobbers newer
		// typing or submissions.
		const submission = this.editor.onSubmit(text);
		this.submittedInputBehavior = "steer";
		const submissionGeneration = this.inputSubmissionGeneration;
		try {
			await submission;
		} catch (error) {
			if (submissionGeneration === this.inputSubmissionGeneration && this.editor.getText().length === 0) {
				this.editor.setText(text);
			}
			throw error;
		}
	}

	private async switchQueueDelivery(selected: QueueSelectionItem): Promise<void> {
		if (this.pendingQueueEdit || this.pendingQueueMove) return;
		if (selected.waitingReadOnly) {
			this.queueFeedback = "Queued input is read-only; nothing changed";
			this.ui.requestRender();
			return;
		}
		const entry = this.getConnectionQueue().ordered?.find((item) => item.id === selected.id);
		if (!entry?.id || entry.deliveryLocked || (entry.editable === false && !entry.deliveryEditable)) {
			this.queueFeedback = "Delivery mode cannot be changed for this queued input";
			this.ui.requestRender();
			return;
		}
		const delivery = selected.lane === "steering" ? "followUp" : "steer";
		const label = queueDeliveryLabel(delivery);
		const token = Symbol("pending-queue-delivery");
		const connection = this.agentConnection;
		const sessionGeneration = this.sessionEventGeneration;
		this.pendingQueueEdit = token;
		this.queueFeedback = `Switching to ${label}…`;
		this.ui.requestRender();
		await this.enqueueQueueMutation(async () => {
			const isCurrent = () => this.pendingQueueEdit === token && this.isCurrentConnectionGeneration(connection, sessionGeneration);
			if (!isCurrent()) return;
			let status: AgentConnectionQueuedMessageMutationStatus = "rejected";
			try {
				status = await connection.mutateQueuedMessage(selected.lane, selected.index, selected.text, {
					type: "delivery", delivery, queueItemId: entry.id,
				});
			} catch {
				// Leave the queued edit and stashed draft intact on transport failure.
			}
			// Apply the Native queue snapshot before updating the selection and feedback.
			await this.sessionEventQueue;
			if (!isCurrent()) return;
			this.pendingQueueEdit = undefined;
			this.refreshQueueSelectionFromState();
			this.queueFeedback = status === "applied" ? `Delivery switched to ${label}`
				: status === "unsupported" ? "Switching delivery requires a newer daemon"
				: "Could not switch queued delivery";
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
		});
	}

	private refreshQueueSelectionAt(
		queue: AgentConnectionQueueState,
		selected: QueueSelectionItem,
		index: number,
	): void {
		if (!this.queueSelection.refreshAt(queue, selected.lane, index, selected.text)) {
			this.queueFeedback = undefined;
			this.ui.requestRender();
		}
	}

	private browseQueueSelection(direction: -1 | 1): void {
		if (this.pendingQueueEdit || this.pendingQueueMove) return;
		const text = this.queueSelection.move(this.getConnectionQueue(), this.editor.getText(), direction);
		if (text === undefined) return;
		this.queueFeedback = undefined;
		this.setEditorTextFromQueueSelection(text);
		this.ui.requestRender();
	}

	/** Serializes queue mutations so rapid keypresses never race each other or use stale indices. */
	private enqueueQueueMutation<T>(run: () => Promise<T>): Promise<T> {
		const next = this.queueMutationChain.then(run, run);
		this.queueMutationChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private moveQueueSelection(direction: -1 | 1): void {
		if (this.getConnectionQueue().ordered) {
			this.showStatus("Strict FIFO: queued messages keep their admission order");
			return;
		}
		if (this.pendingQueueEdit || !this.queueSelection.selected) return;
		const sessionGeneration = this.sessionEventGeneration;
		void this.enqueueQueueMutation(async () => {
			if (sessionGeneration !== this.sessionEventGeneration) return;
			const selected = this.queueSelection.selected;
			if (!selected) return;
			this.pendingQueueMove = true;
			const actionsBefore = this.connectionState?.sessionActions;
			try {
				const status = await this.agentConnection.mutateQueuedMessage(
					selected.lane,
					selected.index,
					selected.text,
					{
						type: "move",
						direction,
					},
				);
				if (sessionGeneration !== this.sessionEventGeneration) return;
				await this.sessionEventQueue;
				if (sessionGeneration !== this.sessionEventGeneration) return;
				// The move's event can land after the response; mirror it locally (events assign a fresh sessionActions).
				if (status === "applied" && actionsBefore && this.connectionState?.sessionActions === actionsBefore) {
					const queue = this.getConnectionQueue();
					const lane = queue[selected.lane];
					const target = selected.index + direction;
					if (lane[selected.index] === selected.text && target >= 0 && target < lane.length) {
						[lane[selected.index], lane[target]] = [lane[target] as string, selected.text];
						this.patchConnectionState({
							sessionActions: { ...actionsBefore, steering: queue.steering, followUps: queue.followUp },
						});
						this.updatePendingMessagesDisplay();
					}
				}
				this.refreshQueueSelectionAt(
					this.getConnectionQueue(),
					selected,
					status === "applied" ? selected.index + direction : selected.index,
				);
				if (status === "applied") this.ui.requestRender();
				else if (status === "unsupported") this.showStatus("Queue editing requires a newer daemon");
				else this.showStatus("Queue changed; reorder not applied");
			} finally {
				this.pendingQueueMove = false;
			}
		}).catch((error) => {
			if (sessionGeneration === this.sessionEventGeneration) {
				this.refreshQueueSelectionFromState();
				this.showError(error instanceof Error ? error.message : String(error));
			}
		});
	}

	/**
	 * Save or remove the selected queue entry without changing its delivery mode.
	 */
	private async applyQueueSelection(text: string): Promise<void> {
		const selected = this.queueSelection.selected;
		if (this.pendingQueueEdit || !selected) return;
		const trimmed = text.trim();
		const selectedEntry = this.getConnectionQueue().ordered?.find((entry) => entry.id === selected.id);
		if (trimmed && trimmed === selected.text.trim()) {
			this.setEditorTextFromQueueSelection(this.queueSelection.reset());
			this.queueFeedback = "Queued input unchanged";
			this.ui.requestRender();
			return;
		}
		if (trimmed && selectedEntry?.editable === false) {
			this.setEditorTextFromQueueSelection(text);
			this.queueFeedback = "Queued input is read-only; nothing changed";
			this.ui.requestRender();
			return;
		}
		const pendingQueueEdit = Symbol("pending-queue-edit");
		this.pendingQueueEdit = pendingQueueEdit;
		this.queueFeedback = trimmed ? "Saving queued edit…" : "Removing queued input…";
		this.ui.requestRender();
		const sessionGeneration = this.sessionEventGeneration;
		const submissionGeneration = this.inputSubmissionGeneration;
		const mutation =
			trimmed.length === 0
				? ({ type: "delete" } as const)
				: ({
						type: "replace",
						text: trimmed,
						images: this.collectQueueReplaceImages(trimmed),
						lane: selected.lane,
					} as const);
		const editorTextBefore = this.editor.getText();
		const discardStaleSelection = (): boolean => {
			if (sessionGeneration === this.sessionEventGeneration) return false;
			if (this.pendingQueueEdit === pendingQueueEdit) {
				this.pendingQueueEdit = undefined;
				this.queueSelection.reset();
				if (submissionGeneration === this.inputSubmissionGeneration && this.editor.getText() === editorTextBefore) {
					this.setEditorTextFromQueueSelection("");
				}
				this.ui.requestRender();
			}
			return true;
		};
		return this.enqueueQueueMutation(async () => {
			if (discardStaleSelection()) return;
			let status: AgentConnectionQueuedMessageMutationStatus;
			if (this.queueSelection.selected === selected) {
				try {
					status = await this.agentConnection.mutateQueuedMessage(
						selected.lane,
						selected.index,
						selected.text,
						{ ...mutation, queueItemId: selected.id },
					);
				} catch (error) {
					if (discardStaleSelection()) return;
					this.queueFeedback = "Could not save the queued change";
					// The editor was already cleared by Enter; restore the edit before surfacing the error.
					const editorUntouched =
						submissionGeneration === this.inputSubmissionGeneration && this.editor.getText() === editorTextBefore;
					if (editorUntouched) {
						this.setEditorTextFromQueueSelection(text);
					}
					if (!this.queueSelection.isBrowsing) {
						this.queueSelection.replaceDraft(editorUntouched ? text : this.editor.getText());
					}
					throw error;
				}
			} else {
				status = "rejected";
			}
			if (discardStaleSelection()) return;
			const editorUntouched =
				submissionGeneration === this.inputSubmissionGeneration && this.editor.getText() === editorTextBefore;
			if (status === "applied") {
				if (trimmed) this.editor.addToHistory?.(trimmed);
				const draft = this.queueSelection.reset();
				if (editorUntouched) this.setEditorTextFromQueueSelection(draft);
				this.queueFeedback = trimmed ? "Queued edit saved" : "Queued input removed";
			} else {
				// Enter submissions clear the editor before onSubmit runs; restore the
				// edit so a failed mutation never swallows it.
				if (editorUntouched) this.setEditorTextFromQueueSelection(text);
				if (!this.queueSelection.isBrowsing) {
					this.queueSelection.replaceDraft(editorUntouched ? text : this.editor.getText());
				}
				this.queueFeedback = status === "invalid" ? "Invalid session command; edit kept"
					: status === "unsupported" ? "Queue editing requires a newer daemon"
					: "Queue changed; edit kept";
			}
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
		}).finally(() => {
			if (this.pendingQueueEdit === pendingQueueEdit) {
				this.pendingQueueEdit = undefined;
				// Reconcile queue events that arrived while the edit was pending.
				this.refreshQueueSelectionFromState();
			}
		});
	}

	/**
	 * Images for a queue replace: undefined preserves the server's images (some
	 * markers cannot be resolved by this client), [] clears, a list replaces.
	 */
	private collectQueueReplaceImages(text: string): ImageContent[] | undefined {
		const markers = [...new Set(imageMarkerIds(text))];
		if (markers.length === 0) return [];
		const resolved = markers.map((markerId) => this.pastedImages.get(markerId));
		return resolved.every((image) => image !== undefined)
			? resolved.map((image) => ({ ...(image as ImageContent) }))
			: undefined;
	}

	private setEditorTextFromQueueSelection(text: string): void {
		this.clipboardPasteGeneration++;
		this.isApplyingQueueSelectionText = true;
		try {
			this.editor.setText(text);
		} finally {
			this.isApplyingQueueSelectionText = false;
		}
	}

	private getQueueSelectionHeader(): string | undefined {
		const back = `${this.getAppKeyDisplay("app.input.clear")} back`;
		if (this.queueSelection.isStale) return theme.fg("warning", `Queue changed · ${back}`);
		const selected = this.queueSelection.selected;
		if (!selected) return undefined;
		const lane = queueDeliveryLabel(selected.lane === "steering" ? "steer" : "followUp");
		const label = `Queue: ${lane} ${selected.index + 1}`;
		if (selected.waitingReadOnly) {
			return theme.fg("accent", `${label} · waiting · read-only · ${back}`);
		}
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const entry = this.getConnectionQueue().ordered?.find((item) => item.id === selected.id);
		const action = entry?.editable === false ? "read-only" : `${submit} saves`;
		const target = selected.lane === "steering" ? "follow" : "steer";
		const switchHint = entry?.id && !entry.deliveryLocked && (entry.editable !== false || entry.deliveryEditable)
			? ` · ${this.getAppKeyDisplay("app.message.followUp")} to ${target}` : "";
		return theme.fg("accent", `${label}${switchHint} · ${action} · ${back} · clear text + ${submit} removes`);
	}

	private updateEditorBorderColor(): void {
		const editorTheme = getEditorTheme();
		this.editor.borderColor = editorTheme.borderColor;
		this.editor.backgroundColor = editorTheme.backgroundColor;
		this.ui.requestRender();
	}

	private getCompactQueueEditorRows(): number | undefined {
		const rows = this.ui.terminal.rows;
		if (rows < 9 || rows > 10 || !this.ui.isFullscreen() || this.queuedMessagesContainer.children.length === 0 ||
			this.editorContainer.children[0] !== this.defaultEditor) return undefined;
		// The fullscreen dock clips from the top. Reserve one row for the queue
		// and up to two for the compact tray before budgeting the composer.
		return rows - FULLSCREEN_MIN_TRANSCRIPT_ROWS - 1 - 2;
	}

	private getPromptDockComponents(): Component[] {
		return [this.recapContainer, this.queuedMessagesContainer, this.editorContainer, this.subagentSummaryLine, this.footerSlot];
	}

	/** Enter or leave fullscreen rendering without touching the persisted setting. */
	private applyFullscreen(enabled: boolean): void {
		if (enabled) {
			if (!process.stdout.isTTY) return;
			this.ui.enterFullscreen({
				scroll: [
					this.headerContainer,
					this.mainViewContainer,
					this.widgetContainerAbove,
					this.sideQuestionContainer,
					this.widgetContainerBelow,
				],
				dock: this.promptDock,
				mouse: this.settingsManager.getFullscreenMouse(),
			});
		} else {
			this.ui.exitFullscreen();
		}
	}

	private setFullscreenMode(enabled: boolean): void {
		this.settingsManager.setFullscreen(enabled);
		if (enabled && !process.stdout.isTTY) {
			this.fullscreenEnabled = false;
			this.showStatus("Fullscreen rendering requires an interactive terminal");
			return;
		}
		this.fullscreenEnabled = enabled;
		this.applyFullscreen(enabled);
		const followKey = this.getEditorKeyDisplay("tui.viewport.follow");
		this.showStatus(
			enabled
				? `Fullscreen rendering on — wheel/pageUp scroll, ${followKey} follows output`
				: "Fullscreen rendering off",
		);
	}

	private toggleToolOutputExpansion(): void {
		const detail = this.toolOutputExpanded ? "collapsed" : this.editDiffsExpanded ? "expanded" : "details";
		this.setChatDetail(detail);
		try {
			this.settingsManager.setConversationDetail(detail);
		} catch {
			this.showWarning("Could not save the conversation display mode to settings.json.");
		}
	}

	private setToolsExpanded(expanded: boolean): void {
		this.setChatDetail(expanded ? "expanded" : "collapsed");
	}

	/** Presentation only: never rewrite messages, settings, or the session trace. */
	private setChatDetail(detail: ConversationDetailSetting): void {
		this.conversationDetail = detail;
		this.applyChatExpansion();
	}

	private applyChatExpansion(): void {
		const activeHeader = this.customHeader ?? this.builtInHeader;
		if (isExpandable(activeHeader)) {
			activeHeader.setExpanded(this.toolOutputExpanded);
		}
		for (const child of new Set([
			...this.chatContainer.children,
			...this.pendingBashComponents,
			this.activeBashComponent,
			this.sideQuestionComponent,
		])) {
			if (child instanceof AssistantMessageComponent) {
				child.setHideThinkingBlock(this.hideThinkingBlock);
			}
			if (isExpandable(child)) {
				child.setExpanded(this.toolOutputExpanded);
			}
			if (hasEditDiffsExpansion(child)) {
				child.setEditDiffsExpanded(this.editDiffsExpanded);
			}
		}
		// Expanding/collapsing changes blocks above the viewport, which would
		// otherwise force a full redraw that scrolls to the top and replays the
		// whole transcript. Keep the user anchored at their current position.
		// Fullscreen frames have no scrollback to preserve.
		if (this.ui.isFullscreen()) {
			this.ui.requestRender();
		} else {
			this.ui.requestRenderPreservingViewport();
		}
	}

	private openExternalEditor(): void {
		// Determine editor (respect $VISUAL, then $EDITOR)
		const editorCmd = process.env.VISUAL || process.env.EDITOR;
		if (!editorCmd) {
			this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const currentText = this.editor.getExpandedText?.() ?? this.editor.getText();
		const tmpFile = path.join(os.tmpdir(), `pi-editor-${Date.now()}.pi.md`);

		try {
			// Write current content to temp file
			fs.writeFileSync(tmpFile, currentText, "utf-8");

			// Stop TUI to release terminal
			this.ui.stop();

			// Split by space to support editor arguments (e.g., "code --wait")
			const [editor, ...editorArgs] = editorCmd.split(" ");

			// Spawn editor synchronously with inherited stdio for interactive editing
			const result = spawnSync(editor, [...editorArgs, tmpFile], {
				stdio: "inherit",
				shell: process.platform === "win32",
			});

			// On successful exit (status 0), replace editor content
			if (result.status === 0) {
				const newContent = fs.readFileSync(tmpFile, "utf-8").replace(/\n$/, "");
				this.editor.setText(newContent);
			}
			// On non-zero exit, keep original text (no action needed)
		} finally {
			// Clean up temp file
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// Ignore cleanup errors
			}

			// Restart TUI
			this.ui.start();
			// ui.stop() left fullscreen so the editor got a clean terminal
			if (this.fullscreenEnabled) {
				this.applyFullscreen(true);
			}
			// Force full re-render since external editor uses alternate screen
			this.ui.requestRender(true);
		}
	}

	private clearInputBar(): void {
		this.clipboardPasteGeneration++;
		this.clearEscapeRepeat();
		this.clearCtrlCExitHint({ render: false });
		// Leaving browse mode restores the stashed draft instead of arming an
		// accidental empty-submit delete of the selected queued message.
		this.editor.setText(this.queueSelection.hasDraft ? this.queueSelection.reset() : "");
		this.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("error", `Error: ${errorMessage}`), 1, 0));
		this.ui.requestRender();
	}

	/** Design A retry UX: one transcript entry per failed attempt (full message, no truncate). */
	showRetryAttemptFailure(attempt: number, maxAttempts: number, errorMessage: string): void {
		const reason = errorMessage.trim() || "Provider request failed";
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new Text(
				`${theme.fg("warning", `· Retry ${attempt}/${maxAttempts} failed`)}\n${theme.fg("muted", reason)}`,
				1,
				0,
			),
		);
		this.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("warning", `⚠ ${warningMessage}`), 1, 0));
		this.ui.requestRender();
	}

	showNewVersionNotification(newVersion: string): void {
		this.chatContainer.addChild(new Text(formatUpdateAvailableNotice(newVersion), 1, 0));
		this.ui.requestRender();
	}

	showPackageUpdateNotification(packages: string[]): void {
		this.chatContainer.addChild(new Text(formatPackageUpdateNotice(packages), 1, 0));
		this.ui.requestRender();
	}

	private getAllQueuedMessages(): AgentConnectionQueueState {
		return this.getConnectionQueue();
	}

	private updatePendingMessagesDisplay(): void {
		// pendingMessagesContainer holds only in-flight bash output for the current
		// turn, so it stays above the execution indicator. clear() detaches the
		// components but they stay tracked in pendingBashComponents until flushed.
		this.pendingMessagesContainer.clear();
		for (const component of this.pendingBashComponents) {
			this.pendingMessagesContainer.addChild(component);
		}
		// Pending inputs stay with the composer, not the scrollable transcript.
		this.queuedMessagesContainer.clear();
		if (this.connectionState?.turnRecovery) {
			const pending = this.connectionState.sessionActions.pendingAgentMessages ?? 0;
			const messages = pending ? ` · ${pending} agent message${pending === 1 ? "" : "s"} pending` : "";
			this.queuedMessagesContainer.addChild(new Text(
				theme.fg("warning", `Turn paused${messages}. /recover resumes work. A new message skips this turn and runs the queue.`),
				1, 0,
			));
		}
		const { steering: steeringMessages, followUp: followUpMessages, ordered } = this.getAllQueuedMessages();
		const entries: NonNullable<AgentConnectionQueueState["ordered"]> = ordered ?? [
			...steeringMessages.map((text) => ({ id: "", text, delivery: "steer" as const, blocked: false })),
			...followUpMessages.map((text) => ({ id: "", text, delivery: "followUp" as const, blocked: false })),
		];
		if (entries.length) {
			this.queuedMessagesContainer.addChild(new QueuedMessagesPreview(entries, {
				numbered: Boolean(ordered),
				browseKey: this.getAppKeyDisplay("app.message.navigateOlder"),
				getRows: () => this.ui.terminal.rows,
				isRecognizedSlashCommand: (name) => this.isRecognizedSlashCommand(name),
			}));
		}
	}

	private flushPendingBashComponents(): void {
		for (const component of this.pendingBashComponents) {
			this.pendingMessagesContainer.removeChild(component);
			this.chatContainer.addChild(component);
		}
		this.pendingBashComponents = [];
	}

	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	private showSelector(create: (done: () => void) => { component: Component; focus: Component }): void {
		const done = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
		};
		const { component, focus } = create(done);
		this.editorContainer.clear();
		this.editorContainer.addChild(component);
		this.ui.setFocus(focus);
		this.ui.requestRender();
	}

	private showFullPaneOverlay(component: Component, options: number | FullPaneOverlayOptions = 80): OverlayHandle {
		return showFullPaneOverlay(this.ui, component, options);
	}

	private async showSettingsSelector(): Promise<void> {
		let state: AgentConnectionState;
		try {
			state = await this.agentConnection.getState();
			this.applyConnectionStateSnapshot(state);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		this.showSelector((done) => {
			const selector = new SettingsSelectorComponent(
				{
					serverManagedSettings: this.agentConnection.serverManagedSettings,
					autoCompact: state.autoCompactionEnabled,
					idleEvictionMinutes: this.settingsManager.getIdleEvictionMinutes(),
					showImages: this.settingsManager.getShowImages(),
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					blockImages: this.settingsManager.getBlockImages(),
					enableSkillCommands: this.settingsManager.getEnableSkillCommands(),
					enableBuiltinSkills: this.settingsManager.getEnableBuiltinSkills(),
					steeringMode: state.steeringMode,
					followUpMode: state.followUpMode,
					transport: this.settingsManager.getTransport(),
					thinkingLevel: state.thinkingLevel,
					availableThinkingLevels: state.availableThinkingLevels,
					currentTheme: this.settingsManager.getTheme() || "dark",
					availableThemes: getAvailableThemes(),
					mermaidRenderingMode: this.settingsManager.getMermaidRenderingMode(),
					treeFilterMode: this.settingsManager.getTreeFilterMode(),
					showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
					editorPaddingX: this.settingsManager.getEditorPaddingX(),
					autocompleteMaxVisible: this.settingsManager.getAutocompleteMaxVisible(),
					quietStartup: this.settingsManager.getQuietStartup(),
					clearOnShrink: this.settingsManager.getClearOnShrink(),
					showTerminalProgress: this.settingsManager.getShowTerminalProgress(),
					fullscreen: this.fullscreenEnabled,
					warnings: this.settingsManager.getWarnings(),
				},
				{
					onAutoCompactChange: (enabled) => {
						this.patchConnectionState({ autoCompactionEnabled: enabled });
						void this.agentConnection.setAutoCompactionEnabled(enabled).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
						this.footer.setAutoCompactEnabled(enabled);
					},
					onIdleEvictionMinutesChange: (value) => {
						this.settingsManager.setIdleEvictionMinutes(value);
					},
					onShowImagesChange: (enabled) => {
						this.settingsManager.setShowImages(enabled);
						for (const child of this.chatContainer.children) {
							if (child instanceof ToolExecutionComponent) {
								child.setShowImages(enabled);
							}
						}
					},
					onAutoResizeImagesChange: (enabled) => {
						this.settingsManager.setImageAutoResize(enabled);
					},
					onBlockImagesChange: (blocked) => {
						this.settingsManager.setBlockImages(blocked);
					},
					onEnableSkillCommandsChange: (enabled) => {
						this.settingsManager.setEnableSkillCommands(enabled);
						this.setupAutocompleteProvider();
					},
					onEnableBuiltinSkillsChange: (enabled) => {
						this.settingsManager.setEnableBuiltinSkills(enabled);
						this.setupAutocompleteProvider();
					},
					onSteeringModeChange: (mode) => {
						this.patchConnectionState({ steeringMode: mode });
						void this.agentConnection.setSteeringMode(mode).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
					},
					onFollowUpModeChange: (mode) => {
						this.patchConnectionState({ followUpMode: mode });
						void this.agentConnection.setFollowUpMode(mode).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
					},
					onTransportChange: (transport) => {
						void this.agentConnection.setTransport(transport).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
					},
					onThinkingLevelChange: (level) => {
						void this.agentConnection
							.setThinkingLevel(level)
							.then(() => {
								this.patchConnectionState({ thinkingLevel: level });
								this.footer.invalidate();
								this.updateEditorBorderColor();
							})
							.catch((error) => {
								this.showError(error instanceof Error ? error.message : String(error));
							});
					},
					onThemeChange: (themeName) => {
						const result = setTheme(themeName, true);
						this.settingsManager.setTheme(themeName);
						this.ui.invalidate();
						if (!result.success) {
							this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to dark theme.`);
						}
					},
					onThemePreview: (themeName) => {
						const result = setTheme(themeName, true);
						if (result.success) {
							this.ui.invalidate();
							this.ui.requestRender();
						}
					},
					onMermaidRenderingModeChange: (mode) => {
						this.settingsManager.setMermaidRenderingMode(mode);
						this.chatContainer.invalidate();
						this.ui.requestRender();
					},
					onQuietStartupChange: (enabled) => {
						this.settingsManager.setQuietStartup(enabled);
					},
					onTreeFilterModeChange: (mode) => {
						this.settingsManager.setTreeFilterMode(mode);
					},
					onShowHardwareCursorChange: (enabled) => {
						this.settingsManager.setShowHardwareCursor(enabled);
						this.ui.setShowHardwareCursor(enabled);
					},
					onEditorPaddingXChange: (padding) => {
						this.settingsManager.setEditorPaddingX(padding);
						this.defaultEditor.setPaddingX(padding);
						if (this.editor !== this.defaultEditor && this.editor.setPaddingX !== undefined) {
							this.editor.setPaddingX(padding);
						}
					},
					onAutocompleteMaxVisibleChange: (maxVisible) => {
						this.settingsManager.setAutocompleteMaxVisible(maxVisible);
						this.defaultEditor.setAutocompleteMaxVisible(maxVisible);
						if (this.editor !== this.defaultEditor && this.editor.setAutocompleteMaxVisible !== undefined) {
							this.editor.setAutocompleteMaxVisible(maxVisible);
						}
					},
					onClearOnShrinkChange: (enabled) => {
						this.settingsManager.setClearOnShrink(enabled);
						this.ui.setClearOnShrink(enabled);
					},
					onShowTerminalProgressChange: (enabled) => {
						this.settingsManager.setShowTerminalProgress(enabled);
					},
					onFullscreenChange: (enabled) => {
						this.setFullscreenMode(enabled);
					},
					onWarningsChange: (warnings) => {
						this.settingsManager.setWarnings(warnings);
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: selector, focus: selector.getSettingsList() };
		});
	}

	private async handleModelCommand(searchTerm?: string): Promise<void> {
		if (!searchTerm) {
			this.showModelSelector();
			return;
		}

		const model = await this.findExactModelMatch(searchTerm);
		if (model) {
			try {
				const authFlows = this.createAuthFlows();
				if (!(await this.ensureModelProviderConfigured(model, authFlows))) return;
				await this.completeModelSelection(model);
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		this.showModelSelector(searchTerm);
	}

	private async findExactModelMatch(searchTerm: string): Promise<Model<Api> | undefined> {
		const cachedMatch = findExactModelReferenceMatch(searchTerm, this.getCachedModelCandidates());
		if (cachedMatch) {
			return cachedMatch;
		}

		const refreshPromise = this.getModelSelectorRefreshPromise({ force: true });
		if (!refreshPromise) {
			return undefined;
		}

		try {
			return findExactModelReferenceMatch(searchTerm, await refreshPromise);
		} catch {
			return undefined;
		}
	}

	private async applySelectedModel(model: AgentConnectionModel): Promise<void> {
		const connection = this.agentConnection;
		const sessionId = this.connectionState?.sessionId;
		await connection.setModel(model.provider, model.id);
		const state = await connection.getState();
		if (
			this.agentConnection !== connection ||
			this.connectionState?.sessionId !== sessionId ||
			(sessionId !== undefined && state.sessionId !== sessionId)
		) {
			return;
		}
		this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
		this.patchConnectionState({
			model: state.model ?? model,
			serviceTier: state.serviceTier,
			thinkingLevel: state.thinkingLevel,
			availableThinkingLevels: state.availableThinkingLevels,
			contextUsage: state.contextUsage,
		});
		this.footer.invalidate();
		this.subagentSummaryLine.invalidate();
		this.updateEditorBorderColor();
		// Rebuild so the /effort argument hint reflects the new model's levels.
		this.setupAutocompleteProvider();
	}

	private async completeModelSelection(model: AgentConnectionModel): Promise<void> {
		this.showStatus(`Switching model: ${model.id}`);
		await this.applySelectedModel(model);
		this.showStatus(`Model: ${model.id}`);
		void this.maybeWarnAboutAnthropicSubscriptionAuth(model);
		this.checkDaxnutsEasterEgg(model);
	}

	private async ensureModelProviderConfigured(
		model: AgentConnectionModel,
		authFlows: ProviderAuthFlows,
	): Promise<boolean> {
		if (this.isModelProviderConfigured(model)) return true;

		// Catalog refresh may have added a Native provider since the menu opened.
		const provider = authFlows.getLoginProviderOptions().find(
			(option) => option.id === model.provider && (option.category ?? "provider") === "provider",
		);
		if (!provider) {
			this.showError(`Authentication for ${model.provider} must be configured externally.`);
			return false;
		}

		const result = await authFlows.loginProvider(provider);
		if (result.status !== "success") return false;

		this.invalidateConnectionModels();
		await this.getConnectionAvailableModels();
		if (this.isModelProviderConfigured(model)) return true;

		this.showError(`Authentication completed, but ${model.provider} is still unavailable.`);
		return false;
	}

	private isModelProviderConfigured(model: AgentConnectionModel): boolean {
		return this.connectionConfiguredProviders.has(model.provider);
	}

	private applyConnectionModelCatalog(catalog: AgentConnectionModelCatalog): void {
		this.connectionModelCatalog = [...catalog.models];
		this.connectionConfiguredProviders = new Set(catalog.configuredProviders);
	}

	private getAvailableConnectionModels(): AgentConnectionModel[] {
		return this.connectionModelCatalog.filter((model) => this.connectionConfiguredProviders.has(model.provider));
	}

	private async getConnectionAvailableModels(options: { refreshRemote?: boolean; forceRemote?: boolean } = {}): Promise<AgentConnectionModel[]> {
		const inFlight = this.connectionModelsRefreshInFlight;
		if (inFlight && inFlight.version === this.connectionModelsRefreshVersion) {
			if (!options.refreshRemote || inFlight.remote || !this.agentConnection.refreshModelCatalog) {
				return [...(await inFlight.promise)];
			}
			// A cold local read can finish before the public catalog loads. The
			// picker still needs its remote refresh, not the earlier snapshot.
			await inFlight.promise.catch(() => undefined);
			return this.getConnectionAvailableModels(options);
		}

		const version = this.connectionModelsRefreshVersion;
		const connection = this.agentConnection;
		const catalogPromise = options.refreshRemote && connection.refreshModelCatalog
			? connection.refreshModelCatalog({ force: options.forceRemote })
			: connection.getModelCatalog();
		const promise = catalogPromise.then((catalog) => {
			if (version !== this.connectionModelsRefreshVersion) {
				return this.getAvailableConnectionModels();
			}
			this.applyConnectionModelCatalog(catalog);
			this.connectionModelsFetchedAt = Date.now();
			if (options.refreshRemote) {
				this.modelPickerCatalogCheckedAt = this.connectionModelsFetchedAt;
				this.modelPickerRefreshFailed = catalog.refreshFailed === true;
			}
			return this.getAvailableConnectionModels();
		});
		this.connectionModelsRefreshInFlight = { version, remote: options.refreshRemote === true, promise };

		try {
			return [...(await promise)];
		} finally {
			if (this.connectionModelsRefreshInFlight?.promise === promise) {
				this.connectionModelsRefreshInFlight = undefined;
			}
		}
	}

	private getCachedModelCandidates(): AgentConnectionModel[] {
		return [...this.connectionModelCatalog];
	}

	private getModelSelectorRefreshPromise(
		options: { force?: boolean; forceRemote?: boolean } = {},
	): Promise<AgentConnectionModel[]> | undefined {
		const checkedAt = this.modelPickerCatalogCheckedAt;
		if (
			options.force ||
			this.connectionModelsRefreshInFlight ||
			checkedAt === undefined ||
			Date.now() - checkedAt >= MODEL_CATALOG_REFRESH_TTL_MS
		) {
			return this.getConnectionAvailableModels({
				refreshRemote: true,
				forceRemote: options.forceRemote,
			}).then(() => this.getCachedModelCandidates());
		}
		return undefined;
	}

	private invalidateConnectionModelRefresh(): void {
		this.connectionModelsRefreshVersion++;
		this.connectionModelsRefreshInFlight = undefined;
		this.modelPickerCatalogCheckedAt = undefined;
		this.modelPickerRefreshFailed = false;
	}

	private invalidateConnectionModels(): void {
		this.connectionConfiguredProviders = new Set();
		this.connectionModelsFetchedAt = 0;
		this.invalidateConnectionModelRefresh();
	}

	private async refreshConnectionModelsAfterAuthChange(): Promise<void> {
		const connection = this.agentConnection;
		const sessionId = this.connectionState?.sessionId;
		this.invalidateConnectionModels();
		await this.getConnectionAvailableModels();
		const state = await connection.getState();
		if (
			this.agentConnection !== connection ||
			this.connectionState?.sessionId !== sessionId ||
			(sessionId !== undefined && state.sessionId !== sessionId)
		) {
			return;
		}
		this.patchConnectionState({
			model: state.model,
			serviceTier: state.serviceTier,
			availableThinkingLevels: state.availableThinkingLevels,
		});
		this.subagentSummaryLine.invalidate();
		this.setupAutocompleteProvider();
	}

	private async getModelCandidates(): Promise<AgentConnectionModel[]> {
		if (
			this.connectionModelsFetchedAt > 0 &&
			Date.now() - this.connectionModelsFetchedAt <= MODEL_CATALOG_REFRESH_TTL_MS
		) {
			return this.getAvailableConnectionModels();
		}

		try {
			return await this.getConnectionAvailableModels();
		} catch {
			return [];
		}
	}

	private async updateAvailableProviderCount(): Promise<void> {
		const models = await this.getModelCandidates();
		const uniqueProviders = new Set(models.map((m) => m.provider));
		this.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	}

	private async maybeWarnAboutAnthropicSubscriptionAuth(
		model: Model<any> | undefined = this.getCurrentModel(),
	): Promise<void> {
		if (this.settingsManager.getWarnings().anthropicExtraUsage === false) {
			return;
		}
		if (this.anthropicSubscriptionWarningShown) {
			return;
		}
		const warning = await getAnthropicSubscriptionAuthWarning(this.modelRegistry, model);
		if (!warning) {
			return;
		}
		this.anthropicSubscriptionWarningShown = true;
		this.showWarning(warning);
	}

	private getAvailableThinkingLevels(): ThinkingLevel[] {
		const levels = this.connectionState?.availableThinkingLevels ?? [];
		const supportsThinking = levels.length > 0 && !(levels.length === 1 && levels[0] === "off");
		return supportsThinking ? levels : [];
	}

	private getThinkingLevelCompletions(prefix: string): AutocompleteItem[] | null {
		const levels = this.getAvailableThinkingLevels();
		if (levels.length === 0) return null;
		const current = this.connectionState?.thinkingLevel;
		const term = prefix.trim().toLowerCase();
		const matches = term ? levels.filter((level) => level.startsWith(term)) : levels;
		if (matches.length === 0) return null;
		return matches.map((level) => ({
			value: level,
			label: level,
			description:
				level === current ? `${THINKING_LEVEL_DESCRIPTIONS[level]} (current)` : THINKING_LEVEL_DESCRIPTIONS[level],
		}));
	}

	private getScheduledArgumentCompletions(prefix: string): AutocompleteItem[] | null {
		const term = prefix.trim().toLowerCase();
		const filtered = term
			? SCHEDULED_ARGUMENT_COMPLETIONS.filter(
					(item) => item.value.toLowerCase().startsWith(term) || item.label.toLowerCase().startsWith(term),
				)
			: SCHEDULED_ARGUMENT_COMPLETIONS;
		return filtered.length === 0 ? null : filtered;
	}

	private getTracesArgumentCompletions(prefix: string): AutocompleteItem[] | null {
		const term = prefix.trim().toLowerCase();
		const filtered = term
			? TRACES_ARGUMENT_COMPLETIONS.filter((item) => item.value.toLowerCase().startsWith(term))
			: TRACES_ARGUMENT_COMPLETIONS;
		return filtered.length === 0 ? null : filtered;
	}

	private currentModelSupportsFastMode(): boolean {
		const model = this.getCurrentModel();
		return model !== undefined && supportsFastMode(model);
	}

	private handleFastCommand(): void {
		const unavailableMessage =
			"Fast mode requires GPT-5.4, GPT-5.5, or GPT-5.6 with ChatGPT or OpenAI API key authentication";
		if (!this.currentModelSupportsFastMode()) {
			this.showStatus(unavailableMessage);
			return;
		}
		const connection = this.agentConnection;
		const sessionId = this.connectionState?.sessionId;
		this.fastModeToggleQueue = this.fastModeToggleQueue
			.then(async () => {
				if (this.agentConnection !== connection || this.connectionState?.sessionId !== sessionId) {
					return;
				}
				if (!this.currentModelSupportsFastMode()) {
					this.showStatus(unavailableMessage);
					return;
				}
				const enabled = this.connectionState?.serviceTier === "priority";
				const serviceTier: ServiceTier = enabled ? "default" : "priority";
				await connection.setServiceTier(serviceTier);
				if (this.agentConnection !== connection || this.connectionState?.sessionId !== sessionId) {
					return;
				}
				const state = await connection.getState();
				if (
					this.agentConnection !== connection ||
					this.connectionState?.sessionId !== sessionId ||
					state.sessionId !== sessionId
				) {
					return;
				}
				this.patchConnectionState({ serviceTier: state.serviceTier });
				this.footer.invalidate();
				this.subagentSummaryLine.invalidate();
				this.showStatus(`Fast mode: ${state.serviceTier === "priority" ? "on" : "off"}`);
			})
			.catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
			});
	}

	private handleEffortCommand(arg: string): void {
		const levels = this.getAvailableThinkingLevels();
		if (levels.length === 0) {
			this.showStatus("Current model does not support thinking");
			return;
		}
		const requested = arg.trim().toLowerCase();
		if (!requested) {
			this.showThinkingSelector(levels);
			return;
		}
		if (!levels.includes(requested as ThinkingLevel)) {
			this.showError(`Unknown thinking level '${requested}'. Available: ${levels.join(", ")}`);
			return;
		}
		this.applyThinkingLevel(requested as ThinkingLevel);
	}

	private getThemeCompletions(prefix: string): AutocompleteItem[] | null {
		const themes = getAvailableThemes();
		if (themes.length === 0) return null;
		const current = this.settingsManager.getTheme();
		const term = prefix.trim().toLowerCase();
		const matches = term ? themes.filter((name) => name.startsWith(term)) : themes;
		if (matches.length === 0) return null;
		return matches.map((name) => ({
			value: name,
			label: name,
			description: name === current ? "(current)" : undefined,
		}));
	}

	private handleThemeCommand(arg: string): void {
		const themes = getAvailableThemes();
		const requested = arg.trim().toLowerCase();
		if (!requested) {
			this.showThemeSelector();
			return;
		}
		if (!themes.includes(requested)) {
			this.showError(`Unknown theme '${requested}'. Available: ${themes.join(", ")}`);
			return;
		}
		this.applyTheme(requested);
	}

	private showThemeSelector(): void {
		const originalTheme = this.settingsManager.getTheme() || "dark";
		const themes = getAvailableThemes();
		const currentTheme = themes.includes(originalTheme) ? originalTheme : (themes[0] ?? "dark");
		this.showSelector((done) => {
			const selector = new ThemeSelectorComponent(
				currentTheme,
				(themeName) => {
					done();
					this.applyTheme(themeName);
				},
				() => {
					const result = setTheme(originalTheme, true);
					if (result.success) {
						this.ui.invalidate();
					}
					done();
					this.ui.requestRender();
				},
				(themeName) => {
					const result = setTheme(themeName, true);
					if (result.success) {
						this.ui.invalidate();
						this.ui.requestRender();
					}
				},
			);
			return { component: selector, focus: selector.getSelectList() };
		});
	}

	private applyTheme(themeName: string): void {
		const result = setTheme(themeName, true);
		this.settingsManager.setTheme(themeName);
		this.ui.invalidate();
		this.ui.requestRender();
		if (!result.success) {
			this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to dark theme.`);
			return;
		}
		this.showStatus(`Theme: ${themeName}`);
	}

	private showThinkingSelector(levels: ThinkingLevel[] = this.getAvailableThinkingLevels()): void {
		const currentLevel = this.connectionState?.thinkingLevel ?? levels[0];
		if (!currentLevel) {
			this.showStatus("Current model does not support thinking");
			return;
		}
		this.showSelector((done) => {
			const selector = new ThinkingSelectorComponent(
				currentLevel,
				levels,
				(level) => {
					done();
					this.applyThinkingLevel(level);
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector.getSelectList() };
		});
	}

	private applyThinkingLevel(level: ThinkingLevel): Promise<boolean> {
		return this.agentConnection
			.setThinkingLevel(level)
			.then(() => {
				this.patchConnectionState({ thinkingLevel: level });
				this.footer.invalidate();
				this.updateEditorBorderColor();
				this.showStatus(`Thinking level: ${level}`);
				return true;
			})
			.catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
				return false;
			});
	}

	private async handlePermissionCommand(arg: string): Promise<void> {
		const requested = arg.trim().toLowerCase().replace(/[-_\s]/g, "");
		if (!requested) {
			this.showPermissionSelector();
			return;
		}
		const profile =
			PERMISSION_PROFILES.find((candidate) => candidate.toLowerCase() === requested) ??
			(requested === "review" ? "autoReview" : requested === "full" ? "fullAccess" : undefined);
		if (!profile) {
			this.showError(
				`Unknown permission profile '${arg.trim()}'. Available: ${PERMISSION_PROFILES.join(", ")}`,
			);
			return;
		}
		await this.applyPermissionProfile(profile);
	}

	private showPermissionSelector(): void {
		void this.agentConnection
			.readPermissionProfile()
			.catch(() => "default" as PermissionProfile)
			.then((current) => {
				this.showSelector((done) => {
					const selector = new PermissionSelectorComponent(
						current,
						(profile) => {
							done();
							void this.applyPermissionProfile(profile);
						},
						() => {
							done();
							this.ui.requestRender();
						},
					);
					return { component: selector, focus: selector.getSelectList() };
				});
			});
	}

	private async applyPermissionProfile(profile: PermissionProfile): Promise<void> {
		try {
			await this.agentConnection.updatePermissionProfile(profile);
			this.showStatus(`Permission profile: ${profile}`);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private showModelSelector(initialSearchInput?: string): void {
		void this.showConfigurationMenu("models", initialSearchInput);
	}

	private showConfigurationMenu(
		initialTab: ConfigurationMenuTab,
		initialModelSearch?: string,
		onModelSelected?: () => void,
	): Promise<void> {
		if (this.configurationModelSelection) return this.configurationModelSelection;
		this.closeConfigurationMenu?.();
		const modelCatalog = this.getCachedModelCandidates();
		const authFlows = this.createAuthFlows();
		const providerOptions = authFlows.getLoginProviderOptions();

		return new Promise((resolve) => {
			let settled = false;
			let busy = false;
			let menu: ConfigurationMenuComponent;
			let refreshTimer: ReturnType<typeof setInterval> | undefined;
			const restoreEditor = () => {
				if (!this.editorContainer.children.includes(menu)) return;
				this.editorContainer.clear();
				this.editorContainer.addChild(this.editor);
				this.ui.setFocus(this.editor);
				this.ui.requestRender();
			};
			const focus = () => {
				if (!settled && this.editorContainer.children.includes(menu)) this.ui.setFocus(menu);
			};
			const finish = () => {
				if (settled) return;
				settled = true;
				if (refreshTimer) clearInterval(refreshTimer);
				restoreEditor();
				if (this.closeConfigurationMenu === finish) this.closeConfigurationMenu = undefined;
				resolve();
			};
			const refreshModels = (force: boolean, forceRemote = false) => {
				const refreshPromise = this.getModelSelectorRefreshPromise({ force, forceRemote });
				if (!refreshPromise) return;
				menu.setModelCatalogRefreshStatus("loading");
				void refreshPromise
					.then((models) => {
						if (settled) return;
						const loginProviders = authFlows.getLoginProviderOptions();
						menu.updateModels(this.getCurrentModel(), models, this.connectionConfiguredProviders);
						menu.refreshAuthentication(loginProviders);
						menu.setModelCatalogRefreshStatus(this.modelPickerRefreshFailed ? "failed" : "ready");
					})
					.catch(() => {
						if (!settled) menu.setModelCatalogRefreshStatus("failed");
					});
			};
			const authenticate = (provider: AuthSelectorProvider, tab: "providers" | "mcp-connections") => {
				if (settled || busy) return;
				busy = true;
				void authFlows
					.loginProvider(provider)
					.then(async (authResult) => {
						if (settled) return;
						focus();
						menu.refreshAuthentication();
						if (authResult.status !== "success") return;

						if (tab === "mcp-connections") {
							if (!authResult.providerId.startsWith("mcp:")) return;
							if (this.isAgentStreaming() || this.isAgentCompacting()) {
								this.showStatus("Connected. Run /reload (after the current turn) to activate the integration.");
								return;
							}
							finish();
							await this.handleReloadCommand();
							return;
						}

						await this.prepareForModelSelectionAfterLogin(authResult);
						if (settled) return;
						menu.updateModels(
							this.getCurrentModel(),
							this.getCachedModelCandidates(),
							this.connectionConfiguredProviders,
						);
						menu.setActiveTab("models");
						refreshModels(true);
					})
					.catch((error) => {
						focus();
						if (!settled) this.showError(error instanceof Error ? error.message : String(error));
					})
					.finally(() => {
						busy = false;
					});
			};

			menu = new ConfigurationMenuComponent({
				initialTab,
				tui: this.ui,
				authStorage: this.modelRegistry.authStorage,
				providerOptions,
				runtimeMcpServers: (this.connectionResourceSnapshot?.extensions ?? [])
					.filter(
						(extension): extension is typeof extension & { mcp: NonNullable<typeof extension.mcp> } =>
							extension.mcp !== undefined,
					)
					.map((extension) => ({
						name: extension.mcp.name || extension.path,
						status: extension.mcp.status,
						toolCount: extension.mcp.toolCount,
					})),
				modelRegistry: this.modelRegistry,
				currentModel: this.getCurrentModel(),
				availableModels: modelCatalog,
				configuredProviders: this.connectionConfiguredProviders,
				recentModels: this.settingsManager.getRecentModels(),
				initialModelSearch,
				onRetryModelCatalog: () => refreshModels(true, true),
				onProviderTabOpened: () => {
					refreshModels(true);
				},
				getModelRefreshFailed: () => this.modelPickerRefreshFailed,
				thinkingLevel: this.getCurrentModel()?.reasoning
					? this.connectionState?.thinkingLevel
					: (this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL),
				getRows: () => Math.max(1, Math.min(20, this.ui.terminal.rows - 3)),
				requestRender: () => this.ui.requestRender(),
				onSelectProvider: (provider) => authenticate(provider, "providers"),
				onSelectMcpConnection: (provider) => authenticate(provider, "mcp-connections"),
				onSelectModel: (model, thinkingLevel) => {
					if (settled || busy) return;
					busy = true;
					void (async () => {
						let completed = false;
						let selectionInFlight: Promise<void> | undefined;
						try {
							const ready = await this.ensureModelProviderConfigured(model, authFlows);
							if (settled) return;
							focus();
							menu.refreshAuthentication();
							menu.updateModels(
								this.getCurrentModel(),
								this.getCachedModelCandidates(),
								this.connectionConfiguredProviders,
							);
							if (!ready) return;
							menu.setBusy(true);
							const selection = (async () => {
								await this.completeModelSelection(model);
								if (settled) return false;
								return thinkingLevel === undefined || (await this.applyThinkingLevel(thinkingLevel));
							})();
							selectionInFlight = selection.then(
								() => {},
								() => {},
							);
							this.configurationModelSelection = selectionInFlight;
							completed = await selection;
						} catch (error) {
							focus();
							if (!settled) this.showError(error instanceof Error ? error.message : String(error));
						} finally {
							busy = false;
							if (this.configurationModelSelection === selectionInFlight)
								this.configurationModelSelection = undefined;
							menu.setBusy(false);
							if (completed) {
								onModelSelected?.();
								finish();
							}
						}
					})();
				},
				onCancel: finish,
			});
			this.closeConfigurationMenu = finish;
			this.editorContainer.clear();
			this.editorContainer.addChild(menu);
			focus();
			this.ui.requestRender();
			refreshModels(initialModelSearch !== undefined || modelCatalog.length === 0 || initialTab === "providers");
			refreshTimer = setInterval(() => { if (!busy) refreshModels(false); }, MODEL_CATALOG_REFRESH_TTL_MS);
			refreshTimer.unref();
		});
	}

	private async showUserMessageSelector(): Promise<void> {
		let userMessages: Array<{ entryId: string; text: string }>;
		try {
			userMessages = await this.agentConnection.getUserMessagesForForking();
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}

		if (userMessages.length === 0) {
			this.showStatus("No messages to fork from");
			return;
		}

		const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

		this.showSelector((done) => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map((m) => ({ id: m.entryId, text: m.text })),
				async (entryId) => {
					try {
						const result = await this.withActivityTransition(() => this.agentConnection.fork(entryId));
						if (result.cancelled) {
							done();
							this.ui.requestRender();
							return;
						}

						await this.renderCurrentSessionState();
						this.editor.setText(result.selectedText ?? "");
						done();
						this.showStatus("Forked to new session");
					} catch (error: unknown) {
						done();
						this.showError(error instanceof Error ? error.message : String(error));
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSelectedId,
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	private async handleCloneCommand(): Promise<void> {
		try {
			const { leafId } = await this.agentConnection.getSessionTree();
			if (!leafId) {
				this.showStatus("Nothing to clone yet");
				return;
			}

			const result = await this.withActivityTransition(() => this.agentConnection.fork(leafId, { position: "at" }));
			if (result.cancelled) {
				this.ui.requestRender();
				return;
			}

			await this.renderCurrentSessionState();
			this.editor.setText("");
			this.showStatus("Cloned to new session");
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async showTreeSelector(initialSelectedId?: string): Promise<void> {
		let tree: AgentConnectionSessionTreeNode[];
		let realLeafId: string | null;
		try {
			const sessionTree = await this.agentConnection.getSessionTree();
			tree = sessionTree.tree;
			realLeafId = sessionTree.leafId;
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const initialFilterMode = this.settingsManager.getTreeFilterMode();

		if (tree.length === 0) {
			this.showStatus("No entries in session");
			return;
		}

		this.showSelector((done) => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ui.terminal.rows,
				async (entryId) => {
					// Selecting the current leaf is a no-op (already there)
					if (entryId === realLeafId) {
						done();
						this.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					// Check if we should skip the prompt (user preference to always default to no summary)
					if (!this.settingsManager.getBranchSummarySkipPrompt()) {
						while (true) {
							const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
								"No summary",
								"Summarize",
								"Summarize with custom prompt",
							]);

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector with same selection
								void this.showTreeSelector(entryId);
								return;
							}

							wantsSummary = summaryChoice !== "No summary";

							if (summaryChoice === "Summarize with custom prompt") {
								customInstructions = await this.showExtensionEditor("Custom summarization instructions");
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}

							// User made a complete choice
							break;
						}
					}

					// Set up escape handler and loader if summarizing
					let summaryLoader: Loader | undefined;
					if (wantsSummary) {
						this.chatContainer.addChild(new Spacer(1));
						summaryLoader = new Loader(
							this.ui,
							(spinner) => theme.fg("muted", spinner),
							(text) => theme.fg("muted", text),
							`Summarizing branch... (${keyText("app.clear")} to cancel)`,
						);
						this.statusContainer.addChild(summaryLoader);
						this.ui.requestRender();
					}

					try {
						const result = await this.agentConnection.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});

						if (result.aborted) {
							// Summarization aborted - re-show tree selector with same selection
							this.showStatus("Branch summarization cancelled");
							void this.showTreeSelector(entryId);
							return;
						}
						if (result.cancelled) {
							this.showStatus("Navigation cancelled");
							return;
						}

						await this.renderTreeNavigation(result);
					} catch (error) {
						this.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (summaryLoader) {
							summaryLoader.stop();
							this.statusContainer.clear();
						}
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				(entryId, label) => {
					void this.agentConnection
						.setSessionEntryLabel(entryId, label)
						.then(() => {
							this.ui.requestRender();
						})
						.catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
				},
				initialSelectedId,
				initialFilterMode,
			);
			return { component: selector, focus: selector };
		});
	}

	private async handleResumeCommand(args: string): Promise<void> {
		const selector = args.trim();
		if (!selector) {
			await this.requestAgentsView();
			return;
		}
		let sessionPath: string;
		try {
			sessionPath = (await resolveSessionPath(
				selector, this.getCurrentCwd(), this.connectionState?.sessionDir,
				(scope) => this.agentConnection.listSavedSessions(scope),
			))
				.path;
		} catch (error) {
			if (error instanceof SessionSelectorError) {
				const suggestion =
					error instanceof SessionSelectorNotFoundError && error.suggestion
						? ` Did you mean '${error.suggestion}'?`
						: "";
				this.showError(`${error.message}.${suggestion}`);
				return;
			}
			throw error;
		}
		await this.handleResumeSession(sessionPath);
	}

	private async handleResumeSession(
		sessionPath: string,
		options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	): Promise<{ cancelled: boolean }> {
		this.stopWorkingLoader();
		const resume = async (cwdOverride?: string) => {
			const generation = this.sessionEventGeneration;
			const cwd = cwdOverride ? { cwdOverride } : {};
			const result = await this.withActivityTransition(() => options?.withSession
				? this.getLocalSessionHost().switchSession(sessionPath, { ...cwd, withSession: options.withSession })
				: this.agentConnection.switchSession(sessionPath, { ...cwd, historyLoadMode: "paged" }));
			if (result.cancelled) return result;

			// Native emits session_replaced before switchSession resolves. Its queued
			// render already owns history and any live events that arrived during it.
			if (generation !== this.sessionEventGeneration) await this.sessionEventQueue;
			else await this.renderCurrentSessionState();
			this.showStatus(cwdOverride ? "Resumed session in current cwd" : "Resumed session");
			return result;
		};
		try {
			return await resume();
		} catch (error: unknown) {
			if (error instanceof MissingSessionCwdError) {
				const selectedCwd = await this.promptForMissingSessionCwd(error);
				if (!selectedCwd) {
					this.showStatus("Resume cancelled");
					return { cancelled: true };
				}
				return resume(selectedCwd);
			}
			return this.handleFatalRuntimeError("Failed to resume session", error);
		}
	}

	private createAuthFlows(): ProviderAuthFlows {
		return new ProviderAuthFlows({
			ui: this.ui,
			modelRegistry: this.modelRegistry,
			showStatus: (message) => this.showStatus(message),
			showError: (message) => this.showError(message),
			getAvailableModels: () => this.getConnectionAvailableModels(),
			getModelProviderIds: () => this.connectionModelCatalog.map((model) => model.provider),
			excludedLoginProviderIds: this.options.excludedLoginProviderIds,
			onProviderAuthenticated: this.options.onProviderAuthenticated,
			onProviderLogoutStarted: this.options.onProviderLogoutStarted,
			onProviderLoggedOut: this.options.onProviderLoggedOut,
			getStoredProviderCredentials: this.options.getStoredProviderCredentials,
			onAuthChanged: async () => {
				await this.refreshConnectionModelsAfterAuthChange();
				await this.updateAvailableProviderCount();
				this.footer.invalidate();
				this.updateEditorBorderColor();
			},
			onLoginCompleted: () => {
				void this.maybeWarnAboutAnthropicSubscriptionAuth();
			},
		});
	}

	private async prepareForModelSelectionAfterLogin(authResult: AuthenticationResult): Promise<boolean> {
		const currentModel = this.getCurrentModel();
		// The agent core uses unknown/unknown as its no-model sentinel.
		const selectedModel =
			currentModel?.provider === "unknown" && currentModel.id === "unknown" ? undefined : currentModel;
		let action = resolvePrimeInferencePostLoginModelAction(authResult, selectedModel, this.modelRegistry);
		// Devo's debrand stub returns undefined (no hosted-inference auto-select).
		if (!action?.openModelPicker) {
			return false;
		}

		if (!selectedModel) {
			try {
				const availableModels = await this.getConnectionAvailableModels();
				action =
					resolvePrimeInferencePostLoginModelAction(authResult, selectedModel, {
						find: (provider, modelId) =>
							availableModels.find((model) => model.provider === provider && model.id === modelId) ??
							this.modelRegistry.find(provider, modelId),
					}) ?? action;
			} catch {
				// Preserve the registry fallback so selection can still report a specific failure below.
			}
		}

		if (action.fallbackModel) {
			try {
				await this.applySelectedModel(action.fallbackModel);
				await this.settingsManager.flush();
			} catch (error) {
				this.showError(
					`Hosted model login succeeded, but the default model could not be selected: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		} else if (!selectedModel) {
			this.showError("Hosted model login succeeded, but the default GLM 5.3 model is unavailable.");
		}

		return true;
	}

	private async handleMcpCommand(args: string | undefined): Promise<void> {
		const argv = parseCommandArgs((args ?? "").trim());
		const [sub, server] = argv;
		if (!sub) {
			await this.showConfigurationMenu("mcp-connections");
			return;
		}

		const authStorage = this.modelRegistry.authStorage;
		const isAuthed = (name: string) => authStorage.get(`mcp:${name}`) !== undefined;
		if (sub === "login") {
			if (!server || argv.length !== 2) {
				this.showError("Usage: /mcp login <name> (e.g. /mcp login linear)");
				return;
			}
			const result = await this.createAuthFlows().runMcpLogin(server);
			if (result.status === "success") await this.reloadAfterMcpChange(`Connected ${server}.`);
			return;
		}

		if (sub === "logout") {
			if (!server || argv.length !== 2) {
				this.showError("Usage: /mcp logout <name>");
				return;
			}
			if (!isAuthed(server)) {
				this.showStatus(`${server} is not connected.`);
				return;
			}
			authStorage.logout(`mcp:${server}`);
			await this.reloadAfterMcpChange(`Disconnected ${server}.`);
			return;
		}

		try {
			const result = await runMcpManagementCommand(argv, this.settingsManager, this.modelRegistry.authStorage);
			if (result.changed && result.serverChange) {
				const { name, transport, verb, usesOAuth } = result.serverChange;
				const hasMcpProviderRefresh = this.uiServices.refreshMcpProviders !== undefined;
				this.uiServices.refreshMcpProviders?.();
				const successMessage =
					verb === "removed"
						? `Removed MCP server "${name}" (${transport}). It is no longer available through mcp.`
						: usesOAuth
							? `${verb === "replaced" ? "Replaced" : "Added"} MCP server "${name}" (${transport}). ${hasMcpProviderRefresh ? "Run" : "Restart Devo, then run"} /mcp login ${name} to connect.`
							: `${verb === "replaced" ? "Replaced" : "Added"} MCP server "${name}" (${transport}). Available next turn through mcp.`;
				await this.reloadAfterMcpChange(usesOAuth ? successMessage : result.message, successMessage);
			} else if (result.action === "list") {
				const builtins = BUILTIN_MCP_CATALOG.map(
					(entry) => `${entry.label} (${entry.server}): ${isAuthed(entry.server) ? "connected" : "not connected"}`,
				).join("\n");
				this.showStatus(
					`Built-in MCP integrations:\n${builtins}\n\nUser-configured MCP servers:\n${result.message}`,
				);
			} else {
				this.showStatus(result.message);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async reloadAfterMcpChange(message: string, successMessage = message): Promise<void> {
		if (this.isAgentStreaming() || this.isAgentCompacting()) {
			this.showStatus(`${message} The change was saved. Run /reload after the current turn to activate it.`);
			return;
		}
		const reloaded = await this.handleReloadCommand();
		if (reloaded) {
			this.showStatus(successMessage);
		} else {
			this.showWarning(`${message} The change remains saved, but it is not active in this session.`);
		}
	}

	private async showLogoutSelector(): Promise<void> {
		// Only reload when an MCP integration was actually removed (its skill must
		// be disabled); a cancelled or non-MCP logout needs no reload.
		const loggedOut = await this.createAuthFlows().runLogout();
		if (loggedOut?.startsWith("mcp:")) {
			await this.handleReloadCommand();
		}
	}

	private async handleUpdateCommand(args: string): Promise<void> {
		const entrypoint = process.argv[1];
		if (!entrypoint) {
			this.showError("Cannot determine current CLI entrypoint for update");
			return;
		}

		const updateArgs = parseCommandArgs(args);
		const includesSelf = updateArgsIncludeSelf(updateArgs);
		const updateCwd = this.getCurrentCwd();
		const daemonSocketPath = resolveInteractiveUpdateDaemonSocketPath(
			updateArgs,
			resolveDaemonUpdateRestartSocketPath(this.options.daemonSocketPath),
		);
		const updateChildArgs = includesSelf ? buildUpdateChildArgs(updateArgs, daemonSocketPath) : updateArgs;
		this.stopWorkingLoader();
		await this.ui.terminal.drainInput(1000).catch(() => undefined);
		this.ui.stop();

		const updateEnv = includesSelf ? { ...process.env, [SELF_UPDATE_INTERACTIVE_CHILD_ENV]: "1" } : process.env;
		const updateLaunch = createCliSubprocessLaunchSpec(["update", ...updateChildArgs]);
		const updateResult = spawnSync(updateLaunch.command, updateLaunch.args, {
			stdio: "inherit",
			cwd: updateCwd,
			env: updateEnv,
		});
		const updateExitCode = updateResult.status ?? (updateResult.signal ? 1 : 0);
		const selfUpdateNotAttempted =
			includesSelf && !updateResult.error && updateExitCode === SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE;

		if (includesSelf && !selfUpdateNotAttempted) {
			const relaunchArgs = buildUpdateRelaunchArgs(process.argv.slice(2), this.connectionState?.sessionFile);
			if (updateResult.error) {
				console.error(`Update failed: ${updateResult.error.message}`);
				console.error(`Relaunching ${APP_NAME}...`);
			} else if (updateExitCode !== 0) {
				console.error(
					updateResult.signal
						? `Update terminated by signal ${updateResult.signal}`
						: `Update exited with code ${updateExitCode}`,
				);
				console.error(`Relaunching ${APP_NAME}...`);
			}
			this.stop();
			await this.agentConnection.dispose().catch(() => undefined);
			try {
				await this.options.onShutdown?.();
			} catch {
				// The update already completed; do not block relaunch on local teardown.
			}
			if (!updateResult.error && updateExitCode === 0) {
				try {
					const status = await launchDaemonUpdateRestartCoordinator({
						socketPath: daemonSocketPath,
						agentDir: getAgentDir(),
						cwd: updateCwd,
						originActiveSessionId: this.connectionState?.activeSessionId,
					});
					const report = buildDaemonUpdateRestartReport(status);
					for (const message of report.info) {
						console.log(message);
					}
					for (const warning of report.warnings) {
						console.error(`Warning: ${warning}`);
					}
				} catch (error: unknown) {
					console.error(
						`Warning: updated, but could not coordinate the daemon restart (${error instanceof Error ? error.message : String(error)}).`,
					);
				}
			}
			const relaunch = createUpdatedCliSubprocessLaunchSpec(relaunchArgs);
			const updateProcess = process as NodeJS.Process & { execve?: UpdateRelaunchExecve };
			try {
				if (
					tryExecUpdateRelaunch(relaunch, {
						platform: process.platform,
						nodeVersion: process.versions.node,
						cwd: updateCwd,
						previousCwd: process.cwd(),
						environment: process.env,
						chdir: (directory) => process.chdir(directory),
						execve: updateProcess.execve,
					})
				) {
					return;
				}
			} catch (error: unknown) {
				console.error(
					`Could not replace the current ${APP_NAME} process (${error instanceof Error ? error.message : String(error)}). Falling back to a child relaunch.`,
				);
			}
			const relaunchResult = spawnSync(relaunch.command, relaunch.args, {
				stdio: "inherit",
				cwd: updateCwd,
				env: process.env,
			});
			if (relaunchResult.error) {
				console.error(`Failed to relaunch ${APP_NAME}: ${relaunchResult.error.message}`);
				process.exit(1);
			}
			process.exit(relaunchResult.status ?? (relaunchResult.signal ? 1 : 0));
		}

		this.ui.start();
		if (this.fullscreenEnabled) {
			this.applyFullscreen(true);
		}
		this.ui.requestRender(true);

		if (selfUpdateNotAttempted) {
			this.showStatus(`Update did not change ${APP_NAME}. Reloading resources...`);
			await this.handleReloadCommand();
			return;
		}
		if (updateResult.error) {
			this.showError(`Update failed: ${updateResult.error.message}`);
			return;
		}
		if (updateExitCode !== 0) {
			this.showError(
				updateResult.signal
					? `Update terminated by signal ${updateResult.signal}`
					: `Update exited with code ${updateExitCode}`,
			);
			return;
		}
		this.showStatus("Packages updated. Reloading resources...");
		await this.handleReloadCommand();
	}

	private async handleReloadCommand(): Promise<boolean> {
		if (this.isAgentStreaming()) {
			this.showWarning("Wait for the current response to finish before reloading.");
			return false;
		}
		if (this.isAgentCompacting()) {
			this.showWarning("Wait for compaction to finish before reloading.");
			return false;
		}

		this.resetExtensionUI();

		const reloadBox = new Container();
		const borderColor = (s: string) => theme.fg("border", s);
		reloadBox.addChild(new DynamicBorder(borderColor));
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(
			new Text(theme.fg("muted", "Reloading keybindings, extensions, skills, prompts, themes..."), 1, 0),
		);
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(new DynamicBorder(borderColor));

		const previousEditor = this.editor;
		this.editorContainer.clear();
		this.editorContainer.addChild(reloadBox);
		this.ui.setFocus(reloadBox);
		this.ui.requestRender(true);
		await new Promise((resolve) => process.nextTick(resolve));

		const dismissReloadBox = (editor: Component) => {
			this.editorContainer.clear();
			this.editorContainer.addChild(editor);
			this.ui.setFocus(editor);
			this.ui.requestRender();
		};

		try {
			await this.agentConnection.reload();
			this.toolDefinitionCache.clear();
			this.keybindings.reload();
			const activeHeader = this.customHeader ?? this.builtInHeader;
			if (isExpandable(activeHeader)) {
				activeHeader.setExpanded(this.toolOutputExpanded);
			}
			setRegisteredThemes(this.uiServices.getThemes());
			const themeName = this.settingsManager.getTheme();
			const themeResult = themeName ? setTheme(themeName, true) : { success: true };
			if (!themeResult.success) {
				this.showError(`Failed to load theme "${themeName}": ${themeResult.error}\nFell back to dark theme.`);
			}
			const editorPaddingX = this.settingsManager.getEditorPaddingX();
			const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
			this.defaultEditor.setPaddingX(editorPaddingX);
			this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
			if (this.editor !== this.defaultEditor) {
				this.editor.setPaddingX?.(editorPaddingX);
				this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
			}
			this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
			this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
			await this.refreshConnectionCatalog();
			this.setupAutocompleteProvider();
			if (this.bindLocalSessionExtensions) {
				const runner = this.getLocalSessionHost().getExtensionRunner();
				this.setupExtensionShortcuts(runner);
			}
			await this.rebuildChatFromMessages();
			dismissReloadBox(this.editor as Component);
			this.showLoadedResources({
				force: false,
				showDiagnosticsWhenQuiet: true,
			});
			const modelsJsonError = this.modelRegistry.getError();
			if (modelsJsonError) {
				this.showError(`models.json error: ${modelsJsonError}`);
			}
			this.showStatus("Reloaded keybindings, extensions, skills, prompts, themes");
			return true;
		} catch (error) {
			dismissReloadBox(previousEditor as Component);
			this.showError(`Reload failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	private async handleExportCommand(text: string): Promise<void> {
		const outputPath = this.getPathCommandArgument(text, "/export");

		try {
			if (outputPath?.endsWith(".jsonl")) {
				const filePath = await this.agentConnection.exportToJsonl(outputPath);
				this.showStatus(`Session exported to: ${filePath}`);
			} else {
				const filePath = await this.agentConnection.exportToHtml(outputPath);
				this.showStatus(`Session exported to: ${filePath}`);
			}
		} catch (error: unknown) {
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private getPathCommandArgument(text: string, command: "/export" | "/import"): string | undefined {
		if (text === command) {
			return undefined;
		}
		if (!text.startsWith(`${command} `)) {
			return undefined;
		}

		const argsString = text.slice(command.length + 1).trimStart();
		if (!argsString) {
			return undefined;
		}

		const firstChar = argsString[0];
		if (firstChar === '"' || firstChar === "'") {
			const closingQuoteIndex = argsString.indexOf(firstChar, 1);
			if (closingQuoteIndex < 0) {
				return undefined;
			}
			return argsString.slice(1, closingQuoteIndex);
		}

		const firstWhitespaceIndex = argsString.search(/\s/);
		if (firstWhitespaceIndex < 0) {
			return argsString;
		}
		return argsString.slice(0, firstWhitespaceIndex);
	}

	private async handleImportCommand(text: string): Promise<void> {
		const inputPath = this.getPathCommandArgument(text, "/import");
		if (!inputPath) {
			this.showError("Usage: /import <path.jsonl>");
			return;
		}

		const confirmed = await this.showExtensionConfirm("Import session", `Replace current session with ${inputPath}?`);
		if (!confirmed) {
			this.showStatus("Import cancelled");
			return;
		}

		try {
			this.stopWorkingLoader();
			const result = await this.agentConnection.importFromJsonl(inputPath);
			if (result.cancelled) {
				this.showStatus("Import cancelled");
				return;
			}
			await this.renderCurrentSessionState();
			this.showStatus(`Session imported from: ${inputPath}`);
		} catch (error: unknown) {
			if (error instanceof MissingSessionCwdError) {
				const selectedCwd = await this.promptForMissingSessionCwd(error);
				if (!selectedCwd) {
					this.showStatus("Import cancelled");
					return;
				}
				const result = await this.agentConnection.importFromJsonl(inputPath, selectedCwd);
				if (result.cancelled) {
					this.showStatus("Import cancelled");
					return;
				}
				await this.renderCurrentSessionState();
				this.showStatus(`Session imported from: ${inputPath}`);
				return;
			}
			if (error instanceof SessionImportFileNotFoundError) {
				this.showError(`Failed to import session: ${error.message}`);
				return;
			}
			await this.handleFatalRuntimeError("Failed to import session", error);
		}
	}

	private async handleShareCommand(): Promise<void> {
		// Check if gh is available and logged in
		try {
			const authResult = spawnSyncHidden("gh", ["auth", "status"], { encoding: "utf-8" });
			if (authResult.status !== 0) {
				this.showError("GitHub CLI is not logged in. Run 'gh auth login' first.");
				return;
			}
		} catch {
			this.showError("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
			return;
		}

		// Keep the viewer's session.html filename in an isolated share directory.
		// Native backends may redirect exports, so stage the returned file here.
		let shareDir: string | undefined;
		let exportedFile: string | undefined;
		let tmpFile: string;
		const cleanupExport = () => {
			if (exportedFile) {
				try { fs.unlinkSync(exportedFile); } catch { /* Ignore cleanup errors. */ }
			}
			if (shareDir) {
				try { fs.rmSync(shareDir, { recursive: true, force: true }); } catch { /* Ignore cleanup errors. */ }
			}
		};
		try {
			shareDir = fs.mkdtempSync(path.join(os.tmpdir(), "devo-share-"));
			tmpFile = path.join(shareDir, "session.html");
			exportedFile = await this.agentConnection.exportToHtml(tmpFile);
			if (path.resolve(exportedFile) !== path.resolve(tmpFile)) fs.copyFileSync(exportedFile, tmpFile);
		} catch (error: unknown) {
			cleanupExport();
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
			return;
		}

		// Show cancellable loader, replacing the editor
		const loader = new BorderedLoader(this.ui, theme, "Creating gist...");
		this.editorContainer.clear();
		this.editorContainer.addChild(loader);
		this.ui.setFocus(loader);
		this.ui.requestRender();

		const restoreEditor = () => {
			loader.dispose();
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			cleanupExport();
		};

		// Create a secret gist asynchronously
		let proc: ReturnType<typeof spawnHidden> | null = null;

		loader.onAbort = () => {
			proc?.kill();
			restoreEditor();
			this.showStatus("Share cancelled");
		};

		try {
			const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
				proc = spawnHidden("gh", ["gist", "create", "--public=false", tmpFile]);
				proc.on("error", reject);
				let stdout = "";
				let stderr = "";
				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.stderr?.on("data", (data) => {
					stderr += data.toString();
				});
				proc.on("close", (code) => resolve({ stdout, stderr, code }));
			});

			if (loader.signal.aborted) return;

			restoreEditor();

			if (result.code !== 0) {
				const errorMsg = result.stderr?.trim() || "Unknown error";
				this.showError(`Failed to create gist: ${errorMsg}`);
				return;
			}

			// Extract gist ID from the URL returned by gh
			// gh returns something like: https://gist.github.com/username/GIST_ID
			const gistUrl = result.stdout?.trim();
			const gistId = gistUrl?.split("/").pop();
			if (!gistId) {
				this.showError("Failed to parse gist ID from gh output");
				return;
			}

			// Create the preview URL
			const previewUrl = getShareViewerUrl(gistId);
			this.showStatus(`Share URL: ${previewUrl}\nGist: ${gistUrl}`);
		} catch (error: unknown) {
			if (!loader.signal.aborted) {
				restoreEditor();
				this.showError(`Failed to create gist: ${error instanceof Error ? error.message : "Unknown error"}`);
			}
		}
	}

	private async handleCopyCommand(): Promise<void> {
		const text = await this.agentConnection.getLastAssistantText();
		if (!text) {
			this.showError("No agent messages to copy yet.");
			return;
		}

		try {
			await copyToClipboard(text);
			this.showStatus("Copied last agent message to clipboard");
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleNameCommand(text: string): Promise<void> {
		const name = text.replace(/^\/name\s*/, "").trim();
		if (!name) {
			const currentName = this.getCurrentSessionName();
			if (currentName) {
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(new Text(theme.fg("dim", `Session name: ${currentName}`), 1, 0));
			} else {
				this.showWarning("Usage: /name <name>");
			}
			this.ui.requestRender();
			return;
		}

		await this.agentConnection.setSessionName(name);
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", `Session name set: ${name}`), 1, 0));
		this.ui.requestRender();
	}

	private async handleRlmMaxDepthCommand(args: string): Promise<void> {
		const tokens = args ? args.split(/\s+/) : [];
		if (tokens.length === 0) {
			try {
				const status = await this.agentConnection.getRlmMaxDepthStatus();
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(
					new Text(theme.fg("dim", `RLM max depth: ${status.maxDepth} (${status.source})`), 1, 0),
				);
				this.ui.requestRender();
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		const global = tokens[1] === "--global";
		if (tokens.length > (global ? 2 : 1) || !/^\d+$/.test(tokens[0] ?? "")) {
			this.showWarning("Usage: /rlm-max-depth [<non-negative integer> [--global]]");
			return;
		}
		const maxDepth = Number(tokens[0]);
		if (!Number.isSafeInteger(maxDepth)) {
			this.showWarning("RLM max depth must be a non-negative integer.");
			return;
		}

		try {
			const result = await this.agentConnection.setRlmMaxDepth(maxDepth, { global });
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Text(
					theme.fg(
						"dim",
						`RLM max depth set: ${result.maxDepth}${result.globalSaved ? " and saved as global default" : ""}`,
					),
					1,
					0,
				),
			);
			this.ui.requestRender();
			if (result.globalError) {
				this.showError(
					`RLM max depth set for this chat, but the global default was not saved: ${result.globalError}`,
				);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleSessionCommand(): Promise<void> {
		const stats = await this.agentConnection.getSessionStats();
		const sessionName = this.getCurrentSessionName();

		let info = `Session Info\n\n`;
		if (sessionName) {
			info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
		}
		info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
		info += `Messages\n`;
		info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${theme.fg("dim", "Tool Calls:")} ${stats.toolCalls}\n`;
		info += `${theme.fg("dim", "Tool Results:")} ${stats.toolResults}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n\n`;
		info += theme.fg("dim", "Use /context for token, cost, and context usage.");

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private async handleSystemPromptCommand(): Promise<void> {
		const prompt = await this.agentConnection.getSystemPrompt();
		const component = new SystemPromptComponent(prompt, this.toolOutputExpanded);
		this.chatContainer.addChild(component);
		this.ui.requestRender();
	}

	private showWebFeedback(message: string, tone: "dim" | "warning" = "dim"): void {
		if (this.webFeedback) {
			clearTimeout(this.webFeedback.timeout);
			this.statusContainer.removeChild(this.webFeedback.text);
		}
		const cleanMessage = message.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
		const text = new Text(theme.fg(tone, cleanMessage), 1, 0);
		this.statusContainer.addChild(text);
		const timeout = setTimeout(() => {
			this.statusContainer.removeChild(text);
			if (this.webFeedback?.text === text) this.webFeedback = undefined;
			this.ui.requestRender();
		}, 2800);
		timeout.unref();
		this.webFeedback = { text, timeout };
		this.ui.requestRender();
	}

	private async handleWebCommand(): Promise<void> {
		const connection = this.agentConnection;
		const generation = this.sessionEventGeneration;
		const sessionId = this.connectionState?.sessionId;
		if (!sessionId) return;

		const isCurrent = () =>
			this.isCurrentConnectionGeneration(connection, generation) && this.connectionState?.sessionId === sessionId;
		try {
			const status = await connection.getWebStatus();
			if (!status || !isCurrent()) return;
			const searchChoices = status.searchChoices;
			if (!searchChoices?.length) {
				const formatRow = (label: string, value: { backend: string; note?: string }) =>
					`${label}: ${value.backend}${value.note ? ` — ${value.note}` : ""}`;
				this.showWebFeedback(`${formatRow("Search", status.search)} · ${formatRow("Fetch", status.fetch)}`);
				return;
			}

			this.showSelector((done) => {
				let open = true;
				let busy = false;
				let probeAttempts = 0;
				let probeTimer: ReturnType<typeof setTimeout> | undefined;
				const close = () => {
					open = false;
					if (probeTimer) clearTimeout(probeTimer);
					done();
				};
				const selector = new WebSearchSelectorComponent(
					status.searchChoice,
					searchChoices,
					status,
					(choice, label) => {
						if (busy || !open || !isCurrent()) return;
						busy = true;
						void connection.setWebSearchChoice(choice).then(() => {
							if (!isCurrent() || !open) return;
							close();
							this.showWebFeedback(`Web: ${label}`);
						}).catch((error: unknown) => {
							if (isCurrent() && open) this.showWebFeedback(error instanceof Error ? error.message : String(error), "warning");
						}).finally(() => {
							busy = false;
						});
					},
					close,
					(message) => this.showWebFeedback(message, "warning"),
					{
						save: async (credentialId, key) => {
							if (!open || !isCurrent()) return undefined;
							// Use the same user store and Native sync as service login, without
							// starting a model login flow or printing credential feedback to chat.
							this.modelRegistry.authStorage.set(credentialId, { type: "api_key", key });
							await this.options.onProviderAuthenticated?.(credentialId, "api_key", "service");
							return open && isCurrent() ? connection.getWebStatus() : undefined;
						},
						requestRender: () => this.ui.requestRender(),
					},
				);
				const refreshProbe = async () => {
					// Search, page opening and standalone fetch may run in sequence.
					if (!open || !isCurrent() || probeAttempts >= 40 || !selector.hasPendingProbe()) return;
					probeAttempts++;
					try {
						const updated = await connection.getWebStatus();
						if (updated && open && isCurrent()) {
							selector.updateStatus(updated);
							this.ui.requestRender();
						}
					} catch {
						// Probe refresh is informational; selection remains available on failure.
					}
					if (open && isCurrent() && selector.hasPendingProbe()) probeTimer = setTimeout(refreshProbe, 1000);
				};
				if (selector.hasPendingProbe()) probeTimer = setTimeout(refreshProbe, 1000);
				return { component: selector, focus: selector };
			});
		} catch {
			if (isCurrent()) this.showWebFeedback("Couldn't read web settings.", "warning");
		}
	}

	private formatTraceUploadResult(result: AgentTraceUploadResult): string {
		switch (result.status) {
			case "uploaded":
				return `Trace uploaded (${result.bytesStored.toLocaleString()} bytes).`;
			case "disabled":
				return "Trace sharing is disabled.";
			case "unchanged":
				return "Trace is already uploaded; no new content since the last upload.";
			case "missing_credentials":
				return "Trace sharing needs an API key. Run /traces login.";
			case "no_session_file":
				return "Current session has no persisted trace yet.";
			case "empty_session":
				return "Current session trace is empty.";
			case "invalid_session":
				return `Trace upload skipped: ${result.message}.`;
			case "too_large":
				return `Trace upload skipped: session file is ${result.size.toLocaleString()} bytes; limit is ${result.maxBytes.toLocaleString()} bytes.`;
			case "failed":
				if (result.statusCode === 404) {
					return "Trace upload endpoint was not found. The platform API may not be deployed yet, or DEVO_TRACES_BASE_URL points at the wrong API.";
				}
				return `Trace upload failed: ${result.statusCode ? `HTTP ${result.statusCode}: ` : ""}${result.message}. See ${getAgentTracesLogPath()} for details.`;
		}
	}

	private async uploadCurrentTraceOnce(): Promise<AgentTraceUploadResult> {
		const state = await this.agentConnection.getState();
		return uploadAgentTraceFile({
			sessionFile: state.sessionFile,
			authStorage: this.modelRegistry.authStorage,
			settingsManager: this.settingsManager,
			requireEnabled: false,
			reloadConfig: false,
		});
	}

	private async previewCurrentTrace(): Promise<void> {
		const state = await this.agentConnection.getState();
		const result = await previewAgentTraceFile({ sessionFile: state.sessionFile });
		let info: string;
		switch (result.status) {
			case "no_session_file":
				info = "Trace preview is unavailable until the current session has a persisted assistant response.";
				break;
			case "empty_session":
				info = "The current trace is empty.";
				break;
			case "invalid_session":
			case "failed":
				info = `Trace preview failed: ${result.message}.`;
				break;
			case "ready":
				info = this.formatTracePreview(result);
				break;
		}
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private formatTracePreview(result: Extract<AgentTracePreviewResult, { status: "ready" }>): string {
		const lines = [
			"Trace Preview",
			theme.fg("dim", "Nothing has been uploaded by this command."),
			"",
			`${theme.fg("dim", "File:")} ${result.sessionFile}`,
			`${theme.fg("dim", "Size:")} ${result.size.toLocaleString()} bytes`,
			`${theme.fg("dim", "Uploadable:")} ${result.uploadable ? "Yes" : `No (limit ${result.maxBytes.toLocaleString()} bytes)`}`,
			`${theme.fg("dim", "Endpoint:")} ${result.endpoint}`,
			`${theme.fg("dim", "Session ID:")} ${result.sessionId}`,
			`${theme.fg("dim", "Trace ID:")} ${result.traceId}`,
		];
		if (result.parentSessionId) {
			lines.push(`${theme.fg("dim", "Parent session:")} ${result.parentSessionId}`);
		}
		if (result.gitRepo) {
			lines.push(`${theme.fg("dim", "Git repository:")} ${result.gitRepo}`);
		}
		if (result.gitCommit) {
			lines.push(`${theme.fg("dim", "Git commit:")} ${result.gitCommit}`);
		}
		lines.push("", "Raw JSONL payload preview");
		if (result.contentPreview) {
			lines.push(result.contentPreview);
			if (result.truncated) {
				lines.push("", theme.fg("dim", "Preview truncated; upload sends the complete file."));
			}
		} else {
			lines.push(theme.fg("dim", "Payload omitted because the trace exceeds the upload limit."));
		}
		return lines.join("\n");
	}

	private async uploadAllTraces(sessionDir?: string, signal?: AbortSignal): Promise<AgentTraceUploadAllResult> {
		return uploadAllAgentTraces({
			authStorage: this.modelRegistry.authStorage,
			settingsManager: this.settingsManager,
			sessionDir,
			requireEnabled: false,
			reloadConfig: false,
			signal,
			onProgress: ({ completed, total }) => {
				if (total > 0 && (completed === 0 || completed === total || completed % 10 === 0)) {
					this.showStatus(
						`Uploading traces: ${completed.toLocaleString()}/${total.toLocaleString()} (${keyText("app.clear")} to cancel)`,
					);
				}
			},
		});
	}

	private async handleTracesCommand(text: string): Promise<void> {
		const command =
			text
				.replace(/^\/traces\b/, "")
				.trim()
				.toLowerCase() || "status";

		if (command === "status") {
			await this.settingsManager.reload().catch(() => undefined);
			const credential = await getPrimeAgentTraceCredential(this.modelRegistry.authStorage);
			const state = await this.agentConnection.getState();
			const info = [
				"Trace Sharing",
				"",
				`${theme.fg("dim", "Automatic uploads:")} ${this.settingsManager.getAgentTracesEnabled() ? "Enabled" : "Disabled"}`,
				`${theme.fg("dim", "Credential:")} ${credential?.label ?? "Not configured"}`,
				`${theme.fg("dim", "Endpoint:")} ${resolvePrimeAgentTracesBaseUrl()}`,
				`${theme.fg("dim", "Session file:")} ${state.sessionFile ?? "In-memory"}`,
				"",
				theme.fg(
					"dim",
					"Commands: /traces on, /traces off, /traces preview, /traces upload-current, /traces upload-all, /traces login",
				),
			].join("\n");
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(info, 1, 0));
			this.ui.requestRender();
			return;
		}

		if (command === "off" || command === "disable") {
			this.settingsManager.setAgentTracesEnabled(false);
			await this.settingsManager.flush();
			this.showStatus("Trace sharing disabled.");
			return;
		}

		if (command === "login") {
			await this.createAuthFlows().runPrimeAgentTracesLogin();
			return;
		}

		if (command === "preview") {
			await this.previewCurrentTrace();
			return;
		}

		if (command === "on" || command === "enable") {
			let credential = await getPrimeAgentTraceCredential(this.modelRegistry.authStorage);
			if (!credential) {
				const authResult = await this.createAuthFlows().runPrimeAgentTracesLogin();
				if (authResult.status !== "success") {
					return;
				}
				credential = await getPrimeAgentTraceCredential(this.modelRegistry.authStorage);
			}
			if (!credential) {
				this.showError("Trace sharing needs an API key.");
				return;
			}

			this.settingsManager.setAgentTracesEnabled(true);
			await this.settingsManager.flush();
			const uploadResult = await this.uploadCurrentTraceOnce();
			const uploadMessage =
				uploadResult.status === "no_session_file" || uploadResult.status === "empty_session"
					? "Current session will upload after the first assistant response."
					: this.formatTraceUploadResult(uploadResult);
			this.showStatus(`Trace sharing enabled. ${uploadMessage}`);
			return;
		}

		if (command === "upload" || command === "upload-current") {
			const credential = await getPrimeAgentTraceCredential(this.modelRegistry.authStorage);
			if (!credential) {
				this.showError("Trace sharing needs an API key. Run /traces login.");
				return;
			}
			const uploadResult = await this.uploadCurrentTraceOnce();
			const message = this.formatTraceUploadResult(uploadResult);
			if (uploadResult.status === "failed") {
				this.showError(message);
			} else {
				this.showStatus(message);
			}
			return;
		}

		if (command === "upload-all") {
			const credential = await getPrimeAgentTraceCredential(this.modelRegistry.authStorage);
			if (!credential) {
				this.showError("Trace sharing needs an API key. Run /traces login.");
				return;
			}
			if (this.traceUploadAllAbortController) {
				this.showWarning("A trace upload is already running. Cancel it before starting another.");
				return;
			}
			const state = await this.agentConnection.getState();
			const abortController = new AbortController();
			this.traceUploadAllAbortController = abortController;
			let result: AgentTraceUploadAllResult;
			try {
				result = await this.uploadAllTraces(state.sessionDir, abortController.signal);
			} finally {
				if (this.traceUploadAllAbortController === abortController) {
					this.traceUploadAllAbortController = undefined;
				}
			}
			if (abortController.signal.aborted) {
				this.showStatus("Trace upload cancelled.");
				return;
			}
			if (result.total === 0) {
				this.showStatus("No persisted traces were found.");
				return;
			}
			const summary = [
				`Uploaded ${result.uploaded.toLocaleString()} of ${result.total.toLocaleString()} traces`,
				result.skipped > 0 ? `${result.skipped.toLocaleString()} skipped` : undefined,
				result.failed > 0 ? `${result.failed.toLocaleString()} failed` : undefined,
				`${result.bytesStored.toLocaleString()} bytes stored`,
			]
				.filter((part): part is string => part !== undefined)
				.join("; ");
			if (result.failed > 0) {
				this.showWarning(`${summary}. See ${getAgentTracesLogPath()} for details.`);
			} else {
				this.showStatus(`${summary}.`);
			}
			return;
		}

		this.showWarning("Usage: /traces [status|on|off|preview|upload|upload-current|upload-all|login]");
	}

	private async handleContextCommand(): Promise<void> {
		let info: string;
		try {
			const tree = await this.agentConnection.getContextTree();
			const width = Math.max(60, Math.min(this.ui.terminal.columns - 2, 120));
			info = formatContextTree(tree, width);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private async handleScheduledCommand(args: string): Promise<void> {
		try {
			const result = await this.agentConnection.runScheduledCommand(args);
			const scheduled = result.job;
			switch (result.action) {
				case "status": {
					this.patchConnectionState({ heartbeat: scheduled ?? null });
					await this.refreshScheduledCatalog();
					this.showScheduled(scheduled);
					return;
				}
				case "set": {
					if (!scheduled) {
						this.showError("Scheduled task was not set");
						return;
					}
					this.patchConnectionState({ heartbeat: scheduled });
					await this.refreshScheduledCatalog();
					this.showStatus(
						`Scheduled task set\nDelivery: ${scheduled.deliveryMode ?? DEFAULT_SCHEDULED_DELIVERY_MODE}\nNext run: ${scheduled.nextRunAt ?? "-"}`,
					);
					return;
				}
				case "pause": {
					if (!scheduled) {
						this.showStatus("No active scheduled task");
						return;
					}
					this.patchConnectionState({ heartbeat: scheduled });
					await this.refreshScheduledCatalog();
					this.showStatus("Scheduled task paused");
					return;
				}
				case "resume": {
					if (!scheduled) {
						this.showStatus("No active scheduled task");
						return;
					}
					this.patchConnectionState({ heartbeat: scheduled });
					await this.refreshScheduledCatalog();
					this.showStatus(`Scheduled task resumed\nNext run: ${scheduled.nextRunAt ?? "-"}`);
					return;
				}
				case "clear": {
					if (!scheduled) {
						this.showStatus("No active scheduled task");
						return;
					}
					this.patchConnectionState({ heartbeat: null });
					await this.refreshScheduledCatalog();
					this.showStatus("Scheduled task cleared");
					return;
				}
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private showShellActivity(): void {
		if (this.shellActivityHandle) {
			this.shellActivityHandle.focus();
			return;
		}
		const panel = new ShellActivityPanel({
			getTasks: () => this.shellActivity.status === "ready" ? this.shellActivity.items : [],
			getRows: () => Math.max(1, Math.min(12, Math.floor(this.ui.terminal.rows / 2))),
			getError: () => this.shellActivity.status === "error" ? this.shellActivity.message : undefined,
			getState: () => this.shellActivity.status,
			onClose: () => this.closeShellActivity(),
			requestRender: () => this.ui.requestRender(),
		});
		this.shellActivityHandle = this.ui.showOverlay(panel, {
			width: "100%", anchor: "bottom-center",
			suspendFullscreenMouse: true,
		});
	}

	private closeShellActivity(): void {
		this.shellActivityHandle?.hide();
		this.shellActivityHandle = undefined;
		this.ui.requestRender();
	}

	private async showScheduledManager(): Promise<void> {
		if (this.scheduledManagerHandle) {
			this.scheduledManagerHandle.focus();
			return;
		}
		try {
			await this.refreshScheduledCatalog();
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const manager = new ScheduledManagerComponent({
			actionState: this.scheduledManagerActionState,
			getScheduledTasks: () => this.getScopedScheduledTasks(),
			getRows: () => Math.max(1, Math.min(12, Math.floor(this.ui.terminal.rows / 2))),
			onAction: (scheduled, action) => this.manageScheduledTask(scheduled, action),
			onClose: () => this.closeScheduledManager(),
			requestRender: () => this.ui.requestRender(),
		});
		this.scheduledManager = manager;
		this.scheduledManagerHandle = this.ui.showOverlay(manager, {
			width: "100%", anchor: "bottom-center",
			suspendFullscreenMouse: true,
		});
		this.scheduleScheduledManagerRefresh();
	}

	private closeScheduledManager(): void {
		this.clearScheduledManagerRefreshTimer();
		this.scheduledManagerHandle?.hide();
		this.scheduledManagerHandle = undefined;
		this.scheduledManager = undefined;
		this.ui.requestRender();
	}

	private scheduleScheduledManagerRefresh(): void {
		if (!this.scheduledManager) {
			this.clearScheduledManagerRefreshTimer();
			return;
		}
		const nextRunAt = this.getScopedScheduledTasks()
			.filter((scheduled) => scheduled.job.status === "active" && scheduled.job.nextRunAt)
			.map((scheduled) => Date.parse(scheduled.job.nextRunAt!))
			.filter(Number.isFinite)
			.sort((left, right) => left - right)[0];
		if (nextRunAt === undefined) {
			this.clearScheduledManagerRefreshTimer();
			return;
		}
		const untilNextRun = nextRunAt - Date.now();
		const delay = untilNextRun > 0 ? Math.min(60_000, untilNextRun + 250) : 5_000;
		const refreshAt = Date.now() + delay;
		// Subagent snapshots re-derive this schedule constantly; keep an earlier
		// pending refresh instead of re-arming, or an overdue heartbeat's 5s
		// fallback would be postponed for as long as children stay busy.
		if (
			this.scheduledManagerRefreshTimer &&
			this.scheduledManagerRefreshAt !== undefined &&
			this.scheduledManagerRefreshAt <= refreshAt
		) {
			return;
		}
		this.clearScheduledManagerRefreshTimer();
		this.scheduledManagerRefreshAt = refreshAt;
		this.scheduledManagerRefreshTimer = setTimeout(() => {
			this.scheduledManagerRefreshTimer = undefined;
			this.scheduledManagerRefreshAt = undefined;
			if (!this.scheduledManager) {
				return;
			}
			void this.refreshScheduledCatalog().catch(() => this.scheduleScheduledManagerRefresh());
		}, delay);
		this.scheduledManagerRefreshTimer.unref?.();
	}

	private clearScheduledManagerRefreshTimer(): void {
		if (this.scheduledManagerRefreshTimer) {
			clearTimeout(this.scheduledManagerRefreshTimer);
			this.scheduledManagerRefreshTimer = undefined;
		}
		this.scheduledManagerRefreshAt = undefined;
	}

	private async manageScheduledTask(
		scheduled: AgentConnectionScheduledTask,
		action: AgentScheduledManagementAction,
	): Promise<void> {
		const updated = await this.agentConnection.manageScheduledTask(
			scheduled.job.activeSessionId,
			scheduled.job.id,
			action,
		);
		if (updated.source === "heartbeat" && updated.activeSessionId === this.connectionState?.activeSessionId) {
			this.patchConnectionState({ heartbeat: action === "stop" ? null : updated });
		}
		this.scheduledMutationRevision += 1;
		const remaining = this.scheduledCatalog.filter((entry) => entry.job.id !== updated.id);
		this.applyScheduledCatalog(
			updated.status === "active" || updated.status === "paused"
				? [...remaining, { ...scheduled, job: updated }]
				: remaining,
		);
		void this.refreshScheduledCatalog().catch(() => undefined);
	}

	private showScheduled(job: AgentCronJob | undefined): void {
		if (!job) {
			this.showStatus("No active scheduled task");
			return;
		}
		const next = job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : "-";
		const last = job.lastRunAt ? new Date(job.lastRunAt).toLocaleString() : "-";
		const lines = [
			"Scheduled task",
			"",
			`${theme.fg("dim", "Status:")} ${job.status}`,
			`${theme.fg("dim", "Every:")} ${job.schedule.expression}`,
			`${theme.fg("dim", "Delivery:")} ${job.deliveryMode ?? DEFAULT_SCHEDULED_DELIVERY_MODE}`,
			`${theme.fg("dim", "Instruction:")} ${job.prompt}`,
			`${theme.fg("dim", "Next:")} ${next}`,
			`${theme.fg("dim", "Last:")} ${last}`,
			`${theme.fg("dim", "Runs:")} ${job.runCount}`,
		];
		if (job.lastError) {
			lines.push(`${theme.fg("dim", "Error:")} ${job.lastError}`);
		}
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(lines.join("\n"), 1, 0));
		this.ui.requestRender();
	}

	private capitalizeKey(key: string): string {
		return key
			.split("/")
			.map((k) =>
				k
					.split("+")
					.map((part) => (part === "esc" ? part : part.charAt(0).toUpperCase() + part.slice(1)))
					.join("+"),
			)
			.join("/");
	}

	private getAppKeyDisplay(action: AppKeybinding): string {
		return this.capitalizeKey(keyText(action));
	}

	private getEditorKeyDisplay(action: Keybinding): string {
		return this.capitalizeKey(keyText(action));
	}

	private getShortcutGuide(): string {
		const tab = this.getEditorKeyDisplay("tui.input.tab");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const clearInput = this.getAppKeyDisplay("app.input.clear");
		const shortcutsKey = this.getAppKeyDisplay("app.shortcuts");
		const selectModel = this.getAppKeyDisplay("app.model.select");
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const promptStash = this.getAppKeyDisplay("app.prompt.stash");
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");

		return `
**Prompt**
\`!\` shell mode · \`/\` commands · \`@\` file paths
\`${tab}\` complete paths · \`${newLine}\` new line
\`${clearInput}\` interrupt · press twice to rewind or clear the prompt

**Controls**
\`${selectModel}\` select model · \`/effort\` set reasoning · \`${expandTools}\` overview → thinking + diffs → all output
\`${promptStash}\` stash prompt · \`${externalEditor}\` edit in \`$EDITOR\`
\`${pasteImage}\` paste image

**Help**
${shortcutsKey ? `\`${shortcutsKey}\` quick shortcuts · ` : ""}\`/hotkeys\` full reference
`;
	}

	private getHotkeysGuide(): string {
		const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
		const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
		const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
		const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
		const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
		const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
		const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
		const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
		const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
		const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
		const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
		const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
		const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
		const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
		const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
		const yank = this.getEditorKeyDisplay("tui.editor.yank");
		const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
		const undo = this.getEditorKeyDisplay("tui.editor.undo");
		const tab = this.getEditorKeyDisplay("tui.input.tab");
		const clear = this.getAppKeyDisplay("app.clear");
		const clearInput = this.getAppKeyDisplay("app.input.clear");
		const interrupt = this.getAppKeyDisplay("app.interrupt");
		const shortcutsKey = this.getAppKeyDisplay("app.shortcuts");
		const exit = this.getAppKeyDisplay("app.exit");
		const selectModel = this.getAppKeyDisplay("app.model.select");
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const focusSubagents = this.getAppKeyDisplay("app.subagents.focus");
		const manageScheduledTasks = this.getAppKeyDisplay("app.heartbeats.open");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const promptStash = this.getAppKeyDisplay("app.prompt.stash");
		const followUp = this.getAppKeyDisplay("app.message.followUp");
		const browseQueue = this.getAppKeyDisplay("app.message.navigateOlder");
		const reorderQueue = `${this.getAppKeyDisplay("app.message.moveEarlier")} / ${this.getAppKeyDisplay("app.message.moveLater")}`;
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");
		const viewportPageUp = this.getEditorKeyDisplay("tui.viewport.pageUp");
		const viewportPageDown = this.getEditorKeyDisplay("tui.viewport.pageDown");
		const viewportTop = this.getEditorKeyDisplay("tui.viewport.top");
		const viewportFollow = this.getEditorKeyDisplay("tui.viewport.follow");

		let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history (Up when empty) |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${clearInput}\` | Clear input / cancel autocomplete |
| \`${clear}\` | Interrupt current operation (first) / exit (second) |
${interrupt ? `| \`${interrupt}\` | Interrupt current operation |\n` : ""}${shortcutsKey ? `| \`${shortcutsKey}\` | Show quick shortcuts |\n` : ""}| \`${exit}\` | Exit (when editor is empty) |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Cycle overview → thinking + diffs → all output |
| \`${focusSubagents}\` | Focus the subagent summary / open the scoped agents view |
| \`${manageScheduledTasks}\` | Manage scheduled tasks |
| \`${externalEditor}\` | Edit message in external editor |
| \`${promptStash}\` | Stash or restore draft prompt |
| \`${followUp}\` | Queue as follow, or switch delivery while editing a queued message |
| \`${browseQueue}\` | Browse and edit queued messages |
| \`${reorderQueue}\` | Reorder the selected queued message |
| \`${pasteImage}\` | Paste image from clipboard |
| \`/\` | Slash commands |

**Fullscreen mode (\`/fullscreen\`)**
| Key | Action |
|-----|--------|
| \`${viewportPageUp}\` / \`${viewportPageDown}\` | Scroll transcript by page |
| \`${viewportTop}\` | Scroll to top |
| \`${viewportFollow}\` | Scroll to bottom and follow output |
| mouse wheel | Scroll transcript |
| mouse drag | Select and copy text |
| mouse click on link | Open link in browser |
`;

		const shortcuts = this.bindLocalSessionExtensions
			? this.getLocalSessionHost().getExtensionRunner().getShortcuts(this.keybindings.getEffectiveConfig())
			: undefined;
		if (shortcuts && shortcuts.size > 0) {
			hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
			for (const [key, shortcut] of shortcuts) {
				const description = shortcut.description ?? shortcut.extensionPath;
				hotkeys += `| \`${formatKeyText(key)}\` | ${description} |\n`;
			}
		}

		return hotkeys;
	}

	private showShortcutGuide(): void {
		const hotkeys = this.getShortcutGuide();

		this.shortcutGuideContainer.clear();
		this.shortcutGuideContainer.addChild(new Spacer(1));
		this.shortcutGuideContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings()));
		this.ui.requestRender();
	}

	private handleHotkeysCommand(): void {
		const hotkeys = this.getHotkeysGuide();

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings()));
		this.ui.requestRender();
	}

	private clearShortcutGuide(): void {
		if (this.shortcutGuideContainer.children.length === 0) {
			return;
		}
		this.shortcutGuideContainer.clear();
		this.ui.requestRender();
	}

	private async handleClearCommand(options: { name?: string; prompt?: string } = {}): Promise<void> {
		this.stopWorkingLoader();
		const retainedImages = options.prompt ? this.getPromptStashImages(options.prompt) : [];
		const restorePrompt = () => {
			if (!options.prompt) return;
			for (const [id, image] of retainedImages) this.pastedImages.set(id, image);
			this.editor.setText(options.prompt);
		};
		let created = false;
		try {
			const result = await this.withActivityTransition(() => this.agentConnection.newSession());
			if (result.cancelled) {
				restorePrompt();
				return;
			}
			created = true;
			await this.renderCurrentSessionState();
			for (const [id, image] of retainedImages) this.pastedImages.set(id, image);
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(`${theme.fg("accent", "✓ New session started")}`, 1, 1));
			this.ui.requestRender();
			const images = options.prompt ? this.collectImagesFor(options.prompt) : undefined;
			if (options.name) await this.agentConnection.setSessionName(options.name);
			if (options.prompt) {
				this.editor.addToHistory?.(options.prompt);
				await this.agentConnection.prompt(options.prompt, { images });
			}
		} catch (error: unknown) {
			if (!created) {
				await this.handleFatalRuntimeError("Failed to create session", error);
				return;
			}
			restorePrompt();
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleDebugCommand(): Promise<void> {
		const width = this.ui.terminal.columns;
		const height = this.ui.terminal.rows;
		const allLines = this.ui.render(width);
		try {
			const messages = await this.agentConnection.getMessages();
			const debugLogPath = getDebugLogPath();
			const debugData = [
				`Debug output at ${new Date().toISOString()}`,
				`Terminal: ${width}x${height}`,
				`Total lines: ${allLines.length}`,
				"",
				"=== All rendered lines with visible widths ===",
				...allLines.map((line, idx) => {
					const vw = visibleWidth(line);
					const escaped = JSON.stringify(line);
					return `[${idx}] (w=${vw}) ${escaped}`;
				}),
				"",
				"=== Agent messages (JSONL) ===",
				...messages.map((msg) => JSON.stringify(msg)),
				"",
			].join("\n");

			fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
			fs.writeFileSync(debugLogPath, debugData);

			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Text(`${theme.fg("accent", "✓ Debug log written")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
			);
			this.ui.requestRender();
		} catch (error: unknown) {
			this.showError(`Failed to write debug log: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private handleArminSaysHi(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ArminComponent(this.ui));
		this.ui.requestRender();
	}

	private handleDementedDelves(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new EarendilAnnouncementComponent());
		this.ui.requestRender();
	}

	private handleDaxnuts(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DaxnutsComponent(this.ui));
		this.ui.requestRender();
	}

	private checkDaxnutsEasterEgg(model: { provider: string; id: string }): void {
		if (model.provider === "opencode" && model.id.toLowerCase().includes("kimi-k2.5")) {
			this.handleDaxnuts();
		}
	}

	stop(options: { preserveAltScreen?: boolean } = {}): void {
		this.activityStopped = true;
		this.activityMonitor.stop();
		this.closeConfigurationMenu?.();
		this.unregisterSignalHandlers();
		this.clearCtrlCExitHint({ render: false });
		this.clearEscapeRepeat();
		if (this.settingsManager.getShowTerminalProgress()) {
			this.ui.terminal.setProgress(false);
		}
		this.stopWorkingLoader();
		this.discardRefineLoader();
		this.stopWorkingPulse();
		this.stopGoalTrayTimer();
		this.closeScheduledManager();
		this.closeShellActivity();
		this.clearExtensionTerminalInputListeners();
		this.footer.dispose();
		this.footerDataProvider.dispose();
		this.unsubscribeInvalidation();
		if (this.unsubscribe) {
			this.unsubscribe();
		}
		void this.rosterBar?.dispose();
		this.rosterBar = undefined;
		if (this.isInitialized) {
			this.ui.stop({
				preserveAltScreen: options.preserveAltScreen,
				flushFullscreen: options.preserveAltScreen ? false : undefined,
			});
			this.isInitialized = false;
		}
	}
}
