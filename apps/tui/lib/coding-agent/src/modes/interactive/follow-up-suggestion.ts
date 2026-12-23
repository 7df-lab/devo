import { nextPrompt } from "../../core/next-prompt.js";
import type { AgentConnectionEvent } from "../agent-connection/types.js";

type SessionEvent = Extract<AgentConnectionEvent, { type: "session_event" }>;

/** Tracks one live, user-initiated turn. History, host tasks and partial replies never offer drafts. */
export class FollowUpSuggestion {
	private active?: { id: string; edited: boolean; candidate?: string };
	private user?: { turnId: string; prompt: string };
	private offered?: string;

	constructor(private readonly canShow: () => boolean) {}

	get text(): string | undefined {
		return this.offered && this.canShow() ? this.offered : undefined;
	}

	dismiss(): void {
		this.offered = undefined;
	}

	reset(): void {
		this.active = undefined;
		this.user = undefined;
		this.dismiss();
	}

	observe({ event, sourceTurn, sourceItem }: SessionEvent): void {
		// Native can admit a user item before turn/started or steer into a running turn.
		if (event.type === "message_end" && event.message.role === "user" && sourceItem?.turnId) {
			this.dismiss();
			const content = event.message.content;
			const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
			this.user = text ? { turnId: sourceItem.turnId, prompt: text.trim().slice(0, 128) } : undefined;
			if (this.active) this.active.candidate = undefined;
			return;
		}
		if (event.type === "agent_start") {
			this.dismiss();
			if (this.user?.turnId !== sourceTurn?.id) this.user = undefined;
			this.active = sourceTurn ? { id: sourceTurn.id, edited: false } : undefined;
			return;
		}
		if ((event.type === "session_action_update" && event.actions.queuedCount > 0) ||
			(event.type === "session_lifecycle" && event.action === "turn_recovery" && event.recovery)) {
			this.reset();
			return;
		}
		const turn = this.active;
		if (!turn) return;
		if (event.type === "agent_end") {
			// A status update can precede the authoritative turn/completed notification.
			if (sourceTurn?.id !== turn.id || sourceTurn.finalStatus === undefined) return;
			this.active = undefined;
			if (sourceTurn.finalStatus === "completed" && turn.candidate && this.user?.prompt !== turn.candidate) {
				this.offered = turn.candidate;
			}
			if (this.user?.turnId === turn.id) this.user = undefined;
			return;
		}
		if (sourceItem?.turnId !== turn.id || this.user?.turnId !== turn.id) return;
		if (event.type === "tool_execution_end" && !event.isError && /^(?:edit|write|apply_patch)$/i.test(event.toolName)) {
			turn.edited = true;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			const message = event.message;
			const answer = message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
			turn.candidate = message.stopReason && message.stopReason !== "stop" ? undefined : nextPrompt(answer, turn.edited);
		}
	}
}
