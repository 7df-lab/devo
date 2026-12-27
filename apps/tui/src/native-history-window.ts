import type { AgentConnectionHistoryWindow } from "@earendil-works/pi-coding-agent/agent-connection";
import { completedItemRevisions, normalizeHistoryItems, runningAssistantItems } from "./native-history-hydration.js";
import { applyInterruptedTurnsToAgentMessages } from "./native-to-pi/interrupted-history.js";
import { applyFailedTurnsToAgentMessages, nativeItemsToAgentMessages } from "./native-to-pi/messages.js";
import type { StdioJsonRpc } from "./stdio-jsonrpc.js";

interface HistoryPage {
  data: unknown[];
  nextCursor?: string | null;
}

/** Read the recent transcript once, then extend it in chronological order on demand. */
export async function readHistoryWindow(
  rpc: Pick<StdioJsonRpc, "request">,
  sessionId: string,
  isCurrent: () => boolean,
) {
  const request = async (method: string, cursor: string): Promise<HistoryPage> => {
    const page = await rpc.request(method, { sessionId, cursor, limit: 50 }) as HistoryPage;
    if (!Array.isArray(page?.data) || (page.nextCursor && page.nextCursor === cursor)) {
      throw new Error(`Invalid history page from ${method}`);
    }
    return page;
  };
  const tail = await request("session/items/list", "tail");
  let items = normalizeHistoryItems(tail.data);
  let itemCursor = tail.nextCursor;
  let turnCursor: string | null | undefined = "tail";
  let turns: unknown[] = [];
  let complete = false;
  try {
    const page = await request("session/turns/list", turnCursor);
    turns = page.data;
    turnCursor = page.nextCursor;
    complete = true;
  } catch {
    // Preserve available chat text even if turn status is temporarily unavailable.
  }

  function visibleTurns(all: unknown[], loaded: unknown[], moreItems: boolean): unknown[] {
    if (!moreItems) return all;
    // A page of turns can cover far more than one item page. Failure markers
    // belong alongside their messages, not at the head of every recent page.
    const ids = new Set(loaded.map(value => (value as { turnId?: string })?.turnId).filter(Boolean));
    if (!ids.size) return all;
    const first = all.findIndex(value => ids.has((value as { id?: string })?.id));
    return first < 0 ? [] : all.slice(first);
  }

  let loading: Promise<AgentConnectionHistoryWindow | undefined> | undefined;
  async function expand(): Promise<AgentConnectionHistoryWindow | undefined> {
    if (!isCurrent()) return;
    const older = itemCursor ? await request("session/items/list", itemCursor) : undefined;
    if (!isCurrent()) return;
    const merged = normalizeHistoryItems([...(older?.data ?? []), ...items]);
    const statuses = turnCursor ? await request("session/turns/list", turnCursor) : undefined;
    if (!isCurrent()) return;
    const allTurns = [...(statuses?.data ?? []), ...turns];
    const scoped = visibleTurns(allTurns, merged, !!older?.nextCursor);
    // Reproject the joined window so a call and its result split by a page
    // boundary replace the orphan placeholder with one real tool row.
    const running = new Set<unknown>(runningAssistantItems(merged));
    const messages = nativeItemsToAgentMessages(merged.filter(value => !running.has(value)));
    const transcript = applyFailedTurnsToAgentMessages(applyInterruptedTurnsToAgentMessages(messages, scoped), scoped);
    items = merged;
    itemCursor = older?.nextCursor;
    turns = allTurns;
    turnCursor = statuses?.nextCursor;
    return {
      messages: transcript as never,
      completedItemRevisions: completedItemRevisions(items),
      transcriptTurns: transcriptTurnStates(scoped),
      loadOlderHistory: itemCursor || turnCursor ? loadOlderHistory : undefined,
    };
  }
  function loadOlderHistory() {
    return loading ??= expand().finally(() => { loading = undefined; });
  }
  return {
    items,
    turns: visibleTurns(turns, items, !!itemCursor),
    complete,
    loadOlderHistory: itemCursor || turnCursor ? loadOlderHistory : undefined,
  };
}

export function transcriptTurnStates(turns: unknown[]): Record<string, "started" | "terminal"> {
  return Object.fromEntries(turns.flatMap(raw => {
    const turn = raw as { id?: string; status?: string };
    if (!turn.id) return [];
    const terminal = ["completed", "failed", "interrupted", "cancelled"].includes(String(turn.status).toLowerCase());
    return [[turn.id, terminal ? "terminal" as const : "started" as const]];
  }));
}
