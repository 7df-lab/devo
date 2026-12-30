import { describe, expect, test } from "bun:test"
import { createStore } from "jotai"
import type { NativeItemEnvelope } from "@devo-ai/sdk/v2/client"
import { groupIntoTurns, mergeSessionItems } from "./derived/session-chat"
import { itemsFamily, setItemsAtom, upsertItemAtom } from "./messages"

function userItem(id: string, turnId: string, seq: number, createdAt: string): NativeItemEnvelope {
	return {
		id,
		sessionId: "s1",
		turnId,
		seq,
		revision: 1,
		createdAt,
		updatedAt: createdAt,
		state: "completed",
		item: { type: "userMessage", content: [{ type: "text", text: "hi" }], entry: "turnStart" },
	}
}

function assistantItem(id: string, turnId: string, seq: number, createdAt: string): NativeItemEnvelope {
	return {
		id,
		sessionId: "s1",
		turnId,
		seq,
		revision: 1,
		createdAt,
		updatedAt: createdAt,
		state: "completed",
		item: { type: "assistantMessage", text: "hello" },
	}
}

describe("Native item ordering", () => {
	for (const canonicalFirst of [true, false]) {
		test(`reconciles user messages when canonical arrives ${canonicalFirst ? "first" : "last"}`, () => {
			const store = createStore()
			const canonical = userItem("u1", "t1", 1, "2026-01-01T00:00:01.000Z")
			const optimistic = userItem("optimistic-1", "t1", Number.MAX_SAFE_INTEGER, "2026-01-01T00:00:02.000Z")
			for (const item of canonicalFirst ? [canonical, optimistic] : [optimistic, canonical]) {
				store.set(upsertItemAtom, item)
			}
			expect(store.get(itemsFamily("s1"))).toEqual([canonical])
		})
	}

	for (const steerFirst of [true, false]) {
		test(`same-turn steering arriving ${steerFirst ? "before" : "after"} the start reply cannot settle its optimistic prompt`, () => {
			const store = createStore()
			const optimistic = userItem("optimistic-1", "t1", Number.MAX_SAFE_INTEGER, "2026-01-01T00:00:01.000Z")
			const steer = userItem("item-2", "t1", 2, "2026-01-01T00:00:02.000Z")
			steer.item.entry = "steer"
			for (const item of steerFirst ? [steer, optimistic] : [optimistic, steer]) {
				store.set(upsertItemAtom, item)
			}
			expect(store.get(itemsFamily("s1")).map(item => item.id).sort()).toEqual(["item-2", "optimistic-1"])
			const start = userItem("item-1", "t1", 1, "2026-01-01T00:00:01.000Z")
			store.set(upsertItemAtom, start)
			expect(store.get(itemsFamily("s1"))).toEqual([start, steer])
		})
	}

	test("a history refresh reconciles the canonical prompt without hiding same-turn steering", () => {
		const store = createStore()
		const optimistic = userItem("optimistic-1", "t1", Number.MAX_SAFE_INTEGER, "2026-01-01T00:00:01.000Z")
		const start = userItem("item-1", "t1", 1, "2026-01-01T00:00:01.000Z")
		start.item.entry = "queue"
		const steer = userItem("item-2", "t1", 2, "2026-01-01T00:00:02.000Z")
		steer.item.entry = "steer"
		store.set(upsertItemAtom, optimistic)
		store.set(setItemsAtom, { sessionId: "s1", items: [start, steer] })
		expect(store.get(itemsFamily("s1"))).toEqual([start, steer])
	})

	test("keeps identical prompts in distinct turns", () => {
		const store = createStore()
		const canonical = userItem("u1", "t1", 1, "2026-01-01T00:00:01.000Z")
		const optimistic = userItem("optimistic-2", "t2", Number.MAX_SAFE_INTEGER, "2026-01-01T00:00:02.000Z")
		store.set(upsertItemAtom, canonical)
		store.set(upsertItemAtom, optimistic)
		expect(store.get(itemsFamily("s1"))).toEqual([canonical, optimistic])
	})

	test("keeps assistant replies after optimistic user messages by seq", () => {
		const store = createStore()
		const user = userItem("optimistic-2000", "", 1, "2026-01-01T00:00:02.000Z")
		const assistant = assistantItem("a1", "turn-1", 2, "2026-01-01T00:00:02.100Z")

		store.set(upsertItemAtom, user)
		store.set(upsertItemAtom, assistant)

		const items = store.get(itemsFamily("s1"))
		const entries = mergeSessionItems(items)

		expect(items.map((item) => item.id)).toEqual([user.id, assistant.id])
		expect(groupIntoTurns(entries, [])).toEqual([
			{
				id: user.id,
				turnId: undefined,
				userMessage: { info: user },
				assistantMessages: [{ info: assistant }],
			},
		])
	})

	test("propagates protocol turn ids onto chat turns", () => {
		const user = userItem("u1", "protocol-turn-1", 1, "2026-01-01T00:00:01.000Z")
		const assistant = assistantItem("a1", "protocol-turn-1", 2, "2026-01-01T00:00:02.000Z")
		const turns = groupIntoTurns([{ info: user }, { info: assistant }], [])

		expect(turns).toEqual([
			{
				id: "u1",
				turnId: "protocol-turn-1",
				userMessage: { info: user },
				assistantMessages: [{ info: assistant }],
			},
		])
	})

	test("hydrates session items without a Part dual", () => {
		const store = createStore()
		const first = userItem("m1", "t1", 1, "2026-01-01T00:00:01.000Z")
		store.set(setItemsAtom, { sessionId: "s1", items: [first] })
		expect(store.get(itemsFamily("s1"))).toEqual([first])
	})

	for (const coldReplay of [false, true]) {
		test(`keeps steering messages after completion (${coldReplay ? "cold replay" : "live events"})`, () => {
			const store = createStore()
			const user = userItem("u1", "t1", 1, "2026-01-01T00:00:01.000Z")
			const before = assistantItem("a1", "t1", 2, "2026-01-01T00:00:02.000Z")
			const steer = {
				...userItem("steer-1", "t1", 3, "2026-01-01T00:00:03.000Z"),
				item: {
					type: "userMessage",
					entry: "steer",
					content: [{ type: "text", text: "Keep this steering message visible." }],
				},
			}
			const after = assistantItem("a2", "t1", 4, "2026-01-01T00:00:04.000Z")
			const items = [user, before, steer, after]
			if (coldReplay) {
				store.set(setItemsAtom, { sessionId: "s1", items: [...items].reverse() })
			} else {
				for (const item of items) store.set(upsertItemAtom, item)
			}
			const turns = groupIntoTurns(mergeSessionItems(store.get(itemsFamily("s1"))), [])
			expect(turns).toEqual([
				{ id: user.id, turnId: "t1", userMessage: { info: user }, assistantMessages: [{ info: before }] },
				{ id: steer.id, turnId: "t1", userMessage: { info: steer }, assistantMessages: [{ info: after }] },
			])
			expect(groupIntoTurns(mergeSessionItems(store.get(itemsFamily("s1"))), turns)).toEqual(turns)
		})
	}

	test("keeps explicitly loaded earlier history during live updates", () => {
		const store = createStore()
		const history = Array.from({ length: 240 }, (_, index) =>
			assistantItem(`item-${index}`, `turn-${index}`, index + 1, "2026-01-01T00:00:00.000Z"),
		)
		store.set(setItemsAtom, { sessionId: "s1", items: history })
		store.set(upsertItemAtom, { ...history[239], revision: 2 })
		store.set(upsertItemAtom, assistantItem("new-item", "new-turn", 241, "2026-01-01T00:01:00.000Z"))

		const items = store.get(itemsFamily("s1"))
		expect(items).toHaveLength(241)
		expect(items[0]?.id).toBe("item-0")
		expect(items.at(-1)?.id).toBe("new-item")
	})

	test("groups turns once and skips orphan assistant items before a user message", () => {
		const orphan = assistantItem("orphan", "t0", 1, "2026-01-01T00:00:01.000Z")
		const firstUser = userItem("u1", "t1", 2, "2026-01-01T00:00:02.000Z")
		const firstAssistant = assistantItem("a1", "t1", 3, "2026-01-01T00:00:03.000Z")
		const turns = groupIntoTurns(
			[{ info: orphan }, { info: firstUser }, { info: firstAssistant }],
			[],
		)
		expect(turns).toEqual([
			{
				id: "u1",
				turnId: "t1",
				userMessage: { info: firstUser },
				assistantMessages: [{ info: firstAssistant }],
			},
		])
	})
})

for (const source of ["agent", "backgroundTask", "schedule"]) {
	test(`${source} origin survives live and replay without replacing human input`, () => {
		const origin = { eventId: "event-1", source, sender: "worker-1", delivery: "followUp" }
		const host = userItem("host-1", "turn-host", 2, "2026-11-09T00:00:00Z")
		host.item = { ...host.item, origin }
		const human = userItem("optimistic-human", "", 1, "2026-11-09T00:00:00Z")
		const live = createStore()
		live.set(upsertItemAtom, human)
		live.set(upsertItemAtom, host)
		const replay = createStore()
		replay.set(setItemsAtom, { sessionId: "s1", items: [human, host] })
		const project = (store: ReturnType<typeof createStore>) => groupIntoTurns(mergeSessionItems(store.get(itemsFamily("s1"))), [])
		expect(project(live)).toEqual(project(replay))
		expect(project(live).map(turn => turn.userMessage.info)).toEqual([human, host])
	})
}

import { latestEditableUserTurnIndex } from "./derived/session-chat"

test("only the latest input boundary may be edited and host boundaries block older humans", () => {
	const human = userItem("human", "turn-1", 1, "2026-11-09T00:00:00Z")
	const host = userItem("host", "turn-2", 2, "2026-11-09T00:00:01Z")
	host.item.origin = { source: "agent", eventId: "e", sender: "worker", delivery: "followUp" }
	const steer = userItem("steer", "turn-2", 3, "2026-11-09T00:00:02Z")
	steer.item.entry = "steer"
	const laterHuman = userItem("later-human", "turn-3", 4, "2026-11-09T00:00:03Z")
	const editable = (items: NativeItemEnvelope[]) => latestEditableUserTurnIndex(groupIntoTurns(mergeSessionItems(items), []))
	expect(editable([human])).toBe(0)
	expect(editable([human, steer])).toBe(0)
	expect(editable([human, host])).toBe(-1)
	expect(editable([human, host, steer])).toBe(-1)
	expect(editable([host])).toBe(-1)
	expect(editable([human, host, laterHuman])).toBe(2)
	const synthetic = { ...host, item: { type: "plan" } }
	const mixedTurns = groupIntoTurns(mergeSessionItems([human, host]), [])
	expect(latestEditableUserTurnIndex([...mixedTurns, { id: "plan", userMessage: { info: synthetic }, assistantMessages: [] }])).toBe(-1)
})
