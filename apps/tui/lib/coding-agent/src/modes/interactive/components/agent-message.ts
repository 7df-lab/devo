import { type Component, type MarkdownTheme, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { AgentSessionMessage } from "../../../core/agent-messages.js";
import { getMarkdownTheme, theme } from "../theme/theme.js";
import { type AgentRoute, agentMessagePreview, formatAgentRouteHeading } from "./agent-route-heading.js";

/** `╰─`-guttered message body lines shared by received and sent agent-message UI. */
export function agentMessageBodyLines(message: string, width: number): string[] {
	if (!message.trim()) return [];
	const safeWidth = Math.max(1, width);
	const textWidth = Math.max(1, safeWidth - 4);
	const bodyLines = message.split("\n").flatMap((line) => wrapTextWithAnsi(line, textWidth));
	return bodyLines.map((line, index) => {
		const prefix = index === 0 ? theme.fg("dim", "╰─ ") : "   ";
		return truncateToWidth(` ${prefix}${theme.fg("customMessageText", line)}`, safeWidth, "");
	});
}

export class AgentMessageComponent implements Component {
	private readonly route: AgentRoute;
	private readonly preview: string;
	private expanded = false;

	constructor(
		private readonly message: AgentSessionMessage,
		_markdownTheme: MarkdownTheme = getMarkdownTheme(),
		private readonly options: { agentLabel?: string; shouldAddLeadingSpace?: () => boolean } = {},
	) {
		const { from, fromRelationship, target } = message.details;
		this.route = {
			sender: from?.sessionName?.trim() || (fromRelationship ? `${fromRelationship} agent` : "unknown agent"),
			receiver: target?.sessionName?.trim() || options.agentLabel?.trim() || "this agent",
		};
		this.preview = agentMessagePreview(message.details.message);
	}

	render(width: number): string[] {
		const lines = (this.options.shouldAddLeadingSpace?.() ?? false) ? [""] : [];
		lines.push(formatAgentRouteHeading(width, this.route, { preview: this.preview }));
		if (this.expanded) {
			for (const line of agentMessageBodyLines(this.message.details.message, width)) lines.push(line);
		}
		return lines;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
	}

	invalidate(): void {}
}
