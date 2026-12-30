import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ComposerStatusStack, type ComposerQueueItem } from "./composer-status-stack"

function render(item: Partial<ComposerQueueItem>) {
	return renderToStaticMarkup(<ComposerStatusStack
		queueItems={[{ id: "queue-1", text: "queued text", status: "queued", ...item }]}
		onEditQueueItem={async () => true}
		onRemoveQueueItem={() => {}}
		onSteerQueueItem={() => {}}
	/>)
}

describe("composer queue row", () => {
	test("announces action errors while keeping queued actions available for retry", () => {
		const html = render({ error: "Connection unavailable" })
		expect(html).toContain('role="alert"')
		expect(html).toContain("Connection unavailable")
		expect(html).not.toContain('disabled=""')
	})

	test("prevents text editing from dropping skills or other non-text context", () => {
		const html = render({ canEdit: false })
		const editButton = html.match(/<button[^>]*aria-label="Edit queued message"[^>]*>/)?.[0]
		expect(editButton).toContain('disabled=""')
	})

	test("FIFO rows permit delivery changes without supporting drag reorder", () => {
		const html = renderToStaticMarkup(<ComposerStatusStack
			queueItems={[
				{ id: "held", text: "held", status: "queued", recoveryRequired: true },
				{ id: "normal", text: "normal", status: "queued" },
			]}
			onSteerQueueItem={() => {}}
		/>)
		expect(html).not.toContain('draggable="true"')
		expect(html).toContain(">Steer</button>")
	})

	test("held input warns about prior effects and cannot be retried as ordinary work", () => {
		const html = render({ recoveryRequired: true })
		expect(html).toContain("Prior effects may have occurred")
		expect(html).not.toContain(">Retry</button>")
		expect(html).not.toContain(">Steer</button>")
		expect(html.match(/<button[^>]*aria-label="Edit queued message"[^>]*>/)?.[0]).toContain('disabled=""')
		expect(html.match(/<button[^>]*aria-label="Remove queued message"[^>]*>/)?.[0]).toContain('disabled=""')
	})

	test("locked commands cannot change delivery", () => {
		expect(render({ deliveryLocked: true })).not.toContain(">Steer</button>")
	})
})
