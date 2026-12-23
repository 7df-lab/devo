import { beforeEach, describe, expect, mock, test } from "bun:test"

const invalidateConfigOptionCaches = mock(() => undefined)
const cancelQueries = mock(async (_filters: { queryKey: string[] }) => undefined)
const invalidateQueries = mock(async (_filters: { queryKey?: readonly unknown[] }) => undefined)

mock.module("../services/connection-manager", () => ({
	invalidateConfigOptionCaches,
}))

mock.module("./query-client", () => ({
	queryClient: { cancelQueries, invalidateQueries },
}))

const { invalidateProviderDependentQueries } = await import("./invalidate-provider-queries")

describe("invalidateProviderDependentQueries", () => {
	beforeEach(() => {
		invalidateConfigOptionCaches.mockClear()
		cancelQueries.mockClear()
		invalidateQueries.mockClear()
	})

	test("clears SDK config caches and composer provider queries", () => {
		invalidateProviderDependentQueries()

		expect(invalidateConfigOptionCaches).toHaveBeenCalledTimes(1)
		expect(cancelQueries.mock.calls.map(([{ queryKey }]) => queryKey)).toEqual([
			["providerCatalog"], ["modelDirectory"], ["providers"],
		])
		const keys = invalidateQueries.mock.calls.map((call) => call[0]?.queryKey)
		expect(keys).toContainEqual(["modelDirectory"])
		expect(keys).toContainEqual(["providerCatalog"])
		expect(keys).toContainEqual(["allProviders"])
		expect(keys).toContainEqual(["connectedProviders"])
		expect(keys).toContainEqual(["providers"])
		expect(keys).toContainEqual(["config"])
	})
})
