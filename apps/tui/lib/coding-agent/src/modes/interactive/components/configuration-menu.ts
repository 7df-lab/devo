import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	Container,
	type Focusable,
	getKeybindings,
	matchesKey,
	type TUI,
	TruncatedText,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { AuthStorage } from "../../../core/auth-storage.js";
import type { ModelRegistry } from "../../../core/model-registry.js";
import { theme } from "../theme/theme.js";
import { keyText } from "./keybinding-hints.js";
import { ModelSelectorComponent } from "./model-selector.js";
import { type AuthSelectorProvider, OAuthSelectorComponent } from "./oauth-selector.js";

export const CONFIGURATION_MENU_TABS = ["providers", "models", "mcp-connections"] as const;

export type ConfigurationMenuTab = (typeof CONFIGURATION_MENU_TABS)[number];

export interface ConfigurationMenuOptions {
	initialTab: ConfigurationMenuTab;
	tui: TUI;
	authStorage: AuthStorage;
	providerOptions: ReadonlyArray<AuthSelectorProvider>;
	modelRegistry: ModelRegistry;
	currentModel: Model<Api> | undefined;
	availableModels: ReadonlyArray<Model<Api>>;
	configuredProviders: ReadonlySet<string>;
	recentModels?: ReadonlyArray<string>;
	initialModelSearch?: string;
	onRetryModelCatalog?: () => void;
	onProviderTabOpened?: () => void;
	getModelRefreshFailed?: () => boolean;
	thinkingLevel?: ModelThinkingLevel;
	getRows?: () => number;
	/** Runtime MCP servers (from mcp/list) shown as a status line on the MCP tab. */
	runtimeMcpServers?: ReadonlyArray<RuntimeMcpServerStatus>;
	requestRender: () => void;
	onSelectProvider: (provider: AuthSelectorProvider) => void;
	onSelectMcpConnection: (provider: AuthSelectorProvider) => void;
	onSelectModel: (model: Model<Api>, thinkingLevel?: ModelThinkingLevel) => void;
	onCancel: () => void;
}

export interface RuntimeMcpServerStatus {
	name: string;
	status: string;
	toolCount: number;
}

/** One-line summary of configured runtime servers for the MCP tab header. */
export function formatRuntimeMcpServersLine(servers: ReadonlyArray<RuntimeMcpServerStatus>): string {
	if (servers.length === 0) return "";
	return servers
		.map((server) =>
			server.status === "ready" && server.toolCount > 0
				? `${server.name} (ready · ${server.toolCount} tool${server.toolCount === 1 ? "" : "s"})`
				: `${server.name} (${server.status})`,
		)
		.join(" · ");
}

export class ConfigurationMenuComponent extends Container implements Focusable {
	private readonly bodies: {
		providers: OAuthSelectorComponent;
		models: ModelSelectorComponent;
		"mcp-connections": OAuthSelectorComponent;
	};
	private activeTab: ConfigurationMenuTab;
	private _focused = false;
	private busy = false;
	private modelCatalogRefreshStatus: "idle" | "loading" | "ready" | "failed" = "idle";

	constructor(private readonly options: ConfigurationMenuOptions) {
		super();
		this.activeTab = options.initialTab;
		const getRows = () => Math.max(1, (options.getRows?.() ?? 24) - 1);
		const providerOptions = options.providerOptions.filter(
			(provider) => (provider.category ?? "provider") === "provider",
		);
		const mcpOptions = options.providerOptions.filter((provider) => provider.category === "service");

		const providers = new OAuthSelectorComponent(
			"login",
			options.authStorage,
			providerOptions,
			options.onSelectProvider,
			options.onCancel,
			(providerId) => options.modelRegistry.getProviderAuthStatus(providerId),
			{
				getRows,
				inline: true,
				title: "",
				subtitle: "",
				searchPlaceholder: "Search providers",
			},
		);
		const models = new ModelSelectorComponent(
			options.tui,
			options.currentModel,
			options.modelRegistry,
			options.onSelectModel,
			options.onCancel,
			options.initialModelSearch,
			{
				availableModels: options.availableModels,
				configuredProviders: options.configuredProviders,
				getModelRefreshFailed: options.getModelRefreshFailed,
				getRows,
				inline: true,
				recentModels: options.recentModels,
				thinkingLevel: options.thinkingLevel,
			},
		);
		const runtimeServersLine = formatRuntimeMcpServersLine(options.runtimeMcpServers ?? []);
		const mcpConnections = new OAuthSelectorComponent(
			"login",
			options.authStorage,
			mcpOptions,
			options.onSelectMcpConnection,
			options.onCancel,
			(providerId) => options.modelRegistry.getProviderAuthStatus(providerId),
			{
				getRows,
				inline: true,
				title: "",
				subtitle: "",
				// Configured servers (config.toml / settings) are invisible to the
				// OAuth catalog; surface them as a one-line status header so /mcp
				// lists them alongside addable connections.
				header: runtimeServersLine
					? new TruncatedText(theme.fg("dim", ` Configured servers: ${runtimeServersLine}`))
					: undefined,
				getHeaderRows: () => (runtimeServersLine ? 1 : 0),
				searchPlaceholder: "Search MCP connections",
				emptyMessage: "No MCP connections. Use /mcp add to configure a server.",
			},
		);

		this.bodies = {
			providers,
			models,
			"mcp-connections": mcpConnections,
		};
		this.addChild(this.activeBody);
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.activeBody.focused = value;
	}

	override render(width: number): string[] {
		const selectKey = keyText("tui.select.confirm", { primaryOnly: true });
		const closeKey = keyText("tui.select.cancel", { primaryOnly: true });
		const navigate = `${keyText("tui.select.up", { primaryOnly: true })}/${keyText("tui.select.down", { primaryOnly: true })}`;
		const effort = `${keyText("tui.editor.cursorLeft", { primaryOnly: true })}/${keyText("tui.editor.cursorRight", { primaryOnly: true })}`;
		const switchHint =
			this.activeTab === "mcp-connections"
				? ""
				: `${keyText("app.model.select", { primaryOnly: true })} ${this.activeTab === "models" ? "providers" : "models"} · `;
		const isProviderOrModelTab = this.activeTab !== "mcp-connections";
		const refreshLabel =
			this.modelCatalogRefreshStatus === "failed"
				? "retry"
				: this.modelCatalogRefreshStatus === "loading"
					? "refresh"
					: "refresh models";
		const refreshHint = isProviderOrModelTab ? `Ctrl+R ${refreshLabel} · ` : "";
		const statusHint =
			!isProviderOrModelTab
				? ""
				: this.modelCatalogRefreshStatus === "failed"
					? "catalog failed · "
					: this.modelCatalogRefreshStatus === "loading"
						? "catalog loading · "
						: "";
		const compactHint = `${switchHint}${refreshHint}${statusHint}${selectKey} select · ${closeKey} close`;
		const expandedControls =
			this.activeTab === "models"
				? `${navigate} model · ${effort} effort · ${selectKey} select · ${closeKey} close`
				: `${navigate} navigate · ${selectKey} select · ${closeKey} close`;
		const expandedHint = `${switchHint}${refreshHint}${statusHint}${expandedControls}`;
		const hint = expandedHint.length + 1 <= width ? expandedHint : compactHint;
		return [...super.render(width), truncateToWidth(theme.fg("dim", ` ${hint}`), width, "", true)];
	}

	getActiveTab(): ConfigurationMenuTab {
		return this.activeTab;
	}

	getSearchValue(tab: ConfigurationMenuTab = this.activeTab): string {
		return this.bodies[tab].getSearchInput().getValue();
	}

	setActiveTab(tab: ConfigurationMenuTab): void {
		if (tab === this.activeTab) return;
		this.activeBody.focused = false;
		this.activeTab = tab;
		this.clear();
		this.addChild(this.activeBody);
		this.activeBody.focused = this._focused;
		this.options.requestRender();
		if (tab === "providers") this.options.onProviderTabOpened?.();
	}

	setModelCatalogRefreshStatus(status: "loading" | "ready" | "failed"): void {
		this.modelCatalogRefreshStatus = status;
		this.options.requestRender();
	}

	refreshAuthentication(providers?: ReadonlyArray<AuthSelectorProvider>): void {
		this.bodies.providers.refresh(providers?.filter((provider) => (provider.category ?? "provider") === "provider"));
		this.bodies["mcp-connections"].refresh();
		this.options.requestRender();
	}

	updateModels(
		currentModel: Model<Api> | undefined,
		models?: ReadonlyArray<Model<Api>>,
		configuredProviders?: ReadonlySet<string>,
	): void {
		this.bodies.models.updateState(currentModel, models, configuredProviders);
	}

	setBusy(busy: boolean): void {
		this.busy = busy;
	}

	handleInput(keyData: string): void {
		if (this.busy) return;
		if (this.activeTab !== "mcp-connections" && this.options.onRetryModelCatalog && matchesKey(keyData, "ctrl+r")) {
			this.options.onRetryModelCatalog();
			return;
		}
		if (this.activeTab !== "mcp-connections" && getKeybindings().matches(keyData, "app.model.select")) {
			this.setActiveTab(this.activeTab === "models" ? "providers" : "models");
			return;
		}
		this.activeBody.handleInput(keyData);
	}

	private get activeBody(): OAuthSelectorComponent | ModelSelectorComponent {
		return this.bodies[this.activeTab];
	}
}
