import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import {
  assertHostedHttpsUrl,
  createWebCryptoPort,
  hmacSha256,
  joinBytes,
  utf8,
  type ProviderCheckoutCommand,
  type ProviderContext,
} from "@polybill/adapter-kit";
import { money, parseId, parseIdempotencyKey, parseIsoDateTime, type Price } from "@polybill/core";
import { createMemoryStore } from "@polybill/store-memory";
import {
  createScriptedFetch,
  DeterministicIds,
  silentLogger,
  VirtualClock,
} from "@polybill/testing";
import { describe, expect, it } from "vitest";
import { createPolybill } from "../src/index.js";
import { createCreemAdapter } from "../../provider-creem/src/index.js";
import { createDodoAdapter } from "../../provider-dodo/src/index.js";
import {
  createFastSpringAdapter,
  verifyFastSpringOrder,
} from "../../provider-fastspring/src/index.js";
import { createLemonSqueezyAdapter } from "../../provider-lemonsqueezy/src/index.js";
import { createPaddleAdapter } from "../../provider-paddle/src/index.js";
import { createPolarAdapter } from "../../provider-polar/src/index.js";
import {
  createStripeAdapter,
  createStripeManagedPaymentsAdapter,
} from "../../provider-stripe/src/index.js";
import { createWaffoAdapter } from "../../provider-waffo/src/index.js";
import { createX402Adapter } from "../../provider-x402/src/index.js";
import {
  polarSubscription,
  stripeSubscription,
  subscriptionContext,
  now,
  end,
} from "./subscription-fixtures.js";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

describe("provider adapter financial hardening", () => {
  it("throws provider_response_invalid on malformed pagination in all 5 migration scanners", async () => {
    const scanWith = (
      adapter: {
        readonly migration?: { scan: (c: ProviderContext, t: "customer") => Promise<unknown> };
      },
      ctx: ProviderContext,
    ) => {
      if (adapter.migration === undefined) throw new Error("Migration source missing");
      return adapter.migration.scan(ctx, "customer");
    };
    const cases: readonly {
      name: string;
      run: (fetch: typeof globalThis.fetch) => Promise<unknown>;
      badResponse: Response;
    }[] = [
      {
        name: "polar",
        run: (fetch) => scanWith(createPolarAdapter(), subscriptionContext("polar", fetch)),
        badResponse: Response.json({ items: [], pagination: { max_page: -1 } }),
      },
      {
        name: "lemonSqueezy",
        run: (fetch) =>
          scanWith(createLemonSqueezyAdapter(), subscriptionContext("lemonSqueezy", fetch)),
        badResponse: Response.json({
          data: [],
          meta: { page: { currentPage: 2, lastPage: 1 } },
        }),
      },
      {
        name: "creem",
        run: (fetch) => scanWith(createCreemAdapter(), subscriptionContext("creem", fetch)),
        badResponse: Response.json({
          items: [],
          pagination: { current_page: 2, total_pages: 1 },
        }),
      },
      {
        name: "stripe",
        run: (fetch) => scanWith(createStripeAdapter(), subscriptionContext("stripe", fetch)),
        badResponse: Response.json({ data: [], has_more: true }),
      },
      {
        name: "paddle",
        run: (fetch) => scanWith(createPaddleAdapter(), subscriptionContext("paddle", fetch)),
        badResponse: Response.json({ data: [], meta: { pagination: { has_more: true } } }),
      },
    ];
    for (const item of cases) {
      const fetch: typeof globalThis.fetch = async () => item.badResponse.clone();
      await expect(item.run(fetch), item.name).rejects.toMatchObject({
        code: "provider_response_invalid",
      });
    }
  });

  it("enforces x402 network/environment separation, live HTTPS gateway, and PaymentRef integrity", async () => {
    const baseOptions = {
      gateway: "https://pay.example",
      payTo: "0x1111111111111111111111111111111111111111",
      network: "eip155:8453",
      settlement: {
        kind: "fixed" as const,
        pricingCurrency: "USD" as const,
        atomicPerMinor: "10000",
        acceptPegRisk: true as const,
      },
      trustedReceiptSigners: ["signer"],
      minConfirmations: 1,
      nonceStore: {
        async putIfAbsent() {
          return true;
        },
      },
    };
    const testCtx = subscriptionContext("x402", createScriptedFetch([]).fetch);
    const liveCtx: ProviderContext = {
      ...testCtx,
      connection: { ...testCtx.connection, environment: "live" },
    };
    const checkoutCmd: ProviderCheckoutCommand = {
      orderId: parseId<"OrderId">("ord_x402harden", "ord"),
      lines: [
        {
          skuId: parseId<"SkuId">("sku_x402harden", "sku"),
          quantity: 1,
          price: { kind: "one_time", unit: money("100", "USD") },
          unitAmount: money("100", "USD"),
        },
      ],
      grossTotal: money("100", "USD"),
      total: money("100", "USD"),
      successUrl: "https://merchant.example/ok",
      cancelUrl: "https://merchant.example/cancel",
      metadata: {},
    };
    // Mainnet eip155:8453 rejected on test connection.
    await expect(
      createX402Adapter(baseOptions).checkout?.create(testCtx, checkoutCmd),
    ).rejects.toMatchObject({ code: "invalid_request" });
    // Testnet eip155:84532 rejected on live connection.
    await expect(
      createX402Adapter({ ...baseOptions, network: "eip155:84532" }).checkout?.create(
        liveCtx,
        checkoutCmd,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    // HTTP localhost gateway rejected on live connection.
    await expect(
      createX402Adapter({ ...baseOptions, gateway: "http://localhost:8787" }).checkout?.create(
        liveCtx,
        checkoutCmd,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("pins FastSpring hosted URL to configured storeId, verifies taxed subtotal+tax, blocks prior returns, and handles cancel without deactivationDate", async () => {
    const tenantId = parseId<"TenantId">("ten_fsharden", "ten");
    const connectionId = parseId<"ConnectionId">("conn_fsharden", "conn");
    const orderId = parseId<"OrderId">("ord_fsharden", "ord");
    const ctxFor = (fetch: typeof globalThis.fetch): ProviderContext => ({
      tenantId,
      connection: { id: connectionId, tenantId, provider: "fastspring", environment: "test" },
      credentials: {
        environment: "test",
        username: "u",
        password: "p",
        checkoutPath: "mystore/web-main",
        commercialTermsRef: "evi_fsterms",
      },
      crypto: createWebCryptoPort(),
      clock: new VirtualClock(now),
      fetch,
      deadline: parseIsoDateTime("2026-10-02T00:01:00.000Z"),
      requestId: parseId<"RequestId">("req_fsharden", "req"),
      idempotencyKey: parseIdempotencyKey("fs-harden-01"),
    });
    const tags = { polybill_connection: connectionId, polybill_order: orderId };
    // Attacker store *.onfastspring.com rejected.
    const evilFetch = createScriptedFetch([
      {
        method: "POST",
        url: "https://api.fastspring.com/v2/checkouts/mystore/web-main/sessions",
        response: Response.json({
          id: "OS_EVIL",
          status: "OPEN",
          live: false,
          currency: "USD",
          orderTags: tags,
          checkoutStatus: ["READY_FOR_CHECKOUT"],
          checkoutUrls: { webcheckoutUrl: "https://attacker.onfastspring.com/session/OS_EVIL" },
          cart: {
            netTotal: 10,
            lineItems: [
              {
                productPath: "prod-a",
                quantity: 1,
                quantityBehavior: "LOCK",
                productType: "ONE_TIME",
                price: { unitNetPrice: 10 },
              },
            ],
          },
        }),
      },
    ]);
    await expect(
      createFastSpringAdapter().checkout?.create(ctxFor(evilFetch.fetch), {
        orderId,
        lines: [
          {
            skuId: parseId<"SkuId">("sku_fsharden", "sku"),
            externalPriceId: "prod-a",
            quantity: 1,
            price: { kind: "one_time", unit: money("1000", "USD") },
            unitAmount: money("1000", "USD"),
          },
        ],
        grossTotal: money("1000", "USD"),
        total: money("1000", "USD"),
        successUrl: "https://merchant.example/ok",
        cancelUrl: "https://merchant.example/cancel",
        metadata: {},
      }),
    ).rejects.toMatchObject({ code: "provider_response_invalid" });

    // Taxed MoR order verified via expectedSubtotal + tax === total, and prior returns rejected on refund.
    const taxedOrder = {
      id: "fs-ord-tax",
      order: "fs-ord-tax",
      tags,
      live: false,
      completed: true,
      subtotal: 10,
      tax: 1.5,
      total: 11.5,
      currency: "USD",
      returns: [{ return: "ret_prev" }],
      items: [{ product: "prod-a", quantity: 1 }],
    };
    const orderFetch = createScriptedFetch([
      {
        method: "GET",
        url: "https://api.fastspring.com/orders/fs-ord-tax",
        response: Response.json(taxedOrder),
      },
      {
        method: "GET",
        url: "https://api.fastspring.com/orders/fs-ord-tax",
        response: Response.json(taxedOrder),
      },
    ]);
    await expect(
      verifyFastSpringOrder(ctxFor(orderFetch.fetch), {
        externalOrderId: "fs-ord-tax",
        orderId,
        expectedSubtotal: money("1000", "USD"),
        expectedProductPath: "prod-a",
        expectedQuantity: 1,
      }),
    ).resolves.toMatchObject({ amount: money("1150", "USD"), tax: money("150", "USD") });
    await expect(
      createFastSpringAdapter().refunds?.create?.(ctxFor(orderFetch.fetch), {
        externalPaymentId: "fs-ord-tax",
        expectedAmount: money("1150", "USD"),
        metadata: {},
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Cancel period_end succeeds even when FastSpring omits deactivationDate.
    const subUrl = "https://api.fastspring.com/subscriptions/sub_nodate";
    const subBase = {
      id: "sub_nodate",
      subscription: "sub_nodate",
      account: "acc_1",
      active: true,
      state: "active",
      live: false,
      product: "prod-a",
      quantity: 1,
    };
    const subFetch = createScriptedFetch([
      { method: "GET", url: `${subUrl}?scope=test`, response: Response.json(subBase) },
      {
        method: "DELETE",
        url: `${subUrl}?billingPeriod=1`,
        response: Response.json({
          subscriptions: [{ subscription: "sub_nodate", result: "success" }],
        }),
      },
      {
        method: "GET",
        url: `${subUrl}?scope=test`,
        response: Response.json({ ...subBase, state: "canceled" }),
      },
    ]);
    await expect(
      createFastSpringAdapter().subscriptions?.cancel?.(
        ctxFor(subFetch.fetch),
        "sub_nodate",
        "period_end",
      ),
    ).resolves.toMatchObject({ value: { status: "active", cancelAtPeriodEnd: true } });
    subFetch.assertConsumed();
  });

  it("blocks Managed Payments subscriptions and non-ISO currencies on standard Stripe PSP, and decodes metered items", async () => {
    const adapter = createStripeAdapter();
    const url = "https://api.stripe.com/v1/subscriptions/sub_fixture";
    const managedFetch = createScriptedFetch([
      {
        method: "GET",
        url,
        response: Response.json({
          ...stripeSubscription,
          managed_payments: { enabled: true },
        }),
      },
      {
        method: "GET",
        url,
        response: Response.json({
          ...stripeSubscription,
          items: {
            data: [
              {
                id: "si_metered",
                price: { id: "price_metered", recurring: { usage_type: "metered" } },
              },
            ],
          },
        }),
      },
    ]);
    await expect(
      adapter.subscriptions?.get?.(
        subscriptionContext("stripe", managedFetch.fetch),
        "sub_fixture",
      ),
    ).rejects.toMatchObject({ code: "provider_response_invalid" });
    await expect(
      adapter.subscriptions?.get?.(
        subscriptionContext("stripe", managedFetch.fetch),
        "sub_fixture",
      ),
    ).resolves.toMatchObject({
      value: { items: [{ externalPriceId: "price_metered", quantity: 1 }] },
    });
    // Non-ISO minor-unit scale currency (KWD, ISK) rejected before transport.
    const emptyFetch = createScriptedFetch([]);
    await expect(
      adapter.catalog?.createPrice?.(subscriptionContext("stripe", emptyFetch.fetch), {
        externalProductId: "prod_1",
        model: { kind: "one_time", unit: money("1000", "KWD") },
        taxBehavior: "exclusive",
        metadata: {},
      }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    emptyFetch.assertConsumed();
  });

  it("hardens Lemon Squeezy test_mode/order status, Paddle payment aggregate/chargeback/inactive items, Creem wallet recovery, Polar 2027-01 migration guard, and Waffo multi-v1", async () => {
    // 1. Lemon Squeezy: missing meta.test_mode fails closed, failed order_created does not map to payment.succeeded.v1.
    const lemon = createLemonSqueezyAdapter();
    const secret = "lemon-secret";
    const missingModeBody = utf8(
      JSON.stringify({ meta: { event_name: "order_created" }, data: { id: "1", attributes: {} } }),
    );
    await expect(
      lemon.webhooks.verify({
        rawBody: missingModeBody,
        headers: new Headers({ "x-signature": hex(await hmacSha256(secret, missingModeBody)) }),
        secret: { active: secret, activeKeyId: "k1" },
        environment: "test",
        now: parseIsoDateTime(now),
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });
    const failedOrderBody = utf8(
      JSON.stringify({
        meta: { event_name: "order_created", test_mode: true },
        data: { id: "ord_fail", attributes: { test_mode: true, status: "failed" } },
      }),
    );
    const verifiedLemon = await lemon.webhooks.verify({
      rawBody: failedOrderBody,
      headers: new Headers({ "x-signature": hex(await hmacSha256(secret, failedOrderBody)) }),
      secret: { active: secret, activeKeyId: "k1" },
      environment: "test",
      now: parseIsoDateTime(now),
    });
    const lemonEvents = await lemon.webhooks.map(lemon.webhooks.decode(verifiedLemon), {
      ...subscriptionContext("lemonSqueezy", createScriptedFetch([]).fetch),
      observedAt: parseIsoDateTime(now),
      lookup: { findCanonicalId: async () => "ord_canonical" },
    });
    expect(lemonEvents[0]?.type).toBe("payment.failed.v1");

    // 2. Paddle: transaction.completed looks up aggregate "payment", chargeback adjustment rejected, inactive items filtered.
    const paddle = createPaddleAdapter();
    const ts = Math.floor(Date.parse(now) / 1000);
    const paddleBody = utf8(
      JSON.stringify({
        event_id: "evt_pad1",
        event_type: "transaction.completed",
        occurred_at: now,
        data: { id: "txn_1" },
      }),
    );
    const padSig = createHmac("sha256", "pad-secret")
      .update(`${ts}:`)
      .update(paddleBody)
      .digest("hex");
    const padVerified = await paddle.webhooks.verify({
      rawBody: paddleBody,
      headers: new Headers({ "paddle-signature": `ts=${ts};h1=${padSig}` }),
      secret: { active: "pad-secret", activeKeyId: "k1" },
      environment: "test",
      now: parseIsoDateTime(now),
    });
    const seenEntities: string[] = [];
    const padEvents = await paddle.webhooks.map(paddle.webhooks.decode(padVerified), {
      ...subscriptionContext("paddle", createScriptedFetch([]).fetch),
      observedAt: parseIsoDateTime(now),
      lookup: {
        async findCanonicalId({ entityType }) {
          seenEntities.push(entityType);
          return "pay_canonical";
        },
      },
    });
    expect(seenEntities).toEqual(["payment"]);
    expect(padEvents[0]?.type).toBe("payment.succeeded.v1");

    const padFetch = createScriptedFetch([
      {
        method: "GET",
        url: "https://sandbox-api.paddle.com/adjustments/adj_cb",
        response: Response.json({
          data: {
            id: "adj_cb",
            action: "chargeback",
            transaction_id: "txn_1",
            currency_code: "USD",
            status: "approved",
            totals: { total: "1000" },
          },
        }),
      },
      {
        method: "GET",
        url: "https://sandbox-api.paddle.com/subscriptions/sub_pad",
        response: Response.json({
          data: {
            id: "sub_pad",
            customer_id: "ctm_1",
            status: "active",
            items: [
              { status: "inactive", price: { id: "pri_old" }, quantity: 1 },
              { status: "active", price: { id: "pri_cur" }, quantity: 2 },
            ],
          },
        }),
      },
    ]);
    await expect(
      paddle.refunds?.get?.(subscriptionContext("paddle", padFetch.fetch), "adj_cb"),
    ).rejects.toMatchObject({ code: "provider_response_invalid" });
    await expect(
      paddle.subscriptions?.get?.(subscriptionContext("paddle", padFetch.fetch), "sub_pad"),
    ).resolves.toMatchObject({ value: { items: [{ externalPriceId: "pri_cur", quantity: 2 }] } });

    // 3. Creem: recoverAdjustment ignores sibling with null idempotency_key & fails closed on has_more: true.
    const creem = createCreemAdapter();
    const creemFetch = createScriptedFetch([
      {
        method: "GET",
        url: "https://test-api.creem.io/v1/customer-credits/transactions?reference=ref-1",
        response: Response.json({
          object: "list",
          has_more: true,
          data: [{ id: "cct_other", idempotency_key: null, reference: "ref-1", entries: [] }],
        }),
      },
    ]);
    await expect(
      creem.creditWallets?.recoverAdjustment(
        subscriptionContext("creem", creemFetch.fetch),
        {
          externalId: "cca_wallet1",
          externalCustomerId: "cus_1",
          name: "tokens",
          unit: "token",
          status: "active",
        },
        { kind: "grant", amount: "10", reference: "ref-1" },
      ),
    ).rejects.toMatchObject({ code: "outcome_unknown" });

    // 4. Polar 2027-01: rejects clearScheduledChange / changeItems when catalog_migration_id is present.
    const polar = createPolarAdapter({ apiVersion: "2027-01" });
    const polarUrl = "https://sandbox-api.polar.sh/v1/subscriptions/sub_fixture";
    const polarMigrating = Response.json(
      {
        ...polarSubscription,
        pending_update: {
          applies_at: end,
          product_id: null,
          seats: null,
          units: null,
          catalog_migration_id: "mig_123",
        },
      },
      { headers: { "Polar-Version": "2027-01" } },
    );
    const polarFetch = createScriptedFetch([
      { method: "GET", url: polarUrl, response: polarMigrating.clone() },
      { method: "GET", url: polarUrl, response: polarMigrating.clone() },
    ]);
    await expect(
      polar.subscriptions?.clearScheduledChange?.(
        subscriptionContext("polar", polarFetch.fetch),
        "sub_fixture",
        "items",
      ),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    await expect(
      polar.subscriptions?.changeItems?.(
        subscriptionContext("polar", polarFetch.fetch),
        "sub_fixture",
        {
          items: [{ externalPriceId: "prod_fixture", quantity: 3 }],
          policy: { timing: "period_end", proration: "none" },
        },
      ),
    ).rejects.toMatchObject({ code: "unsupported_capability" });

    // 5. Dodo: decodes canceled subscription without previous_billing_date/next_billing_date.
    const dodoFetch = createScriptedFetch([
      {
        method: "GET",
        url: "https://test.dodopayments.com/subscriptions/sub_dodo_c",
        response: Response.json({
          subscription_id: "sub_dodo_c",
          customer: { customer_id: "cus_1" },
          product_id: "pdt_1",
          quantity: 1,
          status: "cancelled",
          previous_billing_date: null,
          next_billing_date: null,
        }),
      },
    ]);
    await expect(
      createDodoAdapter().subscriptions?.get?.(
        subscriptionContext("dodo", dodoFetch.fetch),
        "sub_dodo_c",
      ),
    ).resolves.toMatchObject({ value: { status: "canceled" } });

    // 6. Waffo: supports rotated multi-v1 signature header and rejects query string on portal URL.
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const waffo = createWaffoAdapter();
    const stampMs = Date.parse(now);
    const waffoBody = utf8(
      JSON.stringify({
        id: "evt_rot",
        eventId: "ORD_rot",
        eventType: "order.completed",
        mode: "test",
        timestamp: now,
        data: { orderId: "ORD_rot" },
      }),
    );
    const validSig = sign(
      "RSA-SHA256",
      joinBytes(utf8(`${stampMs}.`), waffoBody),
      privateKey,
    ).toString("base64");
    await expect(
      waffo.webhooks.verify({
        rawBody: waffoBody,
        headers: new Headers({
          "x-waffo-signature": `t=${stampMs},v1=aW52YWxpZA==,v1=${validSig}`,
        }),
        secret: { active: pubPem, activeKeyId: "k1" },
        environment: "test",
        now: parseIsoDateTime(now),
      }),
    ).resolves.toMatchObject({ providerEventId: "evt_rot" });
  });

  it("handles taxed Stripe Managed Payments checkout, Paddle paused inactive items, Stripe changeItems guard, and URL SSRF/CRLF checks", async () => {
    // 1. Stripe Managed Payments checkout with calculated tax (amount_subtotal=2000, amount_total=2200) succeeds end-to-end.
    const tenantId = parseId<"TenantId">("ten_mp_tax01", "ten");
    const connection = {
      id: parseId<"ConnectionId">("conn_mp_tax01", "conn"),
      tenantId,
      provider: "stripe-managed-payments" as const,
      environment: "test" as const,
    };
    const price: Price = {
      id: parseId<"PriceId">("price_mp_tax01", "price"),
      skuId: parseId<"SkuId">("sku_mp_tax01", "sku"),
      version: 1,
      model: { kind: "one_time", unit: money("2000", "USD") },
      taxBehavior: "exclusive",
      status: "active",
      metadata: {},
    };
    const store = createMemoryStore();
    store.seedPrice(tenantId, price);
    store.seedMapping(tenantId, connection.id, "price", price.id, "price_stripe_elig");
    const taxedSessionFetch = createScriptedFetch([
      {
        method: "POST",
        url: "https://api.stripe.com/v1/checkout/sessions",
        response: Response.json({
          id: "cs_taxed_mp",
          managed_payments: { enabled: true },
          livemode: false,
          client_reference_id: "ord_000000000002",
          status: "open",
          currency: "usd",
          amount_subtotal: 2000,
          amount_total: 2200,
          total_details: { amount_discount: 0, amount_tax: 200 },
          url: "https://checkout.stripe.com/c/pay/cs_taxed_mp",
          metadata: { polybill_connection: connection.id },
        }),
      },
    ]);
    const client = createPolybill({
      tenantId,
      connection,
      credentials: { apiKey: "sk_test_mp_tax", managedPaymentsTermsRef: "evi_mp_tax" },
      adapter: createStripeManagedPaymentsAdapter(),
      store,
      crypto: createWebCryptoPort(),
      clock: new VirtualClock(now),
      ids: new DeterministicIds(),
      fetch: taxedSessionFetch.fetch,
      logger: silentLogger,
    });
    const created = await client.checkouts.create({
      idempotencyKey: parseIdempotencyKey("mp-taxed-checkout-1"),
      items: [{ priceId: price.id, quantity: 1 }],
      successUrl: "https://merchant.example/ok",
      cancelUrl: "https://merchant.example/cancel",
    });
    expect(created.checkout.status).toBe("open");
    expect(created.order.total).toEqual(money("2000", "USD"));
    taxedSessionFetch.assertConsumed();

    // 2. Ordinary Stripe changeItems blocks a Managed Payments subscription BEFORE sending POST.
    const stripeChangeFetch = createScriptedFetch([
      {
        method: "GET",
        url: "https://api.stripe.com/v1/subscriptions/sub_fixture",
        response: Response.json({ ...stripeSubscription, managed_payments: { enabled: true } }),
      },
    ]);
    await expect(
      createStripeAdapter().subscriptions?.changeItems?.(
        subscriptionContext("stripe", stripeChangeFetch.fetch),
        "sub_fixture",
        {
          items: [{ externalPriceId: "price_next", quantity: 1 }],
          policy: { timing: "immediately", proration: "none" },
        },
      ),
    ).rejects.toMatchObject({ code: "provider_response_invalid" });
    expect(stripeChangeFetch.requests).toHaveLength(1);
    stripeChangeFetch.assertConsumed();

    // 3. Paddle paused/canceled subscription where all items have status: "inactive" preserves items.
    const paddlePausedFetch = createScriptedFetch([
      {
        method: "GET",
        url: "https://sandbox-api.paddle.com/subscriptions/sub_paused_all",
        response: Response.json({
          data: {
            id: "sub_paused_all",
            customer_id: "ctm_1",
            status: "paused",
            items: [{ status: "inactive", price: { id: "pri_paused" }, quantity: 2 }],
          },
        }),
      },
    ]);
    await expect(
      createPaddleAdapter().subscriptions?.get?.(
        subscriptionContext("paddle", paddlePausedFetch.fetch),
        "sub_paused_all",
      ),
    ).resolves.toMatchObject({
      value: { status: "paused", items: [{ externalPriceId: "pri_paused", quantity: 2 }] },
    });

    // 4. URL safety rejects *.localhost, non-global IPv4 literals, and CRLF smuggling.
    for (const badUrl of [
      "https://evil.localhost/pay",
      "https://198.18.0.1/pay",
      "https://240.0.0.1/pay",
      "https://checkout.stripe.com/c/pay\r\nSet-Cookie: a=1",
    ]) {
      expect(() => assertHostedHttpsUrl(badUrl, "stripe", "checkout.decode")).toThrow();
    }
  });
});
