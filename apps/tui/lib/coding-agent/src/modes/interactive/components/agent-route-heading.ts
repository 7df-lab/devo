import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.js";

export interface AgentRoute {
	sender: string;
	receiver: string;
}

export function agentMessagePreview(text: string): string {
	return text.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !/^(?:`{3,}|~{3,})/.test(line))
		.map((line) => line.replace(/^(?:#{1,6}|[-+*])\s+/, ""))
		.join(" ").replace(/\s+/g, " ");
}

export function formatAgentRouteHeading(
	width: number,
	{ sender, receiver }: AgentRoute,
	{ preview, status }: { preview?: string; status?: string } = {},
): string {
	const label = ` ${theme.fg("accent", "◆")} ${theme.fg("muted", "agent")}`;
	const separator = " · ";
	const arrow = " → ";
	const participantWidth = width - visibleWidth(label) - separator.length - arrow.length;
	if (participantWidth < 2) return truncateToWidth(`${label}${theme.fg("dim", `${separator}${sender}${arrow}${receiver}`)}`, width, "…");
	const receiverWidth = Math.min(visibleWidth(receiver), Math.max(Math.floor(participantWidth / 2), participantWidth - visibleWidth(sender)));
	const from = truncateToWidth(sender, participantWidth - receiverWidth, "…");
	const to = truncateToWidth(receiver, receiverWidth, "…");
	const route = `${from}${arrow}${to}`;
	const prefix = `${label}${theme.fg("dim", `${separator}${route}`)}`;
	const prefixWidth = visibleWidth(prefix);
	const statusText = status && prefixWidth + separator.length + visibleWidth(status) <= width ? `${separator}${status}` : "";
	const previewText = preview && prefixWidth + visibleWidth(statusText) + separator.length + 1 < width ? `${separator}${preview}` : "";
	return truncateToWidth(`${prefix}${theme.fg("dim", `${statusText}${previewText}`)}`, width, "…");
}
