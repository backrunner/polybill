import type {
  ApplicationStore,
  CheckoutCommit,
  DiscountReservation,
  IdempotencyClaim,
  IdempotencyScope,
  ResourceCommit,
  ResourceReplacement,
  ReconciliationTarget,
  ReserveDiscountResult,
} from "@polybill/application";
import {
  PolybillError,
  type ConnectionRef,
  type CheckoutSession,
  type DiscountRedemptionId,
  type Price,
  type TenantId,
} from "@polybill/core";
import { MemoryDiscountStore } from "./discount-store.js";

interface IdempotencyRecord {
  readonly payloadHash: string;
  readonly leaseToken: string;
  state: "claimed" | "complete" | "unknown";
  result?: unknown;
  recoveryContext?: unknown;
  evidence?: string;
}

export class MemoryStore extends MemoryDiscountStore implements ApplicationStore {
  readonly #connections = new Map<string, ConnectionRef>();
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #prices = new Map<string, Price>();
  readonly #checkouts = new Map<string, CheckoutSession>();
  readonly #mappings = new Map<string, string>();
  readonly #reverseMappings = new Map<string, string>();
  readonly #mappingRecords = new Map<string, ReconciliationTarget>();
  readonly #reconciliationCheckpoints = new Map<string, { cursor?: string; sequence: number }>();
  readonly #resources = new Map<string, unknown>();
  readonly #discountReservations = new Map<
    string,
    DiscountReservation & { readonly environment: "test" | "live" }
  >();
  readonly #commits: CheckoutCommit[] = [];
  #leaseSequence = 0;

  async bindConnection(connection: ConnectionRef): Promise<void> {
    const key = JSON.stringify([connection.tenantId, connection.id]);
    const existing = this.#connections.get(key);
    if (
      existing !== undefined &&
      (existing.provider !== connection.provider ||
        existing.environment !== connection.environment ||
        existing.accountRef !== connection.accountRef)
    )
      throw new PolybillError(
        "Connection identity is already bound to a different provider, environment or account",
        {
          code: "conflict",
          operation: "connection.bind",
          retryable: false,
        },
      );
    this.#connections.set(key, globalThis.structuredClone(connection));
  }

  seedPrice(tenantId: TenantId, price: Price): void {
    this.#prices.set(`${tenantId}:${price.id}`, globalThis.structuredClone(price));
  }

  seedMapping(
    tenantId: TenantId,
    connectionId: string,
    entityType: string,
    entityId: string,
    externalId: string,
  ): void {
    this.#mappings.set(`${tenantId}:${connectionId}:${entityType}:${entityId}`, externalId);
    this.#reverseMappings.set(`${tenantId}:${connectionId}:${entityType}:${externalId}`, entityId);
    if (entityType === "customer" || entityType === "subscription" || entityType === "refund")
      this.#mappingRecords.set(`${tenantId}:${connectionId}:${entityType}:${entityId}`, {
        entityType,
        entityId,
        externalId,
      });
  }

  get commits(): readonly CheckoutCommit[] {
    return this.#commits.map((commit) => globalThis.structuredClone(commit));
  }

  async claim(scope: IdempotencyScope, payloadHash: string): Promise<IdempotencyClaim> {
    const key = scopeKey(scope);
    const current = this.#idempotency.get(key);
    if (current !== undefined) {
      if (current.payloadHash !== payloadHash) return { kind: "conflict" };
      if (current.state === "complete")
        return { kind: "replay", result: globalThis.structuredClone(current.result) };
      if (current.state === "unknown") {
        return {
          kind: "outcome_unknown",
          leaseToken: current.leaseToken,
          recoveryContext: globalThis.structuredClone(current.recoveryContext),
          ...(current.evidence === undefined ? {} : { evidence: current.evidence }),
        };
      }
      return { kind: "in_progress" };
    }
    const leaseToken = `lease_${String(++this.#leaseSequence).padStart(8, "0")}`;
    this.#idempotency.set(key, { payloadHash, leaseToken, state: "claimed" });
    return { kind: "claimed", leaseToken };
  }

  async complete(scope: IdempotencyScope, leaseToken: string, result: unknown): Promise<void> {
    const record = this.#owned(scope, leaseToken, ["claimed", "unknown"]);
    record.state = "complete";
    record.result = globalThis.structuredClone(result);
  }

  async saveRecoveryContext(
    scope: IdempotencyScope,
    leaseToken: string,
    recoveryContext: unknown,
  ): Promise<void> {
    const record = this.#owned(scope, leaseToken, ["claimed"]);
    record.recoveryContext = globalThis.structuredClone(recoveryContext);
  }

  async markUnknown(scope: IdempotencyScope, leaseToken: string, evidence?: string): Promise<void> {
    const record = this.#owned(scope, leaseToken, ["claimed"]);
    record.state = "unknown";
    if (evidence !== undefined) record.evidence = evidence;
  }

  async release(scope: IdempotencyScope, leaseToken: string): Promise<void> {
    this.#owned(scope, leaseToken, ["claimed"]);
    this.#idempotency.delete(scopeKey(scope));
  }

  async getPrice(tenantId: TenantId, priceId: string): Promise<Price | undefined> {
    const snapshot = await this.getResource<Price>(tenantId, "price", priceId);
    if (snapshot !== undefined) return snapshot;
    const seeded = this.#prices.get(`${tenantId}:${priceId}`);
    return seeded === undefined ? undefined : globalThis.structuredClone(seeded);
  }

  async getExternalId(
    tenantId: TenantId,
    connectionId: string,
    entityType: string,
    entityId: string,
  ): Promise<string | undefined> {
    return this.#mappings.get(`${tenantId}:${connectionId}:${entityType}:${entityId}`);
  }

  async findCanonicalId(
    tenantId: TenantId,
    connectionId: string,
    entityType: string,
    externalId: string,
  ): Promise<string | undefined> {
    return this.#reverseMappings.get(`${tenantId}:${connectionId}:${entityType}:${externalId}`);
  }

  async commitResource(commit: ResourceCommit): Promise<void> {
    const key = `${commit.tenantId}:${commit.entityType}:${commit.entityId}`;
    this.#resources.set(key, globalThis.structuredClone(commit.value));
    if (commit.externalId !== undefined)
      this.seedMapping(
        commit.tenantId,
        commit.connectionId,
        commit.entityType,
        commit.entityId,
        commit.externalId,
      );
  }

  async insertResource(commit: ResourceCommit): Promise<void> {
    const key = `${commit.tenantId}:${commit.entityType}:${commit.entityId}`;
    if (commit.externalId !== undefined) {
      const mapped = this.#mappings.get(
        `${commit.tenantId}:${commit.connectionId}:${commit.entityType}:${commit.entityId}`,
      );
      const reverse = this.#reverseMappings.get(
        `${commit.tenantId}:${commit.connectionId}:${commit.entityType}:${commit.externalId}`,
      );
      if (
        (mapped !== undefined && mapped !== commit.externalId) ||
        (reverse !== undefined && reverse !== commit.entityId)
      )
        throw new PolybillError("Resource mapping conflicts with existing identity", {
          code: "conflict",
          operation: "resource.insert",
          retryable: false,
        });
      this.seedMapping(
        commit.tenantId,
        commit.connectionId,
        commit.entityType,
        commit.entityId,
        commit.externalId,
      );
    }
    if (!this.#resources.has(key))
      this.#resources.set(key, globalThis.structuredClone(commit.value));
  }

  async replaceResource(commit: ResourceReplacement): Promise<void> {
    const key = `${commit.tenantId}:${commit.entityType}:${commit.entityId}`;
    const current = this.#resources.get(key);
    if (
      !Number.isSafeInteger(commit.expectedVersion) ||
      commit.expectedVersion < 1 ||
      !Number.isSafeInteger(commit.value.version) ||
      commit.value.version !== commit.expectedVersion + 1
    )
      throw new TypeError("Invalid resource replacement version");
    if (
      typeof current !== "object" ||
      current === null ||
      !("version" in current) ||
      current.version !== commit.expectedVersion ||
      this.#mappings.get(
        `${commit.tenantId}:${commit.connectionId}:${commit.entityType}:${commit.entityId}`,
      ) !== commit.externalId
    )
      throw new PolybillError("Canonical resource changed before replacement", {
        code: "conflict",
        operation: "resource.replace",
        provider: commit.provider,
        retryable: true,
      });
    this.#resources.set(key, globalThis.structuredClone(commit.value));
  }

  async commitResources(commits: readonly ResourceCommit[]): Promise<void> {
    for (const commit of commits) {
      if (commit.expectedPreviousValue === undefined) continue;
      const key = `${commit.tenantId}:${commit.entityType}:${commit.entityId}`;
      const current = this.#resources.get(key);
      if (JSON.stringify(current) !== JSON.stringify(commit.expectedPreviousValue))
        throw new PolybillError("Canonical resource changed before commit", {
          code: "conflict",
          operation: "resource.commit",
          provider: commit.provider,
          retryable: true,
        });
    }
    for (const commit of commits) await this.commitResource(commit);
  }

  async listReconciliationTargets(input: {
    readonly tenantId: TenantId;
    readonly connectionId: string;
    readonly after?: string;
    readonly limit: number;
  }) {
    const prefix = `${input.tenantId}:${input.connectionId}:`;
    const values = [...this.#mappingRecords.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => value)
      .sort((left, right) => compareCodeUnits(cursor(left), cursor(right)))
      .filter((value) => input.after === undefined || cursor(value) > input.after)
      .slice(0, input.limit);
    const last = values.at(-1);
    const nextCursor = last === undefined ? undefined : cursor(last);
    return {
      items: globalThis.structuredClone(values),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }

  async getReconciliationCheckpoint(input: {
    readonly tenantId: TenantId;
    readonly connectionId: string;
    readonly stream: string;
  }) {
    const value = this.#reconciliationCheckpoints.get(
      `${input.tenantId}:${input.connectionId}:${input.stream}`,
    );
    return value === undefined ? undefined : globalThis.structuredClone(value);
  }

  async saveReconciliationCheckpoint(input: {
    readonly tenantId: TenantId;
    readonly connectionId: string;
    readonly stream: string;
    readonly cursor?: string;
    readonly sequence: number;
  }): Promise<void> {
    const key = `${input.tenantId}:${input.connectionId}:${input.stream}`;
    const current = this.#reconciliationCheckpoints.get(key);
    if (current === undefined || input.sequence >= current.sequence)
      this.#reconciliationCheckpoints.set(key, {
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        sequence: input.sequence,
      });
  }

  async getResource<T>(
    tenantId: TenantId,
    entityType: string,
    entityId: string,
  ): Promise<T | undefined> {
    const value = this.#resources.get(`${tenantId}:${entityType}:${entityId}`);
    return value === undefined ? undefined : (globalThis.structuredClone(value) as T);
  }

  async commitCheckout(commit: CheckoutCommit): Promise<void> {
    const checkoutKey = `${commit.tenantId}:${commit.checkout.id}`;
    const mappingKey = JSON.stringify([
      commit.tenantId,
      commit.connectionId,
      commit.externalCheckoutId,
    ]);
    const previous = this.#commits.find(
      (item) => item.tenantId === commit.tenantId && item.checkout.id === commit.checkout.id,
    );
    if (previous !== undefined) {
      if (sameCheckoutCommit(previous, commit)) return;
      throw new Error("Checkout already exists with different canonical data");
    }
    if (this.#checkouts.has(checkoutKey)) throw new Error("Checkout already exists");
    if (
      this.#commits.some(
        (item) =>
          JSON.stringify([item.tenantId, item.connectionId, item.externalCheckoutId]) ===
          mappingKey,
      )
    ) {
      throw new Error("External checkout mapping already exists");
    }
    const reservation =
      commit.discountReservationId === undefined
        ? undefined
        : this.#discountReservations.get(`${commit.tenantId}:${commit.discountReservationId}`);
    if (
      commit.discountReservationId !== undefined &&
      (reservation === undefined ||
        reservation.status !== "reserved" ||
        reservation.connectionId !== commit.connectionId ||
        commit.order.discounts.length !== 1 ||
        commit.order.discounts[0]?.discountId !== reservation.discountId)
    )
      throw new Error("Discount reservation cannot be finalized");
    this.#checkouts.set(checkoutKey, globalThis.structuredClone(commit.checkout));
    this.seedMapping(
      commit.tenantId,
      commit.connectionId,
      "checkout",
      commit.checkout.id,
      commit.externalCheckoutId,
    );
    this.#resources.set(
      `${commit.tenantId}:order:${commit.order.id}`,
      globalThis.structuredClone(commit.order),
    );
    this.#resources.set(
      `${commit.tenantId}:payment:${commit.payment.id}`,
      globalThis.structuredClone(commit.payment),
    );
    if (commit.externalPaymentId !== undefined)
      this.seedMapping(
        commit.tenantId,
        commit.connectionId,
        "payment",
        commit.payment.id,
        commit.externalPaymentId,
      );
    this.#commits.push(globalThis.structuredClone(commit));
    if (reservation !== undefined)
      this.#discountReservations.set(`${commit.tenantId}:${reservation.id}`, {
        ...reservation,
        status: "finalized",
        finalizedAt: commit.occurredAt,
        orderId: commit.order.id,
      });
  }

  async reserveDiscount(
    input: Parameters<ApplicationStore["reserveDiscount"]>[0],
  ): Promise<ReserveDiscountResult> {
    const bound = this.#connections.get(JSON.stringify([input.tenantId, input.connectionId]));
    const environment = input.environment ?? bound?.environment ?? "test";
    const idempotencyKey = JSON.stringify([
      input.tenantId,
      input.connectionId,
      input.idempotencyKey,
    ]);
    const existing = [...this.#discountReservations.values()].find(
      (reservation) =>
        JSON.stringify([
          reservation.tenantId,
          reservation.connectionId,
          reservation.idempotencyKey,
        ]) === idempotencyKey,
    );
    if (existing !== undefined && existing.payloadHash !== input.payloadHash)
      return { kind: "conflict" };
    if (existing !== undefined && existing.status !== "released")
      return { kind: "replay", reservation: stripReservationEnvironment(existing) };
    const discount = await this.getDiscount(input.tenantId, input.discountId);
    if (discount === undefined) return { kind: "not_found" };
    if (discount.status !== "active") return { kind: "inactive" };

    const active = [...this.#discountReservations.values()].filter(
      (reservation) =>
        reservation.tenantId === input.tenantId &&
        reservation.environment === environment &&
        reservation.discountId === input.discountId &&
        reservation.status !== "released",
    );
    const redemptionCountBefore = active.length;
    const customerRedemptionCountBefore =
      input.customerRef === undefined
        ? 0
        : active.filter((reservation) => reservation.customerRef === input.customerRef).length;
    if (
      (input.maxRedemptions !== undefined && redemptionCountBefore >= input.maxRedemptions) ||
      (input.maxRedemptionsPerCustomer !== undefined &&
        (input.customerRef === undefined ||
          customerRedemptionCountBefore >= input.maxRedemptionsPerCustomer))
    )
      return { kind: "limit_reached" };

    const stored = {
      id: existing?.id ?? input.reservationId,
      tenantId: input.tenantId,
      connectionId: input.connectionId,
      environment,
      discountId: input.discountId,
      idempotencyKey: input.idempotencyKey,
      payloadHash: input.payloadHash,
      ...(input.customerRef === undefined ? {} : { customerRef: input.customerRef }),
      status: "reserved" as const,
      redemptionCountBefore,
      customerRedemptionCountBefore,
      reservedAt: input.reservedAt,
    };
    this.#discountReservations.set(`${input.tenantId}:${stored.id}`, stored);
    return { kind: "reserved", reservation: stripReservationEnvironment(stored) };
  }

  async releaseDiscountReservation(
    tenantId: TenantId,
    reservationId: DiscountRedemptionId,
  ): Promise<void> {
    const key = `${tenantId}:${reservationId}`;
    const reservation = this.#discountReservations.get(key);
    if (reservation?.status === "reserved")
      this.#discountReservations.set(key, { ...reservation, status: "released" });
  }

  async getCheckout(tenantId: TenantId, checkoutId: string): Promise<CheckoutSession | undefined> {
    const value = this.#checkouts.get(`${tenantId}:${checkoutId}`);
    return value === undefined ? undefined : globalThis.structuredClone(value);
  }

  #owned(
    scope: IdempotencyScope,
    leaseToken: string,
    allowedStates: readonly IdempotencyRecord["state"][],
  ): IdempotencyRecord {
    const record = this.#idempotency.get(scopeKey(scope));
    if (
      record === undefined ||
      record.leaseToken !== leaseToken ||
      !allowedStates.includes(record.state)
    )
      throw new Error("Idempotency lease lost");
    return record;
  }
}

export function createMemoryStore(): MemoryStore {
  return new MemoryStore();
}

function scopeKey(scope: IdempotencyScope): string {
  return JSON.stringify([scope.tenantId, scope.connectionId, scope.operation, scope.key]);
}

function cursor(target: ReconciliationTarget): string {
  return `${target.entityType}:${target.entityId}`;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stripReservationEnvironment(
  value: DiscountReservation & { readonly environment: "test" | "live" },
): DiscountReservation {
  const { environment: _env, ...rest } = value;
  void _env;
  return globalThis.structuredClone(rest);
}

function sameCheckoutCommit(left: CheckoutCommit, right: CheckoutCommit): boolean {
  return (
    left.connectionId === right.connectionId &&
    left.externalCheckoutId === right.externalCheckoutId &&
    left.externalPaymentId === right.externalPaymentId &&
    left.discountReservationId === right.discountReservationId &&
    JSON.stringify(left.checkout) === JSON.stringify(right.checkout) &&
    JSON.stringify(left.order) === JSON.stringify(right.order) &&
    JSON.stringify(left.payment) === JSON.stringify(right.payment)
  );
}
