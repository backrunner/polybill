import { createHmac } from "node:crypto";
import {
  createWebCryptoPort,
  type ProviderCheckoutCommand,
  type ProviderContext,
} from "@polybill/adapter-kit";
import {
  money,
  parseId,
  parseIdempotencyKey,
  parseIsoDateTime,
  type ConnectionRef,
} from "@polybill/core";
import { createScriptedFetch, VirtualClock } from "@polybill/testing";
import { describe, expect, it } from "vitest";
import {
  createStripeAdapter,
  createStripeManagedPaymentsAdapter,
  readStripeManagedPayment,
  STRIPE_API_VERSION,
} from "../src/index.js";

const tenantId = parseId<"TenantId">("ten_managed", "ten");
const connection: ConnectionRef = {
  id: parseId<"ConnectionId">("conn_managed", "conn"),
  tenantId,
  provider: "stripe-managed-payments",
  environment: "test",
};
const now = parseIsoDateTime("2026-11-22T00:00:00.000Z");
const orderId = parseId<"OrderId">("ord_managed", "ord");
const amount = money("2000", "USD");
const command: ProviderCheckoutCommand = {
  orderId,
  total: amount,
  grossTotal: amount,
  lines: [
    {
      externalPriceId: "price_eligible",
      skuId: parseId<"SkuId">("sku_managed", "sku"),
      price: { kind: "one_time", unit: amount },
      unitAmount: amount,
      quantity: 1,
    },
  ],
  successUrl: "https://merchant.test/success",
  cancelUrl: "https://merchant.test/cancel",
  metadata: {},
};
const session = {
  id: "cs_test_managed",
  managed_payments: { enabled: true },
  livemode: false,
  client_reference_id: orderId,
  status: "open",
  currency: "usd",
  amount_subtotal: 2000,
  amount_total: 2000,
  url: "https://checkout.stripe.com/c/pay/cs_test_managed",
  metadata: { polybill_connection: connection.id },
};
const intent = {
  id: "pi_managed",
  managed_payments: { enabled: true },
  livemode: false,
  status: "succeeded",
  amount_received: 2200,
  currency: "usd",
  latest_charge: {
    payment_intent: "pi_managed",
    amount_captured: 2200,
    amount_refunded: 200,
    currency: "usd",
  },
};
const api = "https://api.stripe.com/v1";
const refundPreflight = `${api}/payment_intents/pi_managed?expand%5B%5D=latest_charge`;

function context(fetch: typeof globalThis.fetch): ProviderContext {
  return {
    tenantId,
    connection,
    credentials: { apiKey: "sk_test_fixture", managedPaymentsTermsRef: "evi_managed" },
    fetch,
    crypto: createWebCryptoPort(),
    clock: new VirtualClock(now),
    deadline: parseIsoDateTime("2026-11-22T00:01:00.000Z"),
    requestId: parseId<"RequestId">("req_managed", "req"),
    idempotencyKey: parseIdempotencyKey("stripe-managed-0001"),
  };
}

describe("Stripe Managed Payments checkout", () => {
  it("uses a distinct MoR connection and explicitly opts into Managed Payments", async () => {
    const mock = createScriptedFetch([
      { method: "POST", url: `${api}/checkout/sessions`, response: Response.json(session) },
      {
        method: "GET",
        url: `${api}/checkout/sessions/${session.id}`,
        response: Response.json({
          ...session,
          status: "complete",
          subscription: "sub_managed",
          url: null,
        }),
      },
      { method: "GET", url: `${api}/payment_intents/pi_managed`, response: Response.json(intent) },
    ]);
    const adapter = createStripeManagedPaymentsAdapter();
    const ctx = context(mock.fetch);
    const capabilities = await adapter.getCapabilities(ctx);
    expect(capabilities.commercialTerms).toMatchObject({
      model: "merchant_of_record",
      evidenceRef: "evi_managed",
      taxCalculation: "conditional",
    });
    expect(capabilities.capabilities["subscription.create"]?.support).toBe("unsupported");
    await expect(adapter.checkout?.create(ctx, command)).resolves.toMatchObject({
      evidence: { provider: "stripe-managed-payments" },
      value: { status: "open", total: amount },
    });
    const headers = mock.requests[0]?.headers;
    expect(headers?.get("stripe-version")).toBe(STRIPE_API_VERSION);
    expect(headers?.get("idempotency-key")).toMatch(/^pb_[a-f0-9]{64}$/);
    const form = new URLSearchParams(await mock.requests[0]?.text());
    expect(form.get("managed_payments[enabled]")).toBe("true");
    expect(form.get("line_items[0][price]")).toBe("price_eligible");
    expect(form.get("metadata[polybill_connection]")).toBe(connection.id);
    await expect(adapter.checkout?.get(ctx, session.id)).resolves.toMatchObject({
      value: { status: "complete", externalSubscriptionIds: ["sub_managed"] },
    });
    await expect(readStripeManagedPayment(ctx, intent.id)).resolves.toEqual({
      succeeded: true,
      amount: money("2200", "USD"),
    });
    mock.assertConsumed();
  });

  it.each([
    { managed_payments: { enabled: false } },
    { livemode: true },
    { amount_subtotal: 2100 },
    { metadata: { polybill_connection: "conn_other" } },
  ])("rejects mismatched Managed Payments checkout evidence (%j)", async (patch) => {
    const mock = createScriptedFetch([
      {
        method: "POST",
        url: `${api}/checkout/sessions`,
        response: Response.json({ ...session, ...patch }),
      },
    ]);
    await expect(
      createStripeManagedPaymentsAdapter().checkout?.create(context(mock.fetch), command),
    ).rejects.toMatchObject({ code: "provider_response_invalid" });
    mock.assertConsumed();
  });

  it("blocks missing eligibility, ordinary Stripe connections and inline prices before transport", async () => {
    const mock = createScriptedFetch([]);
    const ctx = context(mock.fetch);
    const adapter = createStripeManagedPaymentsAdapter();
    await expect(
      adapter.getCapabilities({ ...ctx, credentials: { apiKey: "sk_test_fixture" } }),
    ).rejects.toMatchObject({ code: "permission_denied" });
    await expect(
      adapter.checkout?.create(
        { ...ctx, connection: { ...connection, provider: "stripe" } },
        command,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(createStripeAdapter().checkout?.create(ctx, command)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(
      adapter.checkout?.create(ctx, {
        ...command,
        lines: command.lines.map(({ skuId, quantity, price, unitAmount }) => ({
          skuId,
          quantity,
          price,
          unitAmount,
        })),
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("Stripe Managed Payments lifecycle", () => {
  it("cancels only a verified Managed Payments subscription", async () => {
    const sub = {
      id: "sub_managed",
      customer: "cus_managed",
      livemode: false,
      managed_payments: { enabled: true },
      status: "active",
      cancel_at_period_end: false,
      items: {
        data: [
          {
            id: "si_1",
            quantity: 1,
            price: { id: "price_eligible" },
            current_period_end: 1797897600,
          },
        ],
      },
    };
    const url = `${api}/subscriptions/${sub.id}`;
    const mock = createScriptedFetch([
      { method: "GET", url, response: Response.json(sub) },
      { method: "POST", url, response: Response.json({ ...sub, cancel_at_period_end: true }) },
      { method: "GET", url, response: Response.json({ ...sub, managed_payments: null }) },
    ]);
    const adapter = createStripeManagedPaymentsAdapter();
    const ctx = context(mock.fetch);
    await expect(adapter.subscriptions?.cancel?.(ctx, sub.id, "period_end")).resolves.toMatchObject(
      { value: { status: "active", cancelAtPeriodEnd: true } },
    );
    await expect(adapter.subscriptions?.cancel?.(ctx, sub.id, "immediately")).rejects.toMatchObject(
      { code: "provider_response_invalid" },
    );
    mock.assertConsumed();
  });

  it("bounds full refunds to the scoped charge's unrefunded balance", async () => {
    const mock = createScriptedFetch([
      { method: "GET", url: refundPreflight, response: Response.json(intent) },
      {
        method: "POST",
        url: `${api}/refunds`,
        response: Response.json({
          id: "re_managed",
          payment_intent: intent.id,
          status: "succeeded",
          amount: 2000,
          currency: "usd",
        }),
      },
      { method: "GET", url: refundPreflight, response: Response.json(intent) },
    ]);
    const adapter = createStripeManagedPaymentsAdapter();
    const ctx = context(mock.fetch);
    await expect(
      adapter.refunds?.create?.(ctx, {
        externalPaymentId: intent.id,
        expectedAmount: amount,
        metadata: {},
      }),
    ).resolves.toMatchObject({ value: { amount, status: "succeeded" } });
    const form = new URLSearchParams(await mock.requests[1]?.text());
    expect(form.get("payment_intent")).toBe(intent.id);
    expect(form.get("amount")).toBe("2000");
    await expect(
      adapter.refunds?.create?.(ctx, {
        externalPaymentId: intent.id,
        expectedAmount: money("1999", "USD"),
        metadata: {},
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    mock.assertConsumed();
  });

  it("maps only signed events attributed to the configured Stripe product line", async () => {
    const adapter = createStripeManagedPaymentsAdapter();
    const ordinary = { ...session, managed_payments: null };
    async function eventType(data: unknown) {
      const raw = JSON.stringify({
        id: "evt_managed",
        livemode: false,
        type: "checkout.session.completed",
        data: { object: data },
      });
      const timestamp = Date.parse(now) / 1000;
      const secret = "whsec_managed";
      const signature = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
      const verified = await adapter.webhooks.verify({
        rawBody: new TextEncoder().encode(raw),
        headers: new Headers({ "stripe-signature": `t=${timestamp},v1=${signature}` }),
        secret: { active: secret, activeKeyId: "managed" },
        environment: "test",
        now,
      });
      expect(verified.deliveryKey).toBe("stripe-managed-payments:evt_managed");
      return (
        await adapter.webhooks.map(adapter.webhooks.decode(verified), {
          tenantId,
          connection,
          observedAt: now,
          lookup: {
            async findCanonicalId() {
              return "chk_managed";
            },
          },
        })
      )[0]?.type;
    }
    expect(await eventType(session)).toBe("checkout.completed.v1");
    expect(await eventType(ordinary)).toBe("unmapped_provider_event.v1");
  });
});
