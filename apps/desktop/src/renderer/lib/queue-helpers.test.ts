import { describe, expect, test } from "bun:test"
import { queueEntryText, queueRenderPreview } from "./queue-helpers"

describe("queue helpers", () => {
	test("queueRenderPreview collapses whitespace", () => {
		expect(queueRenderPreview("one\ntwo\n\nthree")).toBe("one two three")
	})

	test("queued planning requests retain the skill even when the preview only has the task", () => {
		expect(queueEntryText({
			queueItemId: "q1",
			position: 1,
			preview: "Rewrite the config",
			input: [{ type: "text", text: "Rewrite the config" }, { type: "skill", name: "plan" }],
		})).toBe("/plan Rewrite the config")
	})

	test("the slash alias stays first when planning with another skill", () => {
		expect(queueEntryText({
			queueItemId: "q1",
			position: 1,
			preview: "Shortened preview",
			input: [
				{ type: "skill", name: "review" },
				{ type: "text", text: "Rewrite the config" },
				{ type: "skill", name: "plan" },
			],
		})).toBe("/plan $review Rewrite the config")
	})

	test("queueEntryText prefers input text parts", () => {
		expect(
			queueEntryText({
				queueItemId: "q1",
				position: 0,
				preview: "preview only",
				input: [{ type: "text", text: "full text" }],
			}),
		).toBe("full text")
	})
})
