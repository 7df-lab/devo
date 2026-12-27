type CatalogRpc = {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
};

/** Coalesce background checks and back off after failures; the server owns catalog TTLs. */
export class ModelCatalogRefresh {
  private pending: Promise<void> | undefined;
  private checkedAt: number | undefined;
  private failed = false;

  constructor(private readonly rpc: CatalogRpc, private readonly now = Date.now) {}

  get refreshFailed(): boolean {
    return this.failed;
  }

  refresh(force = false): Promise<void> {
    if (this.pending) return this.pending;
    if (!force && this.checkedAt !== undefined && this.now() - this.checkedAt < 60_000) return Promise.resolve();
    this.pending = this.update(force)
      .catch(() => {
        this.failed = true;
      })
      .finally(() => {
        this.checkedAt = this.now();
        this.pending = undefined;
      });
    return this.pending;
  }

  private async update(force: boolean): Promise<void> {
    const result = await this.rpc.request("model/catalog/refresh", {
      policy: force ? "force" : "ifStale",
    }) as { status?: string };
    this.failed = result?.status === "failed";
  }
}
