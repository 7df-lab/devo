import { stripVTControlCharacters } from "node:util";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	type TableCellSelectionRegion,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	type CompactionSummaryMessage,
	type CustomMessage,
	NATIVE_AGENT_MESSAGE_CUSTOM_TYPE,
	NATIVE_REFINEMENT_CUSTOM_TYPE,
	NATIVE_SHELL_COMPLETION_CUSTOM_TYPE,
} from "../../../core/messages.js";
import { getMarkdownTheme, theme } from "../theme/theme.js";
import { type AgentRoute, agentMessagePreview, formatAgentRouteHeading } from "./agent-route-heading.js";

const MARKERS = {
	success: "✓",
	error: "✗",
	warning: "!",
	refinementHeader: "◆",
} as const;

const DETAIL_PREFIX = "  ╰─ ";

class TranscriptDetails extends Container {
	private inset = 0;
	outerWidth = 0;

	override render(width: number): string[] {
		this.outerWidth = width;
		this.inset = Math.min(DETAIL_PREFIX.length, Math.max(0, width - 1));
		const indent = " ".repeat(this.inset);
		const lines = super.render(Math.max(1, width - this.inset));
		const firstContentLine = lines.findIndex((line) => stripVTControlCharacters(line).trim());
		return lines.map((line, index) => {
			const prefix = index === firstContentLine && this.inset === DETAIL_PREFIX.length
				? theme.fg("dim", DETAIL_PREFIX) : indent;
			return truncateToWidth(`${prefix}${line}`, width, "");
		});
	}

	override getSelectionRegions(): ReadonlyArray<TableCellSelectionRegion> {
		return super.getSelectionRegions().map((region) => ({
			...region,
			col: region.col + this.inset,
			tableLeft: region.tableLeft + this.inset,
			tableRight: region.tableRight + this.inset,
		}));
	}
}

type TranscriptHeading =
	| { tone: keyof typeof MARKERS; label: string; metadata: string }
	| { route: AgentRoute; preview: string };

/** A stable transcript heading with an optional indented body. */
export class CompactTranscriptCell extends Container {
	private readonly body = new TranscriptDetails();
	private expanded = false;

	constructor(heading: TranscriptHeading, details: Component[]) {
		super();
		this.addChild({
			render(width: number): string[] {
				if ("route" in heading) return [formatAgentRouteHeading(width, heading.route, { preview: heading.preview })];
				const { tone, label, metadata } = heading;
				const title = `${theme.fg(tone, MARKERS[tone])} ${theme.fg("muted", label)}`;
				return [truncateToWidth(` ${title}${theme.fg("dim", ` · ${metadata}`)}`, width, "…")];
			},
			invalidate() {},
		});
		const metadata = "route" in heading ? `${heading.route.sender} → ${heading.route.receiver}` : heading.metadata;
		const headingWidth = "route" in heading
			? visibleWidth(` ◆ agent · ${metadata}`) : visibleWidth(` ${MARKERS[heading.tone]} ${heading.label} · ${metadata}`);
		const fullMetadata = new Text(metadata, 0, 0);
		this.body.addChild({
			// Repeat metadata only when the heading could not show it all.
			render: (width) => headingWidth > this.body.outerWidth ? fullMetadata.render(width) : [],
			invalidate: () => fullMetadata.invalidate(),
		});
		for (const detail of details) this.body.addChild(detail);
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		if (expanded) this.addChild(this.body);
		else this.removeChild(this.body);
	}
}

export function createNativeHostNotificationCell(
	message: CustomMessage,
	markdownTheme = getMarkdownTheme(),
	agentLabel?: string,
): CompactTranscriptCell | undefined {
	if (
		message.customType !== NATIVE_AGENT_MESSAGE_CUSTOM_TYPE &&
		message.customType !== NATIVE_SHELL_COMPLETION_CUSTOM_TYPE &&
		message.customType !== NATIVE_REFINEMENT_CUSTOM_TYPE
	) {
		return undefined;
	}
	if (!message.details || typeof message.details !== "object" || !("hostCell" in message.details)) return undefined;
	const display = message.details.hostCell;
	if (!display || typeof display !== "object" || !("kind" in display)) return undefined;
	const content = message.content;
	if (message.customType === NATIVE_REFINEMENT_CUSTOM_TYPE) {
		if (display.kind !== "refine" || !("outcome" in display) ||
			(display.outcome !== "applied" && display.outcome !== "not-applied") ||
			!("changes" in display) || !Array.isArray(display.changes) || typeof content !== "string") return undefined;
		const failed = display.outcome === "not-applied";
		const changes = display.changes.filter((change): change is string => typeof change === "string");
		const count = changes.length;
		const metadata = failed ? "Not applied" : count === 0 ? "No changes needed" : `${count} change${count === 1 ? "" : "s"} applied`;
		const details: Component[] = [new Text(content, 0, 0)];
		if (count > 0) details.push(new Text(changes.join("\n"), 0, 0));
		if ("refinementId" in display && typeof display.refinementId === "string" && display.refinementId) {
			details.push(new Text(`Refinement ${display.refinementId}`, 0, 0));
		}
		return new CompactTranscriptCell({ tone: failed ? "error" : "refinementHeader", label: "refine", metadata }, details);
	}
	if (message.customType === NATIVE_SHELL_COMPLETION_CUSTOM_TYPE) {
		if (display.kind !== "shell" || !("summary" in display) || typeof display.summary !== "string" ||
			!("outcome" in display) || (display.outcome !== "success" && display.outcome !== "error" && display.outcome !== "warning") ||
			typeof content !== "string") return undefined;
		return new CompactTranscriptCell({ tone: display.outcome, label: "shell", metadata: display.summary }, [new Text(content, 0, 0)]);
	}
	if (display.kind !== "agent") return undefined;
	const sender = "sender" in display && typeof display.sender === "string" ? display.sender : undefined;
	const text = typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
	const route = { sender: sender ?? "unknown agent", receiver: agentLabel ?? "this agent" };
	return new CompactTranscriptCell({ route, preview: agentMessagePreview(text) }, [
		new Markdown(text, 0, 0, markdownTheme, { color: (line) => theme.fg("customMessageText", line) }, {
			preserveSourceSpacing: true,
		}),
	]);
}

export function createCompactionSummaryCell(
	message: CompactionSummaryMessage,
	markdownTheme: MarkdownTheme = getMarkdownTheme(),
): CompactTranscriptCell {
	const before = message.tokensBeforeMeasured === false ? "unknown" : message.tokensBefore.toLocaleString();
	const after = message.tokensAfter?.toLocaleString();
	const tokens = after === undefined ? `${before} tokens before` : `${before} → ${after} tokens`;
	const summary = message.summary.trim() ? message.summary : "No summary was recorded for this compaction.";
	const details: Component[] = [new Markdown(summary, 0, 0, markdownTheme, { color: (line) => theme.fg("refinementSummary", line) })];
	if (message.customInstructions) {
		details.push(new Text(theme.fg("dim", `Compaction summary · focus: ${message.customInstructions}`), 0, 0));
	}
	return new CompactTranscriptCell({ tone: "success", label: "compaction", metadata: tokens }, details);
}
