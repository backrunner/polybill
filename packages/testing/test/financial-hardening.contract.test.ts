import type { ProviderAdapter, ProviderRefundSnapshot } from "@polybill/adapter-kit";
import {
  CheckoutService,
  DiscountService,
  ReconciliationService,
  RefundService,
  ResourceRuntime,
  SubscriptionService,
} from "@polybill/application";
import {
  money,
  parseId,
  parseIdempotencyKey,
  parseIsoDateTime,
  PolybillError,
  transitionPayment,
  type ConnectionRef,
  type Money,
  type Order,
  type Payment,
  type Price,
} from "@polybill/core";
import { createMemoryStore } from "@polybill/store-memory";
import { describe, expect, it } from "vitest";
import {
  createFakeProvider,
  createWebCryptoPort,
  DeterministicIds,
  silentLogger,
  VirtualClock,
} from "../src/index.js";

const tenantId = parseId<"TenantId">("ten_harden01", "ten");
const connection: ConnectionRef = {
  id: parseId<"ConnectionId">("conn_harden01", "conn"),
  tenantId,
  provider: "fake",
  environment: "test",
};
const now = parseIsoDateTime("2026-08-25T00:00:00.000Z");
const price: Price = {
  id: parseId<"PriceId">("price_harden01", "price"),
  skuId: parseId<"SkuId">("sku_harden01", "sku"),
  version: 1,
  model: { kind: "one_time", unit: money("2000", "USD") },
  taxBehavior: "exclusive",
  status: "active",
  metadata: {},
};

function runtimeWith(
  adapter: ProviderAdapter,
  commercialPolicy?: ResourceRuntime["options"]["commercialPolicy"],
) {
  const store = createMemoryStore();
  store.seedPrice(tenantId, price);
  const common = {
    tenantId,
    connection,
    credentials: { apiKey: "test" },
    adapter,
    store,
    crypto: createWebCryptoPort(),
    clock: new VirtualClock(now),
    ids: new DeterministicIds(),
    fetch: globalThis.fetch,
    logger: silentLogger,
    ...(commercialPolicy === undefined ? {} : { commercialPolicy }),
  } as const;
  return { store, common, runtime: new ResourceRuntime(common) };
}

describe("financial reliability hardening", () => {
  it("reserves pending refund balance and rolls order paymentStatus back to paid on failure", async () => {
    let remoteStatus: ProviderRefundSnapshot["status"] = "pending";
    const base = createFakeProvider();
    const refundsMap = new Map<string, ProviderRefundSnapshot>();
    let seq = 0;
    const adapter: ProviderAdapter = {
      ...base,
      refunds: {
        async create(context, input) {
          const id = `ref_remote_${++seq}`;
          const snap: ProviderRefundSnapshot = {
            externalId: id,
            externalPaymentId: input.externalPaymentId,
            amount: input.amount ?? input.expectedAmount ?? money("2000", "USD"),
            status: remoteStatus,
            rawStatus: remoteStatus,
          };
          refundsMap.set(id, snap);
          return {
            value: snap,
            evidence: {
              provider: "fake",
              environment: context.connection.environment,
              externalId: id,
              observedAt: context.clock.now(),
            },
            idempotency: "both",
            warnings: [],
          };
        },
        async get(context, externalId) {
          const prev = refundsMap.get(externalId);
          if (prev === undefined) throw new Error("missing");
          const snap = { ...prev, status: remoteStatus, rawStatus: remoteStatus };
          refundsMap.set(externalId, snap);
          return {
            value: snap,
            evidence: {
              provider: "fake",
              environment: context.connection.environment,
              externalId,
              observedAt: context.clock.now(),
            },
            idempotency: "provider",
            warnings: [],
          };
        },
      },
    };
    const { store, common, runtime } = runtimeWith(adapter);
    const checkout = new CheckoutService(common);
    const refunds = new RefundService(runtime);
    const created = await checkout.create({
      idempotencyKey: parseIdempotencyKey("harden:checkout:1"),
      items: [{ priceId: price.id, quantity: 1 }],
      successUrl: "https://merchant.example/ok",
      cancelUrl: "https://merchant.example/cancel",
    });
    store.seedMapping(tenantId, connection.id, "payment", created.payment.id, "pay_remote_1");
    await store.commitResource({
      tenantId,
      connectionId: connection.id,
      provider: "fake",
      entityType: "payment",
      entityId: created.payment.id,
      value: transitionPayment(created.payment, "succeeded"),
      occurredAt: now,
    });

    // Pending refund reserves 1500 so a second 1000 refund cannot over-refund the 2000 payment.
    const pending = await refunds.create({
      idempotencyKey: parseIdempotencyKey("harden:refund:1"),
      paymentId: created.payment.id,
      amount: money("1500", "USD"),
    });
    expect(pending.status).toBe("pending");
    await expect(
      refunds.create({
        idempotencyKey: parseIdempotencyKey("harden:refund:2"),
        paymentId: created.payment.id,
        amount: money("1000", "USD"),
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const paymentWhilePending = await store.getResource<Payment>(
      tenantId,
      "payment",
      created.payment.id,
    );
    expect(paymentWhilePending?.pendingRefundAmount).toEqual(money("1500", "USD"));

    // Transitioning the pending refund to succeeded then failed rolls paymentStatus back to paid.
    remoteStatus = "succeeded";
    await refunds.refresh(pending.id, parseIdempotencyKey("harden:refund:refresh:1"));
    expect(
      (await store.getResource<Order>(tenantId, "order", created.order.id))?.paymentStatus,
    ).toBe("partially_refunded");
    remoteStatus = "failed";
    await refunds.refresh(pending.id, parseIdempotencyKey("harden:refund:refresh:2"));
    expect(
      (await store.getResource<Order>(tenantId, "order", created.order.id))?.paymentStatus,
    ).toBe("paid");
    expect(
      (await store.getResource<Payment>(tenantId, "payment", created.payment.id))?.refundedAmount,
    ).toEqual(money("0", "USD"));
  });

  it("enforces commercialPolicy on SubscriptionService.create before provider transport", async () => {
    let called = false;
    const base = createFakeProvider({ commercialModel: "payment_processor" });
    const baseCreate = base.subscriptions?.create;
    if (baseCreate === undefined) throw new Error("Missing fake subscription create");
    const adapter: ProviderAdapter = {
      ...base,
      subscriptions: {
        ...base.subscriptions,
        async create(context, input) {
          called = true;
          return baseCreate(context, input);
        },
      },
    };
    const { store, runtime } = runtimeWith(adapter, {
      sellerOfRecord: "provider_required",
      taxInvoice: "provider_required",
    });
    const customerId = parseId<"CustomerId">("cust_harden01", "cust");
    store.seedMapping(tenantId, connection.id, "customer", customerId, "cus_remote");
    store.seedMapping(tenantId, connection.id, "price", price.id, "price_remote");
    const service = new SubscriptionService(runtime);
    await expect(
      service.create({
        idempotencyKey: parseIdempotencyKey("harden:sub:mor"),
        customerId,
        items: [{ priceId: price.id, quantity: 1 }],
      }),
    ).rejects.toMatchObject({ code: "commercial_policy_incompatible" });
    expect(called).toBe(false);
  });

  it("marks checkout idempotency unknown before transport and isolates test/live discounts", async () => {
    let markedUnknownBeforeTransport = false;
    let markedUnknown = false;
    const base = createFakeProvider();
    const baseCheckout = base.checkout;
    if (baseCheckout === undefined) throw new Error("Missing fake checkout");
    let failTransport = true;
    const adapter: ProviderAdapter = {
      ...base,
      checkout: {
        ...baseCheckout,
        async create(context, command) {
          if (failTransport) {
            await baseCheckout.create(context, command);
            await context.fetch("https://fake.example/checkout", { method: "POST" });
          }
          return baseCheckout.create(context, command);
        },
      },
    };
    const { store, common } = runtimeWith(adapter);
    const originalMarkUnknown = store.markUnknown.bind(store);
    store.markUnknown = async (...args) => {
      markedUnknown = true;
      return originalMarkUnknown(...args);
    };
    const service = new CheckoutService({
      ...common,
      fetch: async () => {
        markedUnknownBeforeTransport = markedUnknown;
        throw new Error("network crash mid-flight");
      },
    });
    const key = parseIdempotencyKey("harden:checkout:unknown");
    await expect(
      service.create({
        idempotencyKey: key,
        items: [{ priceId: price.id, quantity: 1 }],
        successUrl: "https://merchant.example/ok",
        cancelUrl: "https://merchant.example/cancel",
      }),
    ).rejects.toThrow("network crash mid-flight");
    expect(markedUnknownBeforeTransport).toBe(true);
    failTransport = false;
    // Replay recovers from outcome_unknown rather than hanging in_progress.
    const recovered = await service.create({
      idempotencyKey: key,
      items: [{ priceId: price.id, quantity: 1 }],
      successUrl: "https://merchant.example/ok",
      cancelUrl: "https://merchant.example/cancel",
    });
    expect(recovered.checkout.status).toBe("open");

    // MemoryStore enforces environment isolation & anonymous per-customer guard on discounts.
    const discount = await new DiscountService({
      tenantId,
      store,
      crypto: common.crypto,
      ids: common.ids,
      clock: common.clock,
    }).create({
      idempotencyKey: parseIdempotencyKey("mem-iso-discount"),
      code: "MEMISO",
      name: "Memory isolation",
      value: { kind: "percentage", basisPoints: 1000 },
      maxRedemptions: 1,
    });
    await expect(
      store.reserveDiscount({
        tenantId,
        connectionId: connection.id,
        environment: "test",
        discountId: discount.id,
        reservationId: parseId<"DiscountRedemptionId">("dred_anon01", "dred"),
        idempotencyKey: parseIdempotencyKey("mem-anon"),
        payloadHash: "hash-anon",
        maxRedemptionsPerCustomer: 1,
        reservedAt: now,
      }),
    ).resolves.toEqual({ kind: "limit_reached" });
    await expect(
      store.reserveDiscount({
        tenantId,
        connectionId: connection.id,
        environment: "test",
        discountId: discount.id,
        reservationId: parseId<"DiscountRedemptionId">("dred_test01", "dred"),
        idempotencyKey: parseIdempotencyKey("mem-env-test"),
        payloadHash: "hash-env-test",
        maxRedemptions: 1,
        reservedAt: now,
      }),
    ).resolves.toMatchObject({ kind: "reserved" });
    await expect(
      store.reserveDiscount({
        tenantId,
        connectionId: connection.id,
        environment: "live",
        discountId: discount.id,
        reservationId: parseId<"DiscountRedemptionId">("dred_live01", "dred"),
        idempotencyKey: parseIdempotencyKey("mem-env-live"),
        payloadHash: "hash-env-live",
        maxRedemptions: 1,
        reservedAt: now,
      }),
    ).resolves.toMatchObject({ kind: "reserved" });
  });

  it("halts reconciliation cursor on retryable outage and pages mixed-case IDs safely", async () => {
    const base = createFakeProvider();
    let outage = true;
    const adapter: ProviderAdapter = {
      ...base,
      customers: {
        ...base.customers,
        async get(context, externalId) {
          if (outage && externalId === "cus_A")
            throw new PolybillError("Provider unavailable", {
              code: "provider_unavailable",
              operation: "customer.read",
              provider: "fake",
              retryable: true,
            });
          return {
            value: { externalId, email: "ok@example.com", status: "active" },
            evidence: {
              provider: "fake",
              environment: "test",
              externalId,
              observedAt: context.clock.now(),
            },
            idempotency: "provider",
            warnings: [],
          };
        },
      },
    };
    const { store, runtime } = runtimeWith(adapter);
    const idA = parseId<"CustomerId">("cust_A_mixed", "cust");
    const idB = parseId<"CustomerId">("cust_b_mixed", "cust");
    for (const [id, ext] of [
      [idA, "cus_A"],
      [idB, "cus_b"],
    ] as const) {
      await store.commitResource({
        tenantId,
        connectionId: connection.id,
        provider: "fake",
        entityType: "customer",
        entityId: id,
        externalId: ext,
        value: { id, externalId: ext, email: "ok@example.com", status: "active" },
        occurredAt: now,
      });
    }
    const page1 = await store.listReconciliationTargets({
      tenantId,
      connectionId: connection.id,
      limit: 1,
    });
    const page2 = await store.listReconciliationTargets({
      tenantId,
      connectionId: connection.id,
      ...(page1.nextCursor === undefined ? {} : { after: page1.nextCursor }),
      limit: 1,
    });
    expect([...page1.items, ...page2.items].map((i) => i.entityId)).toEqual([idA, idB]);

    const reconcile = new ReconciliationService(runtime);
    const failedRun = await reconcile.run({
      stream: "customers",
      mode: "report_only",
      idempotencyKey: parseIdempotencyKey("reconcile:outage:1"),
    });
    // Cursor must not advance past the retryable failed first item.
    expect(failedRun.cursor).toBeUndefined();
    outage = false;
    const recoveredRun = await reconcile.run({
      stream: "customers",
      mode: "report_only",
      idempotencyKey: parseIdempotencyKey("reconcile:outage:2"),
    });
    expect(recoveredRun.items.map((item) => item.status)).toEqual(["matched", "matched"]);
    expect(recoveredRun.cursor).toBe(`customer:${idB}`);
  });

  it("refreshes legacy pre-upgrade pending refunds safely, sends explicit remaining amount, and serializes concurrent refunds with CAS", async () => {
    const sentAmounts: (Money | undefined)[] = [];
    const base = createFakeProvider();
    let seq = 0;
    const remoteRefunds = new Map<string, ProviderRefundSnapshot>();
    const adapter: ProviderAdapter = {
      ...base,
      refunds: {
        async create(context, input) {
          sentAmounts.push(input.amount);
          const id = `re_cas_${++seq}`;
          const snap: ProviderRefundSnapshot = {
            externalId: id,
            externalPaymentId: input.externalPaymentId,
            amount: input.amount ?? input.expectedAmount ?? money("2000", "USD"),
            status: "succeeded",
            rawStatus: "succeeded",
          };
          remoteRefunds.set(id, snap);
          return {
            value: snap,
            evidence: {
              provider: "fake",
              environment: context.connection.environment,
              externalId: id,
              observedAt: context.clock.now(),
            },
            idempotency: "both",
            warnings: [],
          };
        },
        async get(context, externalId) {
          const snap = remoteRefunds.get(externalId) ?? {
            externalId,
            externalPaymentId: "pay_legacy_remote",
            amount: money("500", "USD"),
            status: "succeeded" as const,
            rawStatus: "succeeded",
          };
          return {
            value: snap,
            evidence: {
              provider: "fake",
              environment: context.connection.environment,
              externalId,
              observedAt: context.clock.now(),
            },
            idempotency: "provider",
            warnings: [],
          };
        },
      },
    };
    const { store, common, runtime } = runtimeWith(adapter);
    const checkout = new CheckoutService(common);
    const refunds = new RefundService(runtime);
    const created = await checkout.create({
      idempotencyKey: parseIdempotencyKey("harden:legacy:checkout"),
      items: [{ priceId: price.id, quantity: 1 }],
      successUrl: "https://merchant.example/ok",
      cancelUrl: "https://merchant.example/cancel",
    });
    store.seedMapping(tenantId, connection.id, "payment", created.payment.id, "pay_legacy_remote");
    await store.commitResource({
      tenantId,
      connectionId: connection.id,
      provider: "fake",
      entityType: "payment",
      entityId: created.payment.id,
      value: transitionPayment(created.payment, "succeeded"),
      occurredAt: now,
    });
    // Seed a legacy pending refund whose Payment snapshot has no pendingRefundAmount field.
    const legacyRefundId = parseId<"RefundId">("ref_legacy001", "ref");
    await store.commitResource({
      tenantId,
      connectionId: connection.id,
      provider: "fake",
      entityType: "refund",
      entityId: legacyRefundId,
      externalId: "re_legacy_pending",
      value: {
        id: legacyRefundId,
        paymentId: created.payment.id,
        amount: money("500", "USD"),
        status: "pending",
        evidence: [],
      },
      occurredAt: now,
    });
    await expect(
      refunds.refresh(legacyRefundId, parseIdempotencyKey("harden:legacy:refresh")),
    ).resolves.toMatchObject({ status: "succeeded", amount: money("500", "USD") });
    await expect(
      store.getResource<Payment>(tenantId, "payment", created.payment.id),
    ).resolves.toMatchObject({
      refundedAmount: money("500", "USD"),
    });

    // Two concurrent $400 refunds must both be accounted for via CAS retry (total 500 + 400 + 400 = 1300).
    await Promise.all([
      refunds.create({
        idempotencyKey: parseIdempotencyKey("harden:cas:refund:1"),
        paymentId: created.payment.id,
        amount: money("400", "USD"),
      }),
      refunds.create({
        idempotencyKey: parseIdempotencyKey("harden:cas:refund:2"),
        paymentId: created.payment.id,
        amount: money("400", "USD"),
      }),
    ]);
    await expect(
      store.getResource<Payment>(tenantId, "payment", created.payment.id),
    ).resolves.toMatchObject({
      refundedAmount: money("1300", "USD"),
    });

    // Refunding remaining balance ($700) without `amount` must send explicit amount: $700 to provider.
    await refunds.create({
      idempotencyKey: parseIdempotencyKey("harden:cas:refund:remaining"),
      paymentId: created.payment.id,
    });
    expect(sentAmounts.at(-1)).toEqual(money("700", "USD"));
    await expect(
      store.getResource<Payment>(tenantId, "payment", created.payment.id),
    ).resolves.toMatchObject({
      refundedAmount: money("2000", "USD"),
    });
  });
});
