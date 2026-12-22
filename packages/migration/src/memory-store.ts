import type { MigrationItemClaim, MigrationStore } from "./ports.js";
import type { AdoptionMode, MigrationItemResult, MigrationPlan, MigrationReport } from "./types.js";

export class MemoryMigrationStore implements MigrationStore {
  readonly #plans = new Map<string, MigrationPlan>();
  readonly #states = new Map<
    string,
    { state: "processing" | "completed" | "failed"; leaseToken?: string; leaseExpiresAt?: number }
  >();
  readonly #results = new Map<string, MigrationItemResult>();
  readonly #reports = new Map<string, MigrationReport>();
  readonly #checkpoints = new Map<string, { cursor?: string; sequence: number }>();
  readonly #now: () => number;
  readonly #leaseToken: () => string;
  readonly #leaseMs: number;
  #routing: { mode: AdoptionMode; planId: string } | undefined;

  constructor(
    options: {
      readonly now?: () => number;
      readonly leaseToken?: () => string;
      readonly leaseMs?: number;
    } = {},
  ) {
    this.#now = options.now ?? Date.now;
    this.#leaseToken = options.leaseToken ?? (() => globalThis.crypto.randomUUID());
    this.#leaseMs = options.leaseMs ?? 60_000;
  }

  async savePlan(plan: MigrationPlan): Promise<void> {
    this.#plans.set(plan.id, clone(plan));
  }
  async getPlan(planId: string): Promise<MigrationPlan | undefined> {
    return cloned(this.#plans.get(planId));
  }
  async claimItem(planId: string, itemKey: string): Promise<MigrationItemClaim> {
    const key = itemKeyOf(planId, itemKey);
    const existing = this.#states.get(key);
    if (existing?.state === "completed") return { kind: "completed" };
    if (
      existing?.state === "processing" &&
      existing.leaseExpiresAt !== undefined &&
      existing.leaseExpiresAt > this.#now()
    )
      return { kind: "in_progress" };
    const leaseToken = this.#leaseToken();
    this.#states.set(key, {
      state: "processing",
      leaseToken,
      leaseExpiresAt: this.#now() + this.#leaseMs,
    });
    this.#results.delete(key);
    return { kind: "claimed", leaseToken };
  }
  async completeItem(
    planId: string,
    leaseToken: string,
    result: MigrationItemResult,
  ): Promise<void> {
    const key = itemKeyOf(planId, result.itemKey);
    this.#assertLease(key, leaseToken);
    this.#states.set(key, { state: "completed" });
    this.#results.set(key, clone(result));
  }
  async failItem(
    planId: string,
    itemKey: string,
    leaseToken: string,
    errorCode: string,
  ): Promise<void> {
    const key = itemKeyOf(planId, itemKey);
    this.#assertLease(key, leaseToken);
    this.#states.set(key, { state: "failed" });
    this.#results.set(key, { itemKey, status: "failed", errorCode });
  }
  async listResults(planId: string): Promise<readonly MigrationItemResult[]> {
    const prefix = `${JSON.stringify([planId]).slice(0, -1)},`;
    return [...this.#results.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => clone(value))
      .sort((left, right) =>
        left.itemKey < right.itemKey ? -1 : left.itemKey > right.itemKey ? 1 : 0,
      );
  }
  async saveReport(report: MigrationReport): Promise<void> {
    this.#reports.set(report.planId, clone(report));
  }
  async getReport(planId: string): Promise<MigrationReport | undefined> {
    return cloned(this.#reports.get(planId));
  }
  async saveCheckpoint(
    planId: string,
    stream: string,
    cursor: string | undefined,
    sequence: number,
  ): Promise<void> {
    const key = itemKeyOf(planId, stream);
    const current = this.#checkpoints.get(key);
    if (current === undefined || sequence >= current.sequence)
      this.#checkpoints.set(key, {
        ...(cursor === undefined ? {} : { cursor }),
        sequence,
      });
  }
  async getCheckpoint(planId: string, stream: string) {
    return cloned(this.#checkpoints.get(itemKeyOf(planId, stream)));
  }
  async setRouting(mode: AdoptionMode, planId: string): Promise<void> {
    this.#routing = { mode, planId };
  }
  async getRouting() {
    return cloned(this.#routing);
  }

  #assertLease(key: string, leaseToken: string): void {
    const state = this.#states.get(key);
    if (state?.state !== "processing" || state.leaseToken !== leaseToken)
      throw new Error("Migration item lease is not owned by this runner");
  }
}

function itemKeyOf(planId: string, key: string): string {
  return JSON.stringify([planId, key]);
}

function clone<T>(value: T): T {
  return globalThis.structuredClone(value);
}
function cloned<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : clone(value);
}
