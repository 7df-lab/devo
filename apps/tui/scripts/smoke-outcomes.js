/** Observable Native outcomes, independent of model reply wording. */
export function rpcSucceeded(records, method, matches = () => true) {
  const requests = new Set(records.filter((r) => r.direction === "tui-to-server" && r.method === method && matches(r.payload?.params)).map((r) => r.id));
  return records.some((r) => r.direction === "server-to-tui" && r.kind === "response"
    && requests.has(r.id) && r.payload?.result != null && !r.payload?.error);
}

// A fresh launch binds the Native connection but leaves the editor as a
// draft until the user requests a session or submits work.
export function draftReady(records, text) {
  return rpcSucceeded(records, "initialize")
    && rpcSucceeded(records, "subscription/create", params => params?.selectors?.some(s => s.kind === "sessionsByCwd"))
    && !records.some(event => event.direction === "tui-to-server"
      && ["session/new", "session/import", "session/resume"].includes(event.method))
    && /subagents/i.test(text) && /scheduled/i.test(text) && /shells/i.test(text);
}

export function turnOutcome(records, status) {
  const started = new Set(records.filter((r) => r.method === "turn/started").map((r) => r.payload?.params?.turn?.id));
  return records.some((r) => {
    const turn = r.payload?.params?.turn;
    if (r.method !== "turn/completed" || !turn?.id || !started.has(turn.id) || turn.status !== status) return false;
    const items = records.filter((event) => event.method === "item/completed"
      && event.payload?.params?.item?.turnId === turn.id).map((event) => event.payload.params.item.item);
    return items.some((item) => item?.type === "userMessage") && (status === "interrupted"
      || items.some((item) => item?.type === "assistantMessage" && item.text?.trim()
        || item?.type === "toolResult"));
  });
}

export function scheduledDelivered(records, marker) {
  return records.some((record) => {
    const item = record.payload?.params?.item?.item;
    return record.method === "item/completed" && item?.type === "userMessage"
      && item.origin?.source === "schedule"
      && item.content?.some((block) => block.type === "text" && block.text?.includes(marker));
  });
}
