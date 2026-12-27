import { type Container, Text, type TUI } from "@earendil-works/pi-tui";
import type { AgentConnectionHistoryWindow } from "../agent-connection/types.js";
import { ConversationContainer } from "./components/conversation-container.js";
import { theme } from "./theme/theme.js";

/** Replace only the restored prefix. Live output and the editor keep their existing components. */
export function attachTranscriptPager(
	ui: TUI,
	chat: Container,
	first: NonNullable<AgentConnectionHistoryWindow["loadOlderHistory"]>,
	render: (window: AgentConnectionHistoryWindow, target: ConversationContainer) => Promise<void>,
	onApplied: (window: AgentConnectionHistoryWindow) => void,
): void {
	let loadOlder: AgentConnectionHistoryWindow["loadOlderHistory"] = first;
	let loading = false;
	const hint = new Text(theme.fg("dim", "Scroll up for earlier messages"), 1, 0);
	chat.children.unshift(hint);
	let prefixLength = chat.children.length;
	const current = () => ui.onScrollNearTop === requestOlder && chat.children[0] === hint;
	async function requestOlder(): Promise<void> {
		if (loading || !loadOlder || !current()) return;
		loading = true;
		hint.setText(theme.fg("dim", "Loading earlier messages…"));
		ui.requestRender();
		try {
			const window = await loadOlder();
			if (!current() || !window) return;
			const history = new ConversationContainer();
			await render(window, history);
			if (!current()) return;
			loadOlder = window.loadOlderHistory;
			if (loadOlder) {
				hint.setText(theme.fg("dim", "Scroll up for earlier messages"));
				history.children.unshift(hint);
			} else {
				ui.onScrollNearTop = undefined;
			}
			ui.prependTranscript(chat, () => {
				chat.children.splice(0, prefixLength, ...history.children);
			});
			prefixLength = history.children.length;
			onApplied(window);
		} catch {
			if (current()) {
				hint.setText(theme.fg("warning", "Could not load earlier messages. Scroll up to retry."));
				ui.requestRender();
			}
		} finally {
			loading = false;
		}
	}
	ui.onScrollNearTop = requestOlder;
}
