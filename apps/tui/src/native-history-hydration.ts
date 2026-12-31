import { textHydrationState } from "./native-to-pi/stream-hydration-state.js";
import type { StreamState } from "./native-to-pi/events.js";
/** Stable Native item identities shared by history replay and live notification projection. */
export function completedItemRevisions(items: unknown[]): Record<string, number> {
  const revisions: Record<string, number> = Object.create(null);
  for (const value of items) {
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    if (typeof item.id !== "string") continue;
    if (!["completed", "failed", "interrupted", "lost"].includes(String(item.state))) continue;
    if (typeof item.revision !== "number" || !Number.isSafeInteger(item.revision)) continue;
    revisions[item.id] = Math.max(revisions[item.id] ?? 0, item.revision);
  }
  return revisions;
}

export function notificationItemIdentity(method: string, params: unknown): { id: string; revision?: number; turnId?: string } | undefined {
  if (!method.startsWith("item/") || !params || typeof params !== "object") return undefined;
  const payload = params as Record<string, unknown>;
  const item = payload.item as Record<string, unknown> | undefined;
  const id = item?.id ?? payload.itemId ?? payload.item_id;
  if (typeof id !== "string" || !id) return undefined;
  const revision = item?.revision;
  const turnId = item?.turnId ?? payload.turnId;
  return { id, ...(typeof revision === "number" ? { revision } : {}), ...(typeof turnId === "string" ? { turnId } : {}) };
}

/** Keep the active text/thinking item out of finalized history so it owns one streaming row. */
export function runningAssistantItems(items: unknown[]): Array<Record<string, unknown>> {
  return items.filter((value): value is Record<string, unknown> => {
    if (!value || typeof value !== "object") return false;
    const envelope = value as Record<string, unknown>;
    const item = envelope.item as Record<string, unknown> | undefined;
    return (envelope.state === "running" || envelope.state === "waiting") &&
      (item?.type === "assistantMessage" || item?.type === "reasoning");
  });
}

/** Fold page overlap by stable identity; use canonical sequence only when every item supplies it. */
export function normalizeHistoryItems(items: unknown[]): unknown[] {
  const byId = new Map<string, Record<string, unknown>>();
  const order: Array<string | unknown> = [];
  for (const value of items) {
    const item = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
    if (!item || typeof item.id !== "string") { order.push(value); continue; }
    const previous = byId.get(item.id);
    if (!previous) order.push(item.id);
    if (!previous || Number(item.revision ?? 0) >= Number(previous.revision ?? 0)) byId.set(item.id, item);
  }
  const result = order.map(value => typeof value === "string" && byId.has(value) ? byId.get(value) : value);
  if (result.every(value => value && typeof value === "object" && Number.isSafeInteger((value as Record<string, unknown>).seq))) {
    result.sort((a, b) => Number((a as Record<string, unknown>).seq) - Number((b as Record<string, unknown>).seq));
  }
  return result;
}

/** Native deltas apply to the birth item (baseRevision=1), not to persisted deltas. */
export function hydrateRunningText(state: StreamState, running: Array<Record<string, unknown>>): Record<string, { kind: "text" | "thinking"; prefix: string }> {
  const prefixes: Record<string, { kind: "text" | "thinking"; prefix: string }> = Object.create(null);
  for (const envelope of running) {
    const id = String(envelope.id);
    const item = envelope.item as Record<string, unknown>;
    const kind = item.type === "reasoning" ? "thinking" : "text";
    const prefix = String(item.text ?? "");
    prefixes[id] = { kind, prefix };
    if (textHydrationState(state).baseKnown.has(id) || textHydrationState(state).completed.has(id)) continue;
    const accumulator = kind === "text" ? state.assistantTextByItem : state.reasoningTextByItem;
    accumulator.set(id, prefix + (accumulator.get(id) ?? ""));
    textHydrationState(state).baseKnown.add(id);
    if (kind === "text") state.openAssistantItem = id;
    else state.openReasoningItem = id;
    state.imAssistantStreamOpen = true;
  }
  return prefixes;
}

export interface TextRecoverySnapshot {
  item: Record<string, unknown>;
  accumulated?: Array<{ channel: string; nextChunkIndex: number }>;
}

/** Live delivery starts before subscription/create returns. Reconcile only the
 * chunks straddling that response, using the server's per-item cursor. */
export class SubscriptionTextRecovery {
  private pending?: Array<{ id: string; index: number; text: string }> = [];
  private readonly covered = new Map<string, number>();

  covers(delta: Record<string, unknown>): boolean {
    const { itemId, chunkIndex } = delta;
    if (typeof itemId !== "string" || typeof chunkIndex !== "number") return false;
    this.pending?.push({ id: itemId, index: chunkIndex, text: String(delta.delta ?? "") });
    return chunkIndex < (this.covered.get(itemId) ?? 0);
  }

  reconcile(state: StreamState, snapshots: TextRecoverySnapshot[], running: Record<string, unknown>[]): void {
    const pending = this.pending ?? [];
    this.pending = undefined;
    const hydration = textHydrationState(state);
    for (const snapshot of snapshots) {
      const envelope = snapshot.item;
      if (!running.includes(envelope)) continue;
      const id = String(envelope.id);
      if (hydration.completed.has(id)) continue;
      const item = envelope.item as Record<string, unknown>;
      const cursor = snapshot.accumulated?.find(channel => channel.channel === item.type)?.nextChunkIndex;
      if (cursor === undefined || !Number.isSafeInteger(cursor) || cursor < 0) continue;
      this.covered.set(id, cursor);
      const accumulator = item.type === "reasoning" ? state.reasoningTextByItem : state.assistantTextByItem;
      // Replace only the prefix shared by the snapshot and pre-response deltas.
      const suffix = pending.filter(chunk => chunk.id === id && chunk.index >= cursor).map(chunk => chunk.text).join("");
      accumulator.set(id, suffix);
      hydration.baseKnown.delete(id);
    }
    hydrateRunningText(state, running);
  }
}
