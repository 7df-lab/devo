import type { TUI } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.js";
import type { SettingsManager } from "../../../core/settings-manager.js";
import { builtinSlashCommandTakesArgument } from "../../../core/slash-commands.js";
import type { PromptStash, PromptStashState } from "../prompt-stash-state.js";
import { getEditorTheme } from "../theme/theme.js";
import { CustomEditor } from "./custom-editor.js";

/** A local draft until the selected session is attached. No chat actions are bound while opening. */
export class OpeningSessionEditor extends CustomEditor {
	private readonly draft?: PromptStash;

	constructor(
		ui: TUI,
		keybindings: KeybindingsManager,
		settings: Pick<SettingsManager, "getEditorPaddingX" | "getAutocompleteMaxVisible">,
		stashState: PromptStashState,
	) {
		super(ui, getEditorTheme(), keybindings, {
			paddingX: settings.getEditorPaddingX(),
			autocompleteMaxVisible: settings.getAutocompleteMaxVisible(),
			isArgumentCommand: builtinSlashCommandTakesArgument,
		});
		this.disableSubmit = true;
		this.focused = true;
		if (stashState.stash?.restoreOnOpen) {
			this.draft = stashState.stash;
			this.setText(this.draft.text);
			if (this.draft.pasteSnapshot) this.restorePasteSnapshot(this.draft.pasteSnapshot);
		}
	}

	/** Move the editor itself so cursor position, undo and bracketed pastes survive the handoff. */
	attachToChat(state: PromptStashState): void {
		this.disableSubmit = false;
		if (this.draft && state.stash === this.draft) state.stash = state.queuedStashes?.shift();
	}

	/** Keep edits on the target session when trust, resume or subscription fails. */
	saveForRetry(state: PromptStashState): void {
		const text = this.getText();
		if (!text) {
			if (this.draft && state.stash === this.draft) state.stash = state.queuedStashes?.shift();
			return;
		}
		if (state.stash && state.stash !== this.draft) {
			state.queuedStashes = [state.stash, ...(state.queuedStashes ?? [])];
		}
		state.stash = {
			...this.draft,
			text,
			pasteSnapshot: this.getPasteSnapshot(),
			expandedText: this.getExpandedText(),
			restoreOnOpen: true,
		};
	}
}
