import { invalidateConfigOptionCaches } from "../services/connection-manager"
import { queryClient } from "./query-client"

/**
 * After provider/model catalog mutations (connect, enable, upsert),
 * refresh both the Settings catalog and the composer ModelSelector data path
 * (`config.providers` → React Query `providers` / `config`).
 *
 * Query key prefixes match `queryKeys` in use-devo-data.ts.
 */
export async function invalidateProviderDependentQueries(): Promise<void> {
	invalidateConfigOptionCaches()
	// The picker can still be awaiting its first reads when refresh finishes.
	// Invalidation alone would reuse those pre-refresh requests.
	const pickerReads = ["providerCatalog", "modelDirectory", "providers"].map((key) => {
		const queryKey = [key]
		void queryClient.cancelQueries({ queryKey })
		return queryClient.invalidateQueries({ queryKey })
	})
	void queryClient.invalidateQueries({ queryKey: ["allProviders"] })
	void queryClient.invalidateQueries({ queryKey: ["connectedProviders"] })
	void queryClient.invalidateQueries({ queryKey: ["modelDefaults"] })
	void queryClient.invalidateQueries({ queryKey: ["config"] })
	// Keep the refresh pending until every active picker source has reloaded.
	await Promise.all(pickerReads)
}
