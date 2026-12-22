import {
  PolybillError,
  parseId,
  parseIdempotencyKey,
  type IdempotencyKey,
  type Subscription,
  type ProviderName,
} from "@polybill/core";
import { stableStringify } from "./checkout-helpers.js";
import { CustomerService } from "./customers.js";
import { RefundService } from "./refunds.js";
import type { ReconciliationTarget } from "./ports.js";
import type { ResourceRuntime } from "./resource-runtime.js";
import { SubscriptionService } from "./subscriptions.js";
import { projectSubscription, subscriptionMapping } from "./subscription-snapshot.js";

export type ReconciliationMode = "report_only" | "projection_only";

export interface ReconciliationDifference {
  readonly field: string;
  readonly local: unknown;
  readonly remote: unknown;
}

export interface ReconciliationItemReport extends ReconciliationTarget {
  readonly status: "matched" | "different" | "applied" | "unsupported" | "failed";
  readonly differences: readonly ReconciliationDifference[];
  readonly errorCode?: string;
}

export interface ReconciliationBatchReport {
  readonly stream: string;
  readonly sequence: number;
  readonly cursor?: string;
  readonly items: readonly ReconciliationItemReport[];
}

export class ReconciliationService {
  readonly #runtime: ResourceRuntime;

  constructor(runtime: ResourceRuntime) {
    this.#runtime = runtime;
  }

  async inspect(target: ReconciliationTarget): Promise<ReconciliationItemReport> {
    return (await this.#inspectWithRetryability(target)).report;
  }

  async #inspectWithRetryability(
    target: ReconciliationTarget,
  ): Promise<{ readonly report: ReconciliationItemReport; readonly retryable: boolean }> {
    try {
      const differences = await this.#differences(target);
      return {
        report: {
          ...target,
          status: differences.length === 0 ? "matched" : "different",
          differences,
        },
        retryable: false,
      };
    } catch (error) {
      const unsupportedError =
        error instanceof PolybillError && error.code === "unsupported_capability";
      return {
        report: {
          ...target,
          status: unsupportedError ? "unsupported" : "failed",
          differences: [],
          errorCode:
            error instanceof PolybillError
              ? error.code
              : error instanceof Error
                ? error.name
                : "unknown_error",
        },
        retryable: error instanceof PolybillError ? error.retryable : true,
      };
    }
  }

  async run(input: {
    readonly stream: string;
    readonly mode: ReconciliationMode;
    readonly limit?: number;
    readonly idempotencyKey: IdempotencyKey;
  }): Promise<ReconciliationBatchReport> {
    if (input.mode !== "report_only" && input.mode !== "projection_only")
      throw new TypeError("Invalid reconciliation mode");
    await this.#runtime.context();
    const scope = {
      tenantId: this.#runtime.options.tenantId,
      connectionId: this.#runtime.options.connection.id,
      stream: JSON.stringify([input.mode, input.stream]),
    } as const;
    const checkpoint = await this.#runtime.options.store.getReconciliationCheckpoint(scope);
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000)
      throw new RangeError("Reconciliation limit must be between 1 and 1000");
    const page = await this.#runtime.options.store.listReconciliationTargets({
      tenantId: scope.tenantId,
      connectionId: scope.connectionId,
      ...(checkpoint?.cursor === undefined ? {} : { after: checkpoint.cursor }),
      limit,
    });
    const reports: ReconciliationItemReport[] = [];
    let advancedCount = 0;
    let advancedCursor = checkpoint?.cursor;
    let blockedByFailure = false;
    for (const [index, target] of page.items.entries()) {
      const inspected = await this.#inspectWithRetryability(target);
      const report = inspected.report;
      let finalReport = report;
      let retryableFailure = inspected.retryable;
      if (input.mode === "projection_only" && report.status === "different") {
        try {
          await this.#apply(
            target,
            parseIdempotencyKey(
              `reconcile:${await this.#runtime.options.crypto.sha256(
                new TextEncoder().encode(
                  stableStringify({
                    key: input.idempotencyKey,
                    stream: input.stream,
                    mode: input.mode,
                    sequence: checkpoint?.sequence ?? 0,
                    index,
                    target,
                  }),
                ),
              )}`,
            ),
          );
          finalReport = { ...report, status: "applied" };
        } catch (error) {
          retryableFailure = error instanceof PolybillError ? error.retryable : true;
          finalReport = {
            ...report,
            status: "failed",
            errorCode:
              error instanceof PolybillError
                ? error.code
                : error instanceof Error
                  ? error.name
                  : "unknown_error",
          };
        }
      }
      reports.push(finalReport);
      if (finalReport.status === "failed" && retryableFailure) {
        blockedByFailure = true;
      } else if (!blockedByFailure) {
        advancedCount += 1;
        advancedCursor = `${target.entityType}:${target.entityId}`;
      }
    }
    const sequence = (checkpoint?.sequence ?? 0) + advancedCount;
    const cursor = page.items.length === 0 ? undefined : advancedCursor;
    await this.#runtime.options.store.saveReconciliationCheckpoint({
      ...scope,
      ...(cursor === undefined ? {} : { cursor }),
      sequence,
      observedAt: this.#runtime.options.clock.now(),
    });
    return {
      stream: input.stream,
      sequence,
      ...(cursor === undefined ? {} : { cursor }),
      items: reports,
    };
  }

  async #differences(target: ReconciliationTarget): Promise<readonly ReconciliationDifference[]> {
    const context = await this.#runtime.context();
    const expected = await subscriptionMapping(this.#runtime, target.entityType, target.entityId);
    assertScopedResource(target.externalId, expected, context.connection.provider);
    const current = await this.#runtime.options.store.getResource<Record<string, unknown>>(
      this.#runtime.options.tenantId,
      target.entityType,
      target.entityId,
    );
    if (current === undefined) return [{ field: "$", local: undefined, remote: "present" }];
    if (target.entityType === "customer") {
      await this.#runtime.requireCapability("customer.read", context);
      const get = this.#runtime.options.adapter.customers?.get;
      if (get === undefined) throw unsupported("customer.read");
      const remote = (await get(context, target.externalId)).value;
      assertScopedResource(remote.externalId, expected, context.connection.provider);
      return compare(current, {
        email: remote.email,
        name: remote.name,
        status: remote.status,
      });
    }
    if (target.entityType === "subscription") {
      await this.#runtime.requireCapability("subscription.read", context);
      const get = this.#runtime.options.adapter.subscriptions?.get;
      if (get === undefined) throw unsupported("subscription.read");
      const remote = (await get(context, expected)).value;
      const subscription = await this.#runtime.options.store.getResource<Subscription>(
        this.#runtime.options.tenantId,
        "subscription",
        target.entityId,
      );
      if (subscription === undefined)
        throw new Error("Subscription disappeared during reconciliation");
      assertScopedResource(remote.externalId, expected, context.connection.provider);
      const projected = await projectSubscription(
        this.#runtime,
        subscription.id,
        subscription.customerId,
        remote,
        subscription.version,
        subscription,
      );
      return compare(
        current,
        {
          status: projected.status,
          items: projected.items,
          currentPeriodStart: projected.currentPeriodStart,
          currentPeriodEnd: projected.currentPeriodEnd,
          scheduledChange: projected.scheduledChange,
          collectionPause: projected.collectionPause,
          trialEnd: projected.trialEnd,
          resumesAt: projected.resumesAt,
          accessUntil: projected.accessUntil,
        },
        true,
      );
    }
    const get = this.#runtime.options.adapter.refunds?.get;
    if (get === undefined) throw unsupported("refund.read");
    const remote = (await get(context, target.externalId)).value;
    assertScopedResource(remote.externalId, expected, context.connection.provider);
    if (typeof current.paymentId === "string") {
      const expectedPaymentId = await this.#runtime.options.store.getExternalId(
        this.#runtime.options.tenantId,
        this.#runtime.options.connection.id,
        "payment",
        current.paymentId,
      );
      if (expectedPaymentId !== undefined)
        assertScopedResource(
          remote.externalPaymentId,
          expectedPaymentId,
          context.connection.provider,
        );
    }
    return compare(current, { amount: remote.amount, status: remote.status });
  }

  async #apply(target: ReconciliationTarget, key: IdempotencyKey): Promise<void> {
    if (target.entityType === "customer") {
      await new CustomerService(this.#runtime).refresh(
        parseId<"CustomerId">(target.entityId, "cust"),
        key,
      );
      return;
    }
    if (target.entityType === "subscription") {
      await new SubscriptionService(this.#runtime).refresh(
        parseId<"SubscriptionId">(target.entityId, "sub"),
        key,
      );
      return;
    }
    await new RefundService(this.#runtime).refresh(
      parseId<"RefundId">(target.entityId, "ref"),
      key,
    );
  }
}

function compare(
  local: Readonly<Record<string, unknown>>,
  remote: Readonly<Record<string, unknown>>,
  includeRemovals = false,
): readonly ReconciliationDifference[] {
  return Object.entries(remote).flatMap(([field, value]) =>
    (value !== undefined || includeRemovals) &&
    stableStringify(local[field] ?? null) !== stableStringify(value ?? null)
      ? [{ field, local: local[field], remote: value }]
      : [],
  );
}

function unsupported(operation: string): PolybillError {
  return new PolybillError("Provider reconciliation read is unavailable", {
    code: "unsupported_capability",
    operation,
    retryable: false,
  });
}

function assertScopedResource(actual: string, expected: string, provider: ProviderName): void {
  if (actual !== expected || expected.length === 0)
    throw new PolybillError("Reconciliation resource does not match the connection mapping", {
      code: "provider_response_invalid",
      operation: "reconciliation.read",
      provider,
      retryable: false,
    });
}
