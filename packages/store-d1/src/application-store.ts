import type {
  ApplicationStore,
  ArchiveDiscountResult,
  CheckoutCommit,
  CreateDiscountResult,
  DiscountStore,
  IdempotencyClaim,
  IdempotencyScope,
  ResourceCommit,
  ResourceReplacement,
  ReconciliationTarget,
  ReserveDiscountResult,
} from "@polybill/application";
import type {
  CheckoutSession,
  ConnectionRef,
  Discount,
  DiscountId,
  DiscountRedemptionId,
  IdempotencyKey,
  Price,
  TenantId,
} from "@polybill/core";
import { PolybillError } from "@polybill/core";
import type { D1DatabaseLike, D1Result } from "./d1.js";
import { decodeCheckout, decodePrice, parseStored } from "./application-codecs.js";
import { commitCheckoutToD1 } from "./checkout-commit.js";
import { D1DiscountRedemptionStore } from "./discount-redemption-store.js";
import { D1DiscountStore } from "./discount-store.js";
import { createD1PersistenceAdapter, type D1PersistenceWriter } from "./persistence-adapter.js";
import { replaceResource } from "./resource-replacement.js";
import { insertResource } from "./resource-insertion.js";

interface IdempotencyRow {
  readonly payload_hash: string;
  readonly state: "claimed" | "unknown" | "complete";
  readonly lease_token: string;
  readonly recovery_context: string | null;
  readonly result: string | null;
  readonly evidence: string | null;
}

export interface D1ApplicationStoreOptions {
  readonly leaseToken?: () => string;
  readonly writes?: D1PersistenceWriter;
}

export class D1ApplicationStore implements ApplicationStore {
  readonly #db: D1DatabaseLike;
  readonly #leaseToken: () => string;
  readonly #discounts: D1DiscountStore;
  readonly #discountRedemptions: D1DiscountRedemptionStore;
  readonly #writes: D1PersistenceWriter;

  constructor(db: D1DatabaseLike, options: D1ApplicationStoreOptions = {}) {
    this.#db = db;
    this.#writes = options.writes ?? createD1PersistenceAdapter(db);
    this.#leaseToken = options.leaseToken ?? (() => `lease_${globalThis.crypto.randomUUID()}`);
    this.#discounts = new D1DiscountStore(db, { writes: this.#writes });
    this.#discountRedemptions = new D1DiscountRedemptionStore(db);
  }

  async claim(scope: IdempotencyScope, payloadHash: string): Promise<IdempotencyClaim> {
    const leaseToken = this.#leaseToken();
    const inserted = await this.#db
      .prepare(
        `INSERT INTO polybill_idempotency (tenant_id, connection_id, operation, idempotency_key, payload_hash, state, lease_token) VALUES (?, ?, ?, ?, ?, 'claimed', ?) ON CONFLICT(tenant_id, connection_id, operation, idempotency_key) DO NOTHING`,
      )
      .bind(scope.tenantId, scope.connectionId, scope.operation, scope.key, payloadHash, leaseToken)
      .run();
    if (changes(inserted) === 1) return { kind: "claimed", leaseToken };
    const row = await this.#row(scope);
    if (row === null) throw new Error("D1 idempotency claim disappeared");
    if (row.payload_hash !== payloadHash) return { kind: "conflict" };
    if (row.state === "claimed") return { kind: "in_progress" };
    if (row.state === "complete")
      return { kind: "replay", result: parseStored(row.result, "idempotency result") };
    return {
      kind: "outcome_unknown",
      leaseToken: row.lease_token,
      recoveryContext: parseStored(row.recovery_context, "recovery context"),
      ...(row.evidence === null ? {} : { evidence: row.evidence }),
    };
  }

  async bindConnection(connection: ConnectionRef): Promise<void> {
    await this.#db
      .prepare(
        "INSERT INTO polybill_connections (tenant_id, connection_id, provider, environment, account_ref, configuration) VALUES (?, ?, ?, ?, ?, '{}') ON CONFLICT(tenant_id, connection_id) DO NOTHING",
      )
      .bind(
        connection.tenantId,
        connection.id,
        connection.provider,
        connection.environment,
        connection.accountRef ?? null,
      )
      .run();
    const existing = await this.#db
      .prepare(
        "SELECT provider, environment, account_ref FROM polybill_connections WHERE tenant_id = ? AND connection_id = ?",
      )
      .bind(connection.tenantId, connection.id)
      .first<{ provider: string; environment: string; account_ref: string | null }>();
    if (
      existing === null ||
      existing.provider !== connection.provider ||
      existing.environment !== connection.environment ||
      existing.account_ref !== (connection.accountRef ?? null)
    )
      throw new PolybillError(
        "Connection identity is already bound to a different provider, environment or account",
        {
          code: "conflict",
          operation: "connection.bind",
          retryable: false,
        },
      );
  }

  async saveRecoveryContext(
    scope: IdempotencyScope,
    leaseToken: string,
    recoveryContext: unknown,
  ): Promise<void> {
    await this.#ownedUpdate(
      scope,
      leaseToken,
      "UPDATE polybill_idempotency SET recovery_context = ? WHERE tenant_id = ? AND connection_id = ? AND operation = ? AND idempotency_key = ? AND lease_token = ? AND state = 'claimed'",
      JSON.stringify(recoveryContext),
    );
  }

  async complete(scope: IdempotencyScope, leaseToken: string, result: unknown): Promise<void> {
    await this.#ownedUpdate(
      scope,
      leaseToken,
      "UPDATE polybill_idempotency SET state = 'complete', result = ? WHERE tenant_id = ? AND connection_id = ? AND operation = ? AND idempotency_key = ? AND lease_token = ? AND state IN ('claimed', 'unknown')",
      JSON.stringify(result),
    );
  }

  async markUnknown(scope: IdempotencyScope, leaseToken: string, evidence?: string): Promise<void> {
    const result = await this.#db
      .prepare(
        "UPDATE polybill_idempotency SET state = 'unknown', evidence = ? WHERE tenant_id = ? AND connection_id = ? AND operation = ? AND idempotency_key = ? AND lease_token = ? AND state = 'claimed'",
      )
      .bind(
        evidence ?? null,
        scope.tenantId,
        scope.connectionId,
        scope.operation,
        scope.key,
        leaseToken,
      )
      .run();
    assertOwned(result);
  }

  async release(scope: IdempotencyScope, leaseToken: string): Promise<void> {
    const result = await this.#db
      .prepare(
        "DELETE FROM polybill_idempotency WHERE tenant_id = ? AND connection_id = ? AND operation = ? AND idempotency_key = ? AND lease_token = ? AND state = 'claimed'",
      )
      .bind(scope.tenantId, scope.connectionId, scope.operation, scope.key, leaseToken)
      .run();
    assertOwned(result);
  }

  async getPrice(tenantId: TenantId, priceId: string): Promise<Price | undefined> {
    const snapshot = await this.#db
      .prepare(
        "SELECT snapshot AS value FROM polybill_snapshots WHERE tenant_id = ? AND aggregate_type = 'price' AND aggregate_id = ?",
      )
      .bind(tenantId, priceId)
      .first<{ value: string }>();
    if (snapshot !== null) return decodePrice(snapshot.value);
    const catalog = await this.#db
      .prepare("SELECT value FROM polybill_catalog_prices WHERE tenant_id = ? AND price_id = ?")
      .bind(tenantId, priceId)
      .first<{ value: string }>();
    return catalog === null ? undefined : decodePrice(catalog.value);
  }

  createDiscount(
    tenantId: TenantId,
    discount: Discount,
    idempotencyKey: IdempotencyKey,
    payloadHash: string,
  ): Promise<CreateDiscountResult> {
    return this.#discounts.createDiscount(tenantId, discount, idempotencyKey, payloadHash);
  }

  getDiscount(tenantId: TenantId, discountId: DiscountId): Promise<Discount | undefined> {
    return this.#discounts.getDiscount(tenantId, discountId);
  }

  findDiscountByCode(tenantId: TenantId, code: string): Promise<Discount | undefined> {
    return this.#discounts.findDiscountByCode(tenantId, code);
  }

  archiveDiscount(
    input: Parameters<DiscountStore["archiveDiscount"]>[0],
  ): Promise<ArchiveDiscountResult> {
    return this.#discounts.archiveDiscount(input);
  }

  reserveDiscount(
    input: Parameters<ApplicationStore["reserveDiscount"]>[0],
  ): Promise<ReserveDiscountResult> {
    return this.#discountRedemptions.reserveDiscount(input);
  }

  releaseDiscountReservation(
    tenantId: TenantId,
    reservationId: DiscountRedemptionId,
  ): Promise<void> {
    return this.#discountRedemptions.releaseDiscountReservation(tenantId, reservationId);
  }

  async getExternalId(
    tenantId: TenantId,
    connectionId: string,
    entityType: string,
    entityId: string,
  ): Promise<string | undefined> {
    const row = await this.#db
      .prepare(
        "SELECT external_id FROM polybill_mappings WHERE tenant_id = ? AND connection_id = ? AND entity_type = ? AND entity_id = ?",
      )
      .bind(tenantId, connectionId, entityType, entityId)
      .first<{ external_id: string }>();
    return row?.external_id;
  }

  async findCanonicalId(
    tenantId: TenantId,
    connectionId: string,
    entityType: string,
    externalId: string,
  ): Promise<string | undefined> {
    const row = await this.#db
      .prepare(
        "SELECT entity_id FROM polybill_mappings WHERE tenant_id = ? AND connection_id = ? AND entity_type = ? AND external_id = ?",
      )
      .bind(tenantId, connectionId, entityType, externalId)
      .first<{ entity_id: string }>();
    return row?.entity_id;
  }

  async commitResource(commit: ResourceCommit): Promise<void> {
    return this.commitResources([commit]);
  }

  insertResource(commit: ResourceCommit): Promise<void> {
    return insertResource(this.#db, commit);
  }

  replaceResource(commit: ResourceReplacement): Promise<void> {
    return replaceResource(this.#db, this.#writes, commit);
  }

  async commitResources(commits: readonly ResourceCommit[]): Promise<void> {
    if (commits.length === 0) return;
    const guarded = commits.filter((commit) => commit.expectedPreviousValue !== undefined);
    const guardStatement =
      guarded.length === 0
        ? []
        : [
            this.#db
              .prepare(
                `INSERT INTO polybill_snapshots (tenant_id, aggregate_type, aggregate_id, version, observed_at, snapshot)
                 SELECT NULL, NULL, NULL, NULL, NULL, NULL
                 WHERE NOT (${guarded
                   .map(
                     () =>
                       "EXISTS (SELECT 1 FROM polybill_snapshots WHERE tenant_id = ? AND aggregate_type = ? AND aggregate_id = ? AND snapshot = ?)",
                   )
                   .join(" AND ")})`,
              )
              .bind(
                ...guarded.flatMap((commit) => [
                  commit.tenantId,
                  commit.entityType,
                  commit.entityId,
                  JSON.stringify(commit.expectedPreviousValue),
                ]),
              ),
          ];
    const statements = commits.flatMap((commit) => [
      ...(commit.externalId === undefined
        ? []
        : [
            this.#db
              .prepare(
                `INSERT INTO polybill_mappings (tenant_id, connection_id, entity_type, entity_id, external_id, mapping_version, source) VALUES (?, ?, ?, ?, ?, 1, 'created') ON CONFLICT(tenant_id, connection_id, entity_type, entity_id) DO NOTHING`,
              )
              .bind(
                commit.tenantId,
                commit.connectionId,
                commit.entityType,
                commit.entityId,
                commit.externalId,
              ),
          ]),
      this.#db
        .prepare(
          `INSERT INTO polybill_snapshots (tenant_id, aggregate_type, aggregate_id, version, observed_at, snapshot) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(tenant_id, aggregate_type, aggregate_id) DO UPDATE SET version = polybill_snapshots.version + 1, observed_at = excluded.observed_at, snapshot = excluded.snapshot WHERE polybill_snapshots.snapshot <> excluded.snapshot`,
        )
        .bind(
          commit.tenantId,
          commit.entityType,
          commit.entityId,
          commit.occurredAt,
          JSON.stringify(commit.value),
        ),
      this.#db
        .prepare(
          "INSERT INTO polybill_audit (tenant_id, operation, evidence, occurred_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM polybill_audit WHERE tenant_id = ? AND operation = ? AND evidence = ? AND occurred_at = ?)",
        )
        .bind(
          commit.tenantId,
          `${commit.entityType}.commit`,
          JSON.stringify({
            entityId: commit.entityId,
            provider: commit.provider,
            value: commit.evidence ?? null,
          }),
          commit.occurredAt,
          commit.tenantId,
          `${commit.entityType}.commit`,
          JSON.stringify({
            entityId: commit.entityId,
            provider: commit.provider,
            value: commit.evidence ?? null,
          }),
          commit.occurredAt,
        ),
    ]);
    try {
      await this.#writes.execute([...guardStatement, ...statements], "resource.commit");
    } catch (error) {
      if (guarded.length > 0 && isSnapshotGuardFailure(error))
        throw new PolybillError("Canonical resource changed before commit", {
          code: "conflict",
          operation: "resource.commit",
          retryable: true,
          cause: error,
        });
      throw error;
    }
  }

  async listReconciliationTargets(input: {
    readonly tenantId: TenantId;
    readonly connectionId: string;
    readonly after?: string;
    readonly limit: number;
  }) {
    const result = await this.#db
      .prepare(
        `SELECT entity_type, entity_id, external_id FROM polybill_mappings WHERE tenant_id = ? AND connection_id = ? AND entity_type IN ('customer', 'subscription', 'refund') AND (entity_type || ':' || entity_id) > ? ORDER BY entity_type, entity_id LIMIT ?`,
      )
      .bind(input.tenantId, input.connectionId, input.after ?? "", input.limit)
      .all<{
        entity_type: ReconciliationTarget["entityType"];
        entity_id: string;
        external_id: string;
      }>();
    const items = (result.results ?? []).map((row) => ({
      entityType: row.entity_type,
      entityId: row.entity_id,
      externalId: row.external_id,
    }));
    const last = items[items.length - 1];
    return {
      items,
      ...(last !== undefined ? { nextCursor: `${last.entityType}:${last.entityId}` } : {}),
    };
  }

  async getReconciliationCheckpoint(input: {
    readonly tenantId: TenantId;
    readonly connectionId: string;
    readonly stream: string;
  }) {
    const row = await this.#db
      .prepare(
        "SELECT cursor, sequence FROM polybill_reconciliation_checkpoints WHERE tenant_id = ? AND connection_id = ? AND stream = ?",
      )
      .bind(input.tenantId, input.connectionId, input.stream)
      .first<{ cursor: string | null; sequence: number }>();
    return row === null
      ? undefined
      : { ...(row.cursor === null ? {} : { cursor: row.cursor }), sequence: row.sequence };
  }

  async saveReconciliationCheckpoint(input: {
    readonly tenantId: TenantId;
    readonly connectionId: string;
    readonly stream: string;
    readonly cursor?: string;
    readonly sequence: number;
    readonly observedAt: string;
  }): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO polybill_reconciliation_checkpoints (tenant_id, connection_id, stream, cursor, sequence, observed_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, connection_id, stream) DO UPDATE SET cursor = excluded.cursor, sequence = excluded.sequence, observed_at = excluded.observed_at WHERE excluded.sequence >= polybill_reconciliation_checkpoints.sequence`,
      )
      .bind(
        input.tenantId,
        input.connectionId,
        input.stream,
        input.cursor ?? null,
        input.sequence,
        input.observedAt,
      )
      .run();
  }

  async getResource<T>(
    tenantId: TenantId,
    entityType: string,
    entityId: string,
  ): Promise<T | undefined> {
    const row = await this.#db
      .prepare(
        "SELECT snapshot FROM polybill_snapshots WHERE tenant_id = ? AND aggregate_type = ? AND aggregate_id = ?",
      )
      .bind(tenantId, entityType, entityId)
      .first<{ snapshot: string }>();
    if (row === null) return undefined;
    try {
      return JSON.parse(row.snapshot) as T;
    } catch {
      throw new TypeError("Stored D1 canonical resource is invalid JSON");
    }
  }

  async commitCheckout(commit: CheckoutCommit): Promise<void> {
    await commitCheckoutToD1(this.#db, commit, { writes: this.#writes });
  }

  async getCheckout(tenantId: TenantId, checkoutId: string): Promise<CheckoutSession | undefined> {
    const row = await this.#db
      .prepare(
        "SELECT snapshot FROM polybill_snapshots WHERE tenant_id = ? AND aggregate_type = 'checkout' AND aggregate_id = ?",
      )
      .bind(tenantId, checkoutId)
      .first<{ snapshot: string }>();
    return row === null ? undefined : decodeCheckout(row.snapshot);
  }

  async #row(scope: IdempotencyScope): Promise<IdempotencyRow | null> {
    return this.#db
      .prepare(
        "SELECT payload_hash, state, lease_token, recovery_context, result, evidence FROM polybill_idempotency WHERE tenant_id = ? AND connection_id = ? AND operation = ? AND idempotency_key = ?",
      )
      .bind(scope.tenantId, scope.connectionId, scope.operation, scope.key)
      .first<IdempotencyRow>();
  }

  async #ownedUpdate(
    scope: IdempotencyScope,
    leaseToken: string,
    query: string,
    value: string,
  ): Promise<void> {
    const result = await this.#db
      .prepare(query)
      .bind(value, scope.tenantId, scope.connectionId, scope.operation, scope.key, leaseToken)
      .run();
    assertOwned(result);
  }
}

function isSnapshotGuardFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (/NOT NULL constraint failed:\s*polybill_snapshots\.tenant_id/i.test(current.message))
      return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function changes(result: D1Result): number {
  return typeof result.meta?.changes === "number" ? result.meta.changes : 0;
}

function assertOwned(result: D1Result): void {
  if (changes(result) !== 1) throw new Error("D1 idempotency lease lost");
}
