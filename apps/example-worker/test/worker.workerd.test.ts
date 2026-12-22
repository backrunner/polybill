import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWebCryptoPort } from "@polybill/adapter-kit";
import { parseId } from "@polybill/core";
import { createWebSecretCrypto, EntitlementService, VoucherService } from "@polybill/licensing";
import { D1LicensingStore, type D1DatabaseLike } from "@polybill/store-d1";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { SecureIdGenerator, systemClock } from "polybill";
import { afterEach, describe, expect, it } from "vitest";

const tenantId = parseId<"TenantId">("ten_workerexample", "ten");
const connectionId = parseId<"ConnectionId">("conn_workerexample", "conn");
const digestKey = new Uint8Array(32).fill(31);
const encryptionKey = new Uint8Array(32).fill(47);

describe("example Worker in workerd", () => {
  let miniflare: Miniflare | undefined;
  let temporary: string | undefined;

  afterEach(async () => {
    await miniflare?.dispose();
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true });
  });

  it("bundles and runs the standalone moderation exports without Node compatibility", async () => {
    temporary = await mkdtemp(join(tmpdir(), "polybill-moderation-"));
    await build({
      stdin: {
        resolveDir: fileURLToPath(new URL("..", import.meta.url)),
        contents: `
          import { createModeration } from "polybill/moderation";
          import { creemModeration } from "@polybill/provider-creem/moderation";
          const client = createModeration({
            provider: creemModeration,
            connection: { tenantId: ${JSON.stringify(tenantId)}, id: ${JSON.stringify(connectionId)}, provider: "creem", environment: "test" },
            credentials: { apiKey: "creem_test_fixture" },
            fetch: async (url, init) => {
              if (String(url) !== "https://test-api.creem.io/v1/moderation/prompt" || init.method !== "POST")
                return new Response(undefined, { status: 400 });
              const { prompt } = JSON.parse(init.body);
              return Response.json({
                id: "moderation_fixture",
                object: "moderation_result",
                prompt,
                decision: "flag",
                usage: { units: 0 },
              });
            },
          });
          export default {
            async fetch(request) {
              return Response.json(await client.screen({ text: await request.text() }));
            },
          };
        `,
      },
      outfile: join(temporary, "worker.mjs"),
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2023",
      conditions: ["workerd", "worker", "import"],
    });
    miniflare = new Miniflare({
      workers: [
        {
          config: {
            name: "moderation",
            compatibilityDate: "2026-12-01",
            manifest: {
              mainModule: "worker.mjs",
              modules: {
                "worker.mjs": {
                  type: "esm",
                  contents: await readFile(join(temporary, "worker.mjs"), "utf8"),
                },
              },
            },
          },
        },
      ],
    });
    const response = await miniflare.dispatchFetch("https://worker.test/moderation", {
      method: "POST",
      body: "An illustration of a lighthouse",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ decision: "flag", usageUnits: 0 });
  });

  it("ingests a signed webhook through Queue and serializes voucher redemption with a DO", async () => {
    temporary = await mkdtemp(join(tmpdir(), "polybill-worker-"));
    await bundleExampleWorker(temporary);
    miniflare = new Miniflare({
      workers: [
        {
          config: {
            name: "example-worker",
            compatibilityDate: "2026-12-01",
            manifest: {
              mainModule: "worker.mjs",
              modules: {
                "worker.mjs": {
                  type: "esm",
                  contents: await readFile(join(temporary, "worker.mjs"), "utf8"),
                },
              },
            },
            env: {
              POLYBILL_TENANT_ID: { type: "text", value: tenantId },
              POLYBILL_CONNECTION_ID: { type: "text", value: connectionId },
              POLYBILL_PROVIDER: { type: "text", value: "creem" },
              POLYBILL_ENVIRONMENT: { type: "text", value: "test" },
              POLYBILL_API_KEY: { type: "text", value: "creem_test_fixture_api_key" },
              POLYBILL_WEBHOOK_SECRET: { type: "text", value: "creem_fixture_webhook_secret" },
              POLYBILL_DIGEST_KEY: { type: "text", value: base64(digestKey) },
              POLYBILL_ENCRYPTION_KEY: { type: "text", value: base64(encryptionKey) },
              POLYBILL_DB: { type: "d1", id: "polybill-example-test" },
              POLYBILL_WEBHOOK_QUEUE: { type: "queue", name: "polybill-webhooks" },
              REDEMPTION_COORDINATOR: {
                type: "durable-object",
                worker: "example-worker",
                exportName: "VoucherRedemptionCoordinator",
              },
            },
            exports: {
              VoucherRedemptionCoordinator: {
                type: "durable-object",
                storage: "sqlite",
              },
            },
            triggers: [
              {
                type: "queue",
                name: "polybill-webhooks",
                maxBatchSize: 1,
                maxBatchTimeout: 1,
              },
            ],
          },
        },
      ],
    });
    const db = await miniflare.getD1Database("POLYBILL_DB");
    await applyMigrations(db);
    await db
      .prepare(
        "INSERT INTO polybill_mappings (tenant_id, connection_id, entity_type, entity_id, external_id, mapping_version, source) VALUES (?, ?, 'checkout', ?, ?, 1, 'created')",
      )
      .bind(tenantId, connectionId, "chk_workerexample", "checkout_external")
      .run();

    const body = JSON.stringify({
      id: "evt_workerexample",
      eventType: "checkout.completed",
      created_at: 1_787_616_000_000,
      object: { id: "checkout_external" },
    });
    const webhook = await miniflare.dispatchFetch(
      `https://worker.test/webhooks/polybill/creem/${connectionId}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "creem-signature": await hmacHex("creem_fixture_webhook_secret", body),
        },
        body,
      },
    );
    expect(webhook.status).toBe(202);
    await waitForApplied(db);
    const event = await db
      .prepare("SELECT payload FROM polybill_outbox WHERE event_id IS NOT NULL")
      .first<{ payload: string }>();
    expect(event).not.toBeNull();
    expect(JSON.parse(event?.payload ?? "{}")).toMatchObject({
      type: "checkout.completed.v1",
      aggregate: { type: "checkout", id: "chk_workerexample" },
    });

    const code = await issueVoucher(db);
    const responses = await Promise.all(
      ["redeem-worker-one", "redeem-worker-two"].map((idempotencyKey) =>
        miniflare?.dispatchFetch("https://worker.test/vouchers/redeem", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, idempotencyKey, beneficiaryRef: idempotencyKey }),
        }),
      ),
    );
    expect(responses.map((response) => response?.status).sort()).toEqual([200, 409]);
  });

  it.each(["fastspring", "stripe-managed-payments"] as const)(
    "runs %s capabilities and the signed webhook inbox in workerd",
    async (provider) => {
      temporary = await mkdtemp(join(tmpdir(), "polybill-payment-worker-"));
      await bundleExampleWorker(temporary);
      const secret = "worker_fixture_secret";
      miniflare = new Miniflare({
        workers: [
          {
            config: {
              name: "payment-worker",
              compatibilityDate: "2026-12-01",
              manifest: {
                mainModule: "worker.mjs",
                modules: {
                  "worker.mjs": {
                    type: "esm",
                    contents: await readFile(join(temporary, "worker.mjs"), "utf8"),
                  },
                },
              },
              env: {
                POLYBILL_TENANT_ID: { type: "text", value: tenantId },
                POLYBILL_CONNECTION_ID: { type: "text", value: connectionId },
                POLYBILL_PROVIDER: { type: "text", value: provider },
                POLYBILL_ENVIRONMENT: { type: "text", value: "test" },
                POLYBILL_API_KEY: {
                  type: "text",
                  value: provider === "fastspring" ? "fixture_password" : "sk_test_fixture",
                },
                POLYBILL_COMMERCIAL_TERMS_REF: { type: "text", value: "evi_worker_fixture" },
                POLYBILL_FASTSPRING_USERNAME: { type: "text", value: "fixture_user" },
                POLYBILL_FASTSPRING_CHECKOUT_PATH: { type: "text", value: "fixture/web-main" },
                POLYBILL_WEBHOOK_SECRET: { type: "text", value: secret },
                POLYBILL_DB: { type: "d1", id: "polybill-payment-worker-test" },
                POLYBILL_WEBHOOK_QUEUE: { type: "queue", name: "polybill-webhooks" },
              },
              exports: {
                VoucherRedemptionCoordinator: {
                  type: "durable-object",
                  storage: "sqlite",
                },
              },
              triggers: [
                {
                  type: "queue",
                  name: "polybill-webhooks",
                  maxBatchSize: 1,
                  maxBatchTimeout: 1,
                },
              ],
            },
          },
        ],
      });
      const db = await miniflare.getD1Database("POLYBILL_DB");
      await applyMigrations(db);
      const capabilities = await miniflare.dispatchFetch("https://worker.test/capabilities");
      expect(capabilities.status).toBe(200);
      expect(await capabilities.json()).toMatchObject({
        provider,
        commercialTerms: { sellerOfRecord: "provider" },
      });

      const timestamp = Math.floor(Date.now() / 1000);
      const body =
        provider === "fastspring"
          ? JSON.stringify({
              events: [
                {
                  id: "evt_payment_worker",
                  live: false,
                  type: "order.completed",
                  data: { order: "fs_order" },
                },
                { id: "evt_future_worker", live: false, type: "new.event", data: {} },
              ],
            })
          : JSON.stringify({
              id: "evt_payment_worker",
              livemode: false,
              type: "checkout.session.completed",
              data: { object: { id: "cs_worker", managed_payments: { enabled: true } } },
            });
      const signedHeaders: Record<string, string> =
        provider === "fastspring"
          ? { "x-fs-signature": createHmac("sha256", secret).update(body).digest("base64") }
          : {
              "stripe-signature": `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}`,
            };
      const url = `https://worker.test/webhooks/polybill/${provider}/${connectionId}`;
      const init = {
        method: "POST",
        headers: { ...signedHeaders, "content-type": "application/json" },
        body,
      };
      expect((await miniflare.dispatchFetch(url, init)).status).toBe(202);
      await waitForApplied(db);
      expect((await miniflare.dispatchFetch(url, init)).status).toBe(204);
      expect(await db.prepare("SELECT COUNT(*) AS count FROM polybill_outbox").first()).toEqual({
        count: provider === "fastspring" ? 2 : 1,
      });
    },
  );
});

async function bundleExampleWorker(directory: string): Promise<void> {
  await build({
    entryPoints: [new URL("../src/worker.ts", import.meta.url).pathname],
    outfile: join(directory, "worker.mjs"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2023",
    conditions: ["workerd", "worker", "import"],
  });
}

async function issueVoucher(db: D1DatabaseLike): Promise<string> {
  const crypto = createWebSecretCrypto({
    digestKey,
    activeEncryptionKeyId: "worker-v1",
    encryptionKeys: { "worker-v1": encryptionKey },
  });
  const common = {
    store: new D1LicensingStore(db),
    crypto,
    ids: new SecureIdGenerator(createWebCryptoPort()),
    clock: systemClock,
  };
  const policy = await new EntitlementService(common).createPolicy({
    tenantId,
    idempotencyKey: "worker-voucher-policy",
    benefit: "app:worker-access",
    revokeOn: "never",
    gracePeriodSeconds: 0,
  });
  const service = new VoucherService(common);
  const issued = await service.createBatch({
    tenantId,
    issuanceKey: "worker-voucher-issuance",
    prefix: "WORK",
    quantity: 1,
    maxUses: 1,
    benefit: {
      kind: "entitlement",
      policyId: policy.id,
    },
  });
  const code = issued.codes[0];
  if (code === undefined) throw new Error("Expected a voucher code");
  return code;
}

async function applyMigrations(db: D1DatabaseLike & { exec(query: string): Promise<unknown> }) {
  for (const name of [
    "0001_control_plane.sql",
    "0002_x402_nonce.sql",
    "0003_migration_leases.sql",
    "0004_reconciliation_checkpoints.sql",
    "0005_entitlements.sql",
    "0006_entitlement_beneficiaries.sql",
    "0007_discounts.sql",
    "0008_discount_redemptions.sql",
    "0009_inbox_scope.sql",
    "0010_migration_reports.sql",
    "0011_inbox_dispatch.sql",
    "0012_billing_workflows.sql",
    "0013_financial_hardening.sql",
  ]) {
    const sql = await readFile(
      new URL(`../../../packages/store-d1/migrations/${name}`, import.meta.url),
      "utf8",
    );
    await db.exec(
      sql
        .split(";")
        .map((statement) => statement.replace(/\s+/g, " ").trim())
        .filter((statement) => statement.length > 0)
        .map((statement) => `${statement};`)
        .join("\n"),
    );
  }
}

async function waitForApplied(db: D1DatabaseLike): Promise<void> {
  let last: { readonly state: string; readonly last_error_code: string | null } | null = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = await db
      .prepare("SELECT state, last_error_code FROM polybill_inbox WHERE connection_id = ?")
      .bind(connectionId)
      .first<{ state: string; last_error_code: string | null }>();
    if (last?.state === "applied") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Webhook queue did not apply the inbox record: ${JSON.stringify(last)}`);
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)),
  );
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64(value: Uint8Array): string {
  return Buffer.from(value).toString("base64");
}
