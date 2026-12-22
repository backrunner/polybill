import { money, parseId, parseIdempotencyKey } from "@polybill/core";
import { createMemoryStore } from "@polybill/store-memory";
import { createScriptedFetch, DeterministicIds, VirtualClock } from "@polybill/testing";
import { expect, it } from "vitest";
import { createFastSpringAdapter } from "../../provider-fastspring/src/index.js";
import { createPolybill } from "../src/index.js";

it("keeps a dispatched FastSpring checkout unknown and never repeats its POST", async () => {
  const tenantId = parseId<"TenantId">("ten_fastcheckout", "ten");
  const connection = {
    id: parseId<"ConnectionId">("conn_fastcheckout", "conn"),
    tenantId,
    provider: "fastspring",
    environment: "test",
  } as const;
  const priceId = parseId<"PriceId">("price_fastcheckout", "price");
  const store = createMemoryStore();
  store.seedPrice(tenantId, {
    id: priceId,
    skuId: parseId<"SkuId">("sku_fastcheckout", "sku"),
    version: 1,
    model: { kind: "one_time", unit: money("1000", "USD") },
    taxBehavior: "exclusive",
    status: "active",
    metadata: {},
  });
  store.seedMapping(tenantId, connection.id, "price", priceId, "fixture-product");
  const mock = createScriptedFetch([
    {
      method: "POST",
      url: "https://api.fastspring.com/v2/checkouts/fixture/web-main/sessions",
      error: new Error("Response lost after dispatch"),
    },
  ]);
  const client = createPolybill({
    tenantId,
    connection,
    commercialPolicy: { sellerOfRecord: "provider_required" },
    adapter: createFastSpringAdapter(),
    credentials: {
      environment: "test",
      username: "fixture",
      password: "secret",
      checkoutPath: "fixture/web-main",
      commercialTermsRef: "evi_fastcheckout",
    },
    store,
    fetch: mock.fetch,
    ids: new DeterministicIds(),
    clock: new VirtualClock("2026-11-22T00:00:00.000Z"),
  });
  const command = {
    idempotencyKey: parseIdempotencyKey("fastspring-lost-checkout"),
    items: [{ priceId, quantity: 1 }],
    successUrl: "https://merchant.example/paid",
    cancelUrl: "https://merchant.example/canceled",
  };
  await expect(client.checkouts.create(command)).rejects.toMatchObject({
    code: "provider_unavailable",
  });
  await expect(client.checkouts.create(command)).rejects.toMatchObject({ code: "outcome_unknown" });
  expect(store.commits).toHaveLength(0);
  expect(mock.requests).toHaveLength(1);
  mock.assertConsumed();
});
