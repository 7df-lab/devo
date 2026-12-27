import {
	CURSOR_MARKER,
	Editor,
	type EditorOptions,
	type EditorTheme,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { AppKeybinding, KeybindingsManager } from "../../../core/keybindings.js";
import type { FollowUpSuggestion } from "../follow-up-suggestion.js";
import { theme } from "../theme/theme.js";
import { formatKeyText } from "./keybinding-hints.js";
import { ArgTokenHighlighter } from "./prompt-highlight.js";

const COMMAND_TOKEN_PATTERN = /^(\s*)\/(\S+)/;

export interface CustomEditorOptions extends EditorOptions {
	placeholder?: string;
	placeholderColor?: (text: string) => string;
	isArgumentCommand?: (name: string) => boolean;
}

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	private defaultPromptPrefix: string;
	private placeholder: string | undefined;
	private readonly placeholderColor: (text: string) => string;
	private readonly isArgumentCommand: (name: string) => boolean;
	private readonly argTokenHighlighter = new ArgTokenHighlighter();
	public followUp?: FollowUpSuggestion;
	private displayedSuggestion?: string;
	public actionHandlers: Map<AppKeybinding, () => void> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	public onMoveBelowPrompt?: () => boolean;
	public onAgentsBack?: () => boolean;
	/** When set, the returned line is rendered inside the top of the editor box. */
	public getHeaderLine?: () => string | undefined;
	/** Intercept the submit key before it clears the editor. Returns true if handled. */
	public onBeforeSubmit?: () => boolean;
	/** Row budget for a borderless composer, including its optional header. */
	public getCompactRows?: () => number | undefined;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		const promptPrefix = options?.promptPrefix ?? "> ";
		super(tui, theme, { ...options, promptPrefix });
		this.keybindings = keybindings;
		this.defaultPromptPrefix = promptPrefix;
		this.placeholder = options?.placeholder;
		this.placeholderColor = options?.placeholderColor ?? ((text) => text);
		this.isArgumentCommand = options?.isArgumentCommand ?? (() => false);
	}

	protected override getPromptPrefix(): string {
		return this.getBashPromptInfo(this.getLines()[0] ?? "")?.promptPrefix ?? this.defaultPromptPrefix;
	}

	protected override formatPromptPrefix(prefix: string): string {
		return prefix.startsWith("!") ? this.borderColor(prefix) : prefix;
	}

	protected override getHiddenTextPrefixLength(lineIndex: number, line: string): number {
		if (lineIndex !== 0) {
			return 0;
		}
		return this.getBashPromptInfo(line)?.hiddenTextPrefixLength ?? 0;
	}

	protected override styleDisplayText(
		displayText: string,
		layoutLineIndex: number,
		lineText: string,
		cursorCol: number | undefined,
		sourceLine?: number,
		sourceStart?: number,
	): string {
		if (sourceLine === undefined || sourceStart === undefined || this.getBashPromptInfo(this.getLines()[0] ?? "")) {
			return this.styleCommandToken(displayText, layoutLineIndex, lineText, cursorCol);
		}
		// Arg tokens are styled first; their spans start after the command token, so the command offsets stay valid.
		const highlighted = this.argTokenHighlighter.highlightLine(displayText, lineText, sourceLine, sourceStart);
		return this.styleCommandToken(highlighted, layoutLineIndex, lineText, cursorCol);
	}

	private styleCommandToken(
		displayText: string,
		layoutLineIndex: number,
		lineText: string,
		cursorCol: number | undefined,
	): string {
		const commandColor = this.commandColor;
		if (!commandColor || layoutLineIndex !== 0) {
			return displayText;
		}

		const match = COMMAND_TOKEN_PATTERN.exec(lineText);
		if (!match) {
			return displayText;
		}
		const [token, leadingWhitespace, name] = match as unknown as [string, string, string];
		if (!this.isArgumentCommand(name)) {
			return displayText;
		}

		const tokenStart = leadingWhitespace.length;
		const tokenEnd = token.length;

		if (cursorCol !== undefined && cursorCol < tokenEnd) {
			return displayText;
		}

		const before = displayText.slice(0, tokenStart);
		const tokenText = displayText.slice(tokenStart, tokenEnd);
		const after = displayText.slice(tokenEnd);
		return `${before}${commandColor(tokenText)}${after}`;
	}

	private getBashPromptInfo(line: string): { promptPrefix: string; hiddenTextPrefixLength: number } | undefined {
		const trimmedLine = line.trimStart();
		const leadingWhitespaceLength = line.length - trimmedLine.length;
		if (trimmedLine.startsWith("!!")) {
			return {
				promptPrefix: "!! ",
				hiddenTextPrefixLength: leadingWhitespaceLength + (trimmedLine.startsWith("!! ") ? 3 : 2),
			};
		}
		if (trimmedLine.startsWith("!")) {
			return {
				promptPrefix: "! ",
				hiddenTextPrefixLength: leadingWhitespaceLength + (trimmedLine.startsWith("! ") ? 2 : 1),
			};
		}
		return undefined;
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	override render(width: number): string[] {
		const commandMatch = COMMAND_TOKEN_PATTERN.exec(this.getLines()[0] ?? "");
		const isArgumentCommandLine = commandMatch !== null && this.isArgumentCommand(commandMatch[2]!);
		this.argTokenHighlighter.reset(this.getLines(), isArgumentCommandLine);
		const headerLine = this.getHeaderLine?.();
		const compactRows = this.getCompactRows?.();
		let lines = compactRows === undefined
			? super.render(width)
			: this.renderInput(width, Math.max(1, compactRows - (headerLine === undefined ? 0 : 1)));
		this.displayedSuggestion = undefined;
		const suggestion = this.focused && !this.isShowingAutocomplete() && !this.isHistoryNavigationActive()
			? this.followUp?.text : undefined;
		if (headerLine === undefined && (this.placeholder || suggestion) && this.getText().length === 0 && lines.length >= 2) {
			lines = [lines[0]!, this.renderPlaceholderLine(width, suggestion), ...lines.slice(2)];
		}
		if (compactRows !== undefined) {
			const content = lines.slice(1, -1);
			return headerLine === undefined ? content : [this.renderHeaderContentLine(headerLine, width), ...content];
		}
		if (headerLine !== undefined && lines.length >= 2) {
			lines = [
				lines[0]!,
				this.renderHeaderContentLine(headerLine, width),
				this.renderHeaderContentLine("", width),
				...lines.slice(1),
			];
		}
		return lines;
	}

	setPlaceholder(placeholder: string | undefined): void {
		this.placeholder = placeholder;
		this.invalidate();
	}

	handleInput(data: string): void {
		const suggestion = this.displayedSuggestion;
		this.displayedSuggestion = undefined;
		const canAccept = suggestion && suggestion === this.followUp?.text &&
			this.focused && !this.getText() && !this.isShowingAutocomplete();
		this.followUp?.dismiss();
		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		const repeatedClearInput = this.splitRepeatedKeybinding(data, "app.input.clear");
		if (repeatedClearInput) {
			for (const input of repeatedClearInput) {
				this.handleInput(input);
			}
			return;
		}

		// Check for paste image keybinding
		if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		if (this.keybindings.matches(data, "app.agents.back") && this.onAgentsBack?.()) {
			return;
		}

		// Clear input
		if (this.keybindings.matches(data, "app.input.clear")) {
			const hadAutocomplete = this.isShowingAutocomplete();
			if (hadAutocomplete) {
				this.cancelAutocomplete();
			}
			const handler = this.onEscape ?? this.actionHandlers.get("app.input.clear");
			if (handler) {
				handler();
				return;
			}
			if (hadAutocomplete) {
				return;
			}
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// Check all other app actions. A raw "\n" is Shift+Enter's newline in some
		// terminals, so it goes to the editor even though it decodes as ctrl+j.
		for (const [action, handler] of this.actionHandlers) {
			if (
				data !== "\n" &&
				action !== "app.input.clear" &&
				action !== "app.exit" &&
				(action !== "app.shortcuts" || this.getText().length === 0) &&
				this.keybindings.matches(data, action)
			) {
				if ((action === "app.clear" || action === "app.interrupt") && this.isShowingAutocomplete()) {
					this.cancelAutocomplete();
				}
				handler();
				return;
			}
		}

		if (
			this.keybindings.matches(data, "tui.editor.cursorDown") &&
			!this.isShowingAutocomplete() &&
			!this.isHistoryNavigationActive() &&
			this.isCursorAtEnd() &&
			this.onMoveBelowPrompt?.()
		) {
			return;
		}

		// Inserting a draft is a single undoable edit. Enter always goes to the editor.
		if (canAccept && this.keybindings.matches(data, "tui.editor.cursorRight")) {
			this.insertTextAtCursor(suggestion);
			return;
		}

		if (this.keybindings.matches(data, "tui.input.submit") && this.onBeforeSubmit?.()) return;

		// Pass to parent for editor handling
		super.handleInput(data);
	}

	private isCursorAtEnd(): boolean {
		const lines = this.getLines();
		const cursor = this.getCursor();
		return cursor.line === lines.length - 1 && cursor.col === (lines[cursor.line]?.length ?? 0);
	}

	private splitRepeatedKeybinding(data: string, keybinding: AppKeybinding): string[] | undefined {
		const inputs: string[] = [];
		let offset = 0;

		while (offset < data.length) {
			let match: string | undefined;
			for (let end = offset + 1; end <= data.length; end++) {
				const candidate = data.slice(offset, end);
				if (this.keybindings.matches(candidate, keybinding)) {
					match = candidate;
					offset = end;
					break;
				}
			}
			if (!match) {
				return undefined;
			}
			inputs.push(match);
		}

		return inputs.length > 1 ? inputs : undefined;
	}

	private getEffectivePaddingX(width: number): number {
		const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
		const configuredPaddingX = Math.min(this.getPaddingX(), maxPadding);
		return this.backgroundColor !== undefined
			? Math.min(Math.max(configuredPaddingX, 2), maxPadding)
			: configuredPaddingX;
	}

	private renderHeaderContentLine(content: string, width: number): string {
		const paddingX = this.getEffectivePaddingX(width);
		const contentWidth = Math.max(1, width - paddingX * 2);
		const line = `${" ".repeat(paddingX)}${truncateToWidth(content, contentWidth)}`;
		const padded = line + " ".repeat(Math.max(0, width - visibleWidth(line)));
		const backgroundColor = this.backgroundColor;
		if (!backgroundColor) {
			return padded;
		}
		// Truncation may inject full ANSI resets; wrap each segment so the
		// background survives past them instead of falling back to the terminal's.
		return padded
			.split("\x1b[0m")
			.map((segment) => backgroundColor(segment))
			.join("\x1b[0m");
	}

	private renderPlaceholderLine(width: number, suggestion?: string): string {
		const paddingX = this.getEffectivePaddingX(width);
		const contentWidth = Math.max(1, width - paddingX * 2);
		const promptPrefixText = this.getPromptPrefix();
		const promptPrefixWidth = Math.min(visibleWidth(promptPrefixText), Math.max(0, contentWidth - 1));
		const inputWidth = Math.max(1, contentWidth - promptPrefixWidth);
		const promptPrefix =
			promptPrefixWidth > 0 ? this.formatPromptPrefix(truncateToWidth(promptPrefixText, promptPrefixWidth, "")) : "";
		const promptPrefixInset = promptPrefixWidth > 0 ? Math.min(1, paddingX) : 0;
		const promptLeadingPadding = " ".repeat(promptPrefixInset);
		const promptTrailingPadding = " ".repeat(Math.max(0, paddingX - promptPrefixInset));
		const rightPadding = " ".repeat(paddingX);
		const placeholderWidth = Math.max(0, inputWidth - 1);
		let placeholderText = this.placeholderColor(truncateToWidth(this.placeholder ?? "", placeholderWidth, ""));
		if (suggestion) {
			const key = this.keybindings.getKeys("tui.editor.cursorRight")[0];
			const hint = key && `  ${formatKeyText(key)} accept`;
			if (hint && placeholderWidth >= visibleWidth(hint) + 14) {
				this.displayedSuggestion = suggestion;
				placeholderText = theme.fg("dim", truncateToWidth(suggestion, placeholderWidth - visibleWidth(hint))) +
					theme.fg("muted", hint);
			}
		}
		const cursorMarker = this.focused && !this.isShowingAutocomplete() ? CURSOR_MARKER : "";
		const cursorReset = this.backgroundColor ? "\x1b[27m" : "\x1b[0m";
		const displayText = `${cursorMarker}\x1b[7m ${cursorReset}${placeholderText}`;
		const padding = " ".repeat(Math.max(0, placeholderWidth - visibleWidth(placeholderText)));
		const line = `${promptLeadingPadding}${promptPrefix}${promptTrailingPadding}${displayText}${padding}${rightPadding}`;
		const padded = line + " ".repeat(Math.max(0, width - visibleWidth(line)));
		return this.getAutocompleteAnchorMarker() + (this.backgroundColor ? this.backgroundColor(padded) : padded);
	}
}
