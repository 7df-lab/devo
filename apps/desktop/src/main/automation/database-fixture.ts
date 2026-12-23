import { createClient } from "@libsql/client"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** File-backed fixture for Bun tests that exercise the production SQLite migrations. */
export async function createAutomationTestDatabase() {
	const dir = await mkdtemp(join(tmpdir(), "devo-automation-"))
	const client = createClient({ url: `file:${join(dir, "test.db")}` })
	return {
		client,
		async dispose() {
			client.close()
			for (let attempt = 0; ; attempt++) {
				try {
					await rm(dir, { recursive: true })
					return
				} catch (error) {
					// Native libSQL statements may hold the file until Bun runs their finalizers.
					if (
						process.platform !== "win32" ||
						(error as NodeJS.ErrnoException).code !== "EBUSY" ||
						attempt >= 5
					) {
						throw error
					}
					Bun.gc(true)
					await Bun.sleep(20 * (attempt + 1))
				}
			}
		},
	}
}
