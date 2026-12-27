import { stripVTControlCharacters } from "node:util";
import { type Component, Container, type TableCellSelectionRegion } from "@earendil-works/pi-tui";
import { AssistantMessageComponent } from "./assistant-message.js";
import { CustomMessageComponent } from "./custom-message.js";
import { SlashCommandMessageComponent } from "./slash-command-message.js";
import { SlashCommandResultMessageComponent } from "./slash-command-result-message.js";
import { UserMessageComponent } from "./user-message.js";

const BACKGROUND_COLOR = /\x1b\[(?:4[0-7]|10[0-7])m|\x1b\[48;/;

function isBlankSeparator(line: string): boolean {
	// Colored padding belongs to the message bubble, not the space outside it.
	return !BACKGROUND_COLOR.test(line) && stripVTControlCharacters(line).trim() === "";
}

function isMessageCell(component: Component): boolean {
	if (component instanceof AssistantMessageComponent) return component.getSpacingContent() === "visible";
	return (
		component instanceof UserMessageComponent ||
		component instanceof SlashCommandMessageComponent ||
		component instanceof SlashCommandResultMessageComponent ||
		component instanceof CustomMessageComponent
	);
}

/** Adds a missing separator after message cells, without changing the spacing of activity-only cells. */
export class ConversationContainer extends Container {
	private renderedSelectionRegions: TableCellSelectionRegion[] = [];

	override addChild(component: Component): void {
		super.addChild(component);
		this.renderedSelectionRegions = [];
	}

	override removeChild(component: Component): void {
		super.removeChild(component);
		this.renderedSelectionRegions = [];
	}

	override clear(): void {
		super.clear();
		this.renderedSelectionRegions = [];
	}

	override invalidate(): void {
		super.invalidate();
		this.renderedSelectionRegions = [];
	}

	override render(width: number): string[] {
		const lines: string[] = [];
		const selectionRegions: TableCellSelectionRegion[] = [];
		let needsSeparator = false;
		for (const child of this.children) {
			const childLines = child.render(width);
			// Hidden thinking or attached tool activity can render no rows. Look
			// past those children to reuse the next visible child's leading space.
			if (childLines.length === 0) continue;
			if (needsSeparator && !isBlankSeparator(childLines[0]!)) lines.push("");

			const lineOffset = lines.length;
			for (const region of child.getSelectionRegions?.() ?? []) {
				selectionRegions.push({
					...region,
					line: region.line + lineOffset,
					tableTop: region.tableTop + lineOffset,
					tableBottom: region.tableBottom + lineOffset,
				});
			}
			for (const line of childLines) lines.push(line);
			needsSeparator = isMessageCell(child) && !isBlankSeparator(childLines.at(-1)!);
		}
		if (needsSeparator) lines.push("");
		this.renderedSelectionRegions = selectionRegions;
		return lines;
	}

	override getSelectionRegions(): ReadonlyArray<TableCellSelectionRegion> {
		return this.renderedSelectionRegions;
	}
}
