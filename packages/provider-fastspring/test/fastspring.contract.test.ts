import { createHmac } from "node:crypto";
import {
  createWebCryptoPort,
  type ProviderCheckoutCommand,
  type ProviderContext,
} from "@polybill/adapter-kit";
import { money, parseId, parseIdempotencyKey, parseIsoDateTime } from "@polybill/core";
import { createScriptedFetch, VirtualClock } from "@polybill/testing";
import { describe, expect, it } from "vitest";
import { createFastSpringAdapter, verifyFastSpringOrder } from "../src/index.js";

const tenantId = parseId<"TenantId">("ten_fastspring", "ten");
const connectionId = parseId<"ConnectionId">("conn_fastspring", "conn");
const orderId = parseId<"OrderId">("ord_fastspring", "ord");
const now = parseIsoDateTime("2026-11-22T00:00:00.000Z");
const amount = money("1250", "USD");
const tags = { polybill_connection: connectionId, polybill_order: orderId };
const api = "https://api.fastspring.com";
const sessions = `${api}/v2/checkouts/example/web-main/sessions`;
const command: ProviderCheckoutCommand = {
  orderId,
  lines: [
    {
      skuId: parseId<"SkuId">("sku_fastspring", "sku"),
      externalPriceId: "example-product",
      quantity: 1,
      price: { kind: "one_time", unit: amount },
      unitAmount: amount,
    },
  ],
  grossTotal: amount,
  total: amount,
  successUrl: "https://merchant.example/ok",
  cancelUrl: "https://merchant.example/cancel",
  metadata: { source: "fixture", polybill_order: "ord_other" },
};
const session = {
  id: "OS123ABC",
  status: "OPEN",
  live: false,
  currency: "USD",
  expires: "2026-11-23T00:00:00.000Z",
  orderTags: tags,
  checkoutStatus: ["READY_FOR_CHECKOUT"],
  checkoutUrls: { webcheckoutUrl: "https://example.onfastspring.com/checkout/session/OS123ABC" },
  cart: {
    netTotal: 12.5,
    lineItems: [
      {
        productPath: "example-product",
        quantity: 1,
        quantityBehavior: "LOCK",
        productType: "ONE_TIME",
        price: { unitNetPrice: 12.5 },
      },
    ],
  },
};
const order = {
  id: "fastspring-order",
  order: "fastspring-order",
  tags,
  live: false,
  completed: true,
  total: 12.5,
  currency: "USD",
  items: [{ product: "example-product", quantity: 1 }],
};
const orderProof = {
  externalOrderId: order.id,
  orderId,
  expectedTotal: amount,
  expectedProductPath: "example-product",
  expectedQuantity: 1,
};

function context(fetch: typeof globalThis.fetch): ProviderContext {
  return {
    tenantId,
    connection: { id: connectionId, tenantId, provider: "fastspring", environment: "test" },
    credentials: {
      environment: "test",
      username: "fixture",
      password: "secret",
      checkoutPath: "example/web-main",
      commercialTermsRef: "evi_fastspring_terms",
    },
    crypto: createWebCryptoPort(),
    clock: new VirtualClock(now),
    fetch,
    deadline: parseIsoDateTime("2026-11-22T00:01:00.000Z"),
    requestId: parseId<"RequestId">("req_fastspring", "req"),
    idempotencyKey: parseIdempotencyKey("fastspring-checkout-0001"),
  };
}

describe("FastSpring Sessions v2", () => {
  it("locks and validates a catalog quote and does a separate session read-back", async () => {
    const mock = createScriptedFetch([
      { method: "POST", url: sessions, response: Response.json(session, { status: 201 }) },
      {
        method: "GET",
        url: `${sessions}/OS123ABC`,
        response: Response.json({ ...session, status: "COMPLETED" }),
      },
    ]);
    const adapter = createFastSpringAdapter();
    const ctx = context(mock.fetch);
    expect((await adapter.getCapabilities(ctx)).commercialTerms).toMatchObject({
      sellerOfRecord: "provider",
    });
    const created = await adapter.checkout?.create(ctx, command);
    expect(created?.value).toMatchObject({ status: "open", total: amount });
    expect(created?.value.externalPaymentId).toBeUndefined();
    expect(mock.requests[0]?.headers.get("authorization")).toBe("Basic Zml4dHVyZTpzZWNyZXQ=");
    expect(await mock.requests[0]?.json()).toMatchObject({
      live: false,
      orderTags: { ...tags, source: "fixture" },
      cart: {
        lineItems: [
          {
            productPath: "example-product",
            quantity: 1,
            quantityDefault: 1,
            quantityBehavior: "LOCK",
          },
        ],
      },
    });
    const found = await adapter.checkout?.get(ctx, "OS123ABC");
    expect(found?.value).toMatchObject({ externalId: "OS123ABC", status: "complete" });
    expect(found?.value.externalPaymentId).toBeUndefined();
    expect(adapter.checkout?.recoverByIdempotencyKey).toBeUndefined();
    mock.assertConsumed();
  });

  it.each([
    { live: true },
    { currency: "EUR" },
    { orderTags: { ...tags, polybill_connection: "conn_other" } },
    { cart: { ...session.cart, netTotal: 12.51 } },
    { checkoutStatus: ["PRODUCTS_REQUIRED"] },
  ])("rejects a mismatched session response (%j)", async (fields) => {
    const mock = createScriptedFetch([
      { method: "POST", url: sessions, response: Response.json({ ...session, ...fields }) },
    ]);
    await expect(
      createFastSpringAdapter().checkout?.create(context(mock.fetch), command),
    ).rejects.toMatchObject({ code: "provider_response_invalid" });
    mock.assertConsumed();
  });

  it("refuses a credential environment mismatch and unsupported partial refunds before transport", async () => {
    const mock = createScriptedFetch([]);
    const ctx = context(mock.fetch);
    const adapter = createFastSpringAdapter();
    await expect(
      adapter.checkout?.create(
        { ...ctx, credentials: { ...ctx.credentials, environment: "live" } },
        command,
      ),
    ).rejects.toMatchObject({ code: "authentication_failed" });
    await expect(
      adapter.refunds?.create?.(ctx, { externalPaymentId: order.id, amount, metadata: {} }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("FastSpring authoritative order, return and subscription reads", () => {
  it("confirms the scoped order and issues a verified full return", async () => {
    const refund = {
      return: "return123",
      original: { order: order.id },
      totalReturn: 12.5,
      currency: "USD",
      live: false,
      completed: true,
      type: "RETURN",
      result: "success",
    };
    const mock = createScriptedFetch([
      { method: "GET", url: `${api}/orders/${order.id}`, response: Response.json(order) },
      { method: "GET", url: `${api}/orders/${order.id}`, response: Response.json(order) },
      { method: "POST", url: `${api}/returns`, response: Response.json({ returns: [refund] }) },
      {
        method: "GET",
        url: `${api}/returns/return123`,
        response: Response.json({ returns: [refund] }),
      },
      { method: "GET", url: `${api}/orders/${order.id}`, response: Response.json(order) },
    ]);
    const ctx = context(mock.fetch);
    const adapter = createFastSpringAdapter();
    await expect(verifyFastSpringOrder(ctx, orderProof)).resolves.toMatchObject({
      amount,
      completed: true,
    });
    await expect(
      adapter.refunds?.create?.(ctx, {
        externalPaymentId: order.id,
        expectedAmount: amount,
        metadata: {},
      }),
    ).resolves.toMatchObject({
      value: { externalId: "return123", externalPaymentId: order.id, status: "succeeded", amount },
    });
    expect(await mock.requests[2]?.json()).toEqual({
      returns: [{ order: order.id, refundType: "FULL" }],
    });
    await expect(adapter.refunds?.get?.(ctx, "return123")).resolves.toMatchObject({
      value: { amount },
    });
    mock.assertConsumed();
  });

  it("rejects a paid order from another connection and a full refund with a different balance", async () => {
    const mock = createScriptedFetch([
      {
        method: "GET",
        url: `${api}/orders/${order.id}`,
        response: Response.json({ ...order, tags: { ...tags, polybill_connection: "conn_other" } }),
      },
      { method: "GET", url: `${api}/orders/${order.id}`, response: Response.json(order) },
    ]);
    const ctx = context(mock.fetch);
    await expect(verifyFastSpringOrder(ctx, orderProof)).rejects.toMatchObject({
      code: "provider_response_invalid",
    });
    await expect(
      createFastSpringAdapter().refunds?.create?.(ctx, {
        externalPaymentId: order.id,
        expectedAmount: money("1200", "USD"),
        metadata: {},
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    mock.assertConsumed();
  });

  it("keeps a canceled active subscription active until the authoritative deactivation date", async () => {
    const sub = {
      id: "sub123",
      subscription: "sub123",
      account: "acc123",
      active: true,
      state: "active",
      live: false,
      product: "example-product",
      quantity: 1,
      addons: [],
    };
    const url = `${api}/subscriptions/sub123`;
    const effectiveAt = "2026-12-22T00:00:00.000Z";
    const mock = createScriptedFetch([
      { method: "GET", url: `${url}?scope=test`, response: Response.json(sub) },
      {
        method: "DELETE",
        url: `${url}?billingPeriod=1`,
        response: Response.json({ subscriptions: [{ subscription: "sub123", result: "success" }] }),
      },
      {
        method: "GET",
        url: `${url}?scope=test`,
        response: Response.json({
          ...sub,
          state: "canceled",
          deactivationDate: Date.parse(effectiveAt),
        }),
      },
    ]);
    await expect(
      createFastSpringAdapter().subscriptions?.cancel?.(
        context(mock.fetch),
        "sub123",
        "period_end",
      ),
    ).resolves.toMatchObject({
      value: {
        status: "active",
        cancelAtPeriodEnd: true,
        scheduledChange: { kind: "cancel", effectiveAt },
      },
    });
    mock.assertConsumed();
  });
});

describe("FastSpring webhook batch identity", () => {
  it("preserves member identity across reordered and overlapping batches, with key rotation", async () => {
    const completed = {
      id: "event-one",
      type: "order.completed",
      created: Date.parse(now),
      live: false,
      data: order,
    };
    const unknown = { id: "event-two", type: "new.event", live: false, data: {} };
    const adapter = createFastSpringAdapter();
    async function map(entries: readonly unknown[]) {
      const verified = await adapter.webhooks.verify(signed(entries, "old-fixture"));
      const ctx = context(createScriptedFetch([]).fetch);
      const events = await adapter.webhooks.map(adapter.webhooks.decode(verified), {
        tenantId,
        connection: ctx.connection,
        observedAt: now,
        lookup: {
          async findCanonicalId({ externalId }) {
            return externalId === order.id ? "pay_fastspring" : undefined;
          },
        },
      });
      expect(verified.keyId).toBe("old");
      return { verified, events };
    }
    const first = await map([completed, unknown]);
    const reordered = await map([unknown, completed]);
    const overlap = await map([completed]);
    expect(reordered.verified.deliveryKey).not.toBe(first.verified.deliveryKey);
    expect(reordered.events[1]?.id).toBe(first.events[0]?.id);
    expect(overlap.events[0]?.id).toBe(first.events[0]?.id);
    expect(first.events[0]).toMatchObject({
      type: "payment.succeeded.v1",
      data: { externalIds: { orderReference: orderId } },
    });
    expect(first.events[1]?.type).toBe("unmapped_provider_event.v1");
  });

  it("rejects mixed environments and any change to the signed bytes", async () => {
    const port = createFastSpringAdapter().webhooks;
    const event = { id: "event-one", type: "order.completed", live: false, data: order };
    const input = signed([event]);
    await expect(
      port.verify(signed([event, { ...event, id: "event-two", live: true }])),
    ).rejects.toMatchObject({ code: "signature_invalid" });
    const tampered = new TextEncoder().encode(new TextDecoder().decode(input.rawBody) + "\n");
    await expect(port.verify({ ...input, rawBody: tampered })).rejects.toMatchObject({
      code: "signature_invalid",
    });
  });
});

function signed(events: readonly unknown[], key = "active-fixture") {
  const rawBody = new TextEncoder().encode(JSON.stringify({ events }));
  const signature = createHmac("sha256", key).update(rawBody).digest("base64");
  return {
    rawBody,
    headers: new Headers({ "X-FS-Signature": signature }),
    secret: {
      active: "active-fixture",
      activeKeyId: "active",
      previous: "old-fixture",
      previousKeyId: "old",
    },
    now,
    environment: "test" as const,
  };
}
