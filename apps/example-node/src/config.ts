import type { ProviderAdapter, ResolvedCredentials } from "@polybill/adapter-kit";
import { parseId, type ConnectionRef, type ProviderName } from "@polybill/core";
import { createCreemAdapter } from "@polybill/provider-creem";
import { createDodoAdapter } from "@polybill/provider-dodo";
import { createFastSpringAdapter } from "@polybill/provider-fastspring";
import { createLemonSqueezyAdapter } from "@polybill/provider-lemonsqueezy";
import { createPaddleAdapter } from "@polybill/provider-paddle";
import { createPolarAdapter } from "@polybill/provider-polar";
import { createStripeAdapter, createStripeManagedPaymentsAdapter } from "@polybill/provider-stripe";
import { createWaffoAdapter } from "@polybill/provider-waffo";
import { createX402Adapter } from "@polybill/provider-x402";
import { providerName } from "@polybill/webhooks";

type ConfiguredProvider = Exclude<ProviderName, "fake">;

export interface NodeConfig {
  readonly port: number;
  readonly connection: ConnectionRef & { readonly provider: ConfiguredProvider };
  readonly credentials: ResolvedCredentials;
  readonly webhookSecret: string;
  readonly adapter: ProviderAdapter;
}

export function nodeConfig(env: NodeJS.ProcessEnv): NodeConfig {
  const tenantId = parseId<"TenantId">(env.POLYBILL_TENANT_ID ?? "ten_nodeexample", "ten");
  const provider = configuredProvider(env.POLYBILL_PROVIDER ?? "stripe");
  const rawEnv = env.POLYBILL_ENVIRONMENT ?? "test";
  if (rawEnv !== "test" && rawEnv !== "live")
    throw new TypeError("POLYBILL_ENVIRONMENT must be test or live");
  const environment = rawEnv;
  const port = Number(env.PORT ?? "8788");
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
    throw new TypeError("PORT is invalid");
  const webhookSecret =
    environment === "live"
      ? required(env.POLYBILL_WEBHOOK_SECRET, "POLYBILL_WEBHOOK_SECRET")
      : env.POLYBILL_WEBHOOK_SECRET || "replace-me";
  if (environment === "live" && webhookSecret === "replace-me")
    throw new TypeError("POLYBILL_WEBHOOK_SECRET cannot use the development placeholder in live");
  return {
    port,
    connection: {
      id: parseId<"ConnectionId">(env.POLYBILL_CONNECTION_ID ?? "conn_nodeexample", "conn"),
      tenantId,
      provider,
      environment,
    },
    credentials: credentials(env, provider, environment),
    webhookSecret,
    adapter: adapter(provider, env),
  };
}

function adapter(provider: ConfiguredProvider, env: NodeJS.ProcessEnv): ProviderAdapter {
  switch (provider) {
    case "stripe":
      return createStripeAdapter();
    case "stripe-managed-payments":
      return createStripeManagedPaymentsAdapter();
    case "fastspring":
      return createFastSpringAdapter();
    case "dodo":
      return createDodoAdapter();
    case "polar":
      return createPolarAdapter();
    case "creem":
      return createCreemAdapter();
    case "waffo":
      return createWaffoAdapter();
    case "lemonSqueezy":
      return createLemonSqueezyAdapter();
    case "paddle":
      return createPaddleAdapter();
    case "x402":
      return createX402Adapter({
        gateway: required(env.POLYBILL_X402_GATEWAY, "POLYBILL_X402_GATEWAY"),
        payTo: required(env.POLYBILL_X402_PAY_TO, "POLYBILL_X402_PAY_TO"),
        network: required(env.POLYBILL_X402_NETWORK, "POLYBILL_X402_NETWORK"),
        settlement: {
          kind: "fixed",
          pricingCurrency: "USD",
          atomicPerMinor: required(
            env.POLYBILL_X402_ATOMIC_PER_MINOR,
            "POLYBILL_X402_ATOMIC_PER_MINOR",
          ),
          acceptPegRisk: true,
        },
        trustedReceiptSigners: [
          required(env.POLYBILL_X402_RECEIPT_SIGNER, "POLYBILL_X402_RECEIPT_SIGNER"),
        ],
        minConfirmations: 1,
        nonceStore: memoryNonceStore(),
      });
  }
}

function configuredProvider(value: string): ConfiguredProvider {
  const name = providerName(value === "lemonSqueezy" ? "lemon-squeezy" : value);
  if (name !== undefined && name !== "fake") return name;
  throw new TypeError("POLYBILL_PROVIDER is invalid");
}

function credentials(
  env: NodeJS.ProcessEnv,
  provider: ConfiguredProvider,
  environment: ConnectionRef["environment"],
): ResolvedCredentials {
  if (environment === "live" && env.POLYBILL_API_KEY === "replace-me")
    throw new TypeError("POLYBILL_API_KEY cannot use the development placeholder in live");
  if (provider === "fastspring")
    return {
      environment,
      username: required(env.POLYBILL_FASTSPRING_USERNAME, "POLYBILL_FASTSPRING_USERNAME"),
      password: required(env.POLYBILL_API_KEY, "POLYBILL_API_KEY"),
      checkoutPath: required(
        env.POLYBILL_FASTSPRING_CHECKOUT_PATH,
        "POLYBILL_FASTSPRING_CHECKOUT_PATH",
      ),
      commercialTermsRef: required(
        env.POLYBILL_COMMERCIAL_TERMS_REF,
        "POLYBILL_COMMERCIAL_TERMS_REF",
      ),
    };
  if (provider === "stripe-managed-payments")
    return {
      apiKey: required(env.POLYBILL_API_KEY, "POLYBILL_API_KEY"),
      managedPaymentsTermsRef: required(
        env.POLYBILL_COMMERCIAL_TERMS_REF,
        "POLYBILL_COMMERCIAL_TERMS_REF",
      ),
    };
  const apiKey =
    environment === "live"
      ? required(env.POLYBILL_API_KEY, "POLYBILL_API_KEY")
      : env.POLYBILL_API_KEY || "replace-me";
  if (environment === "live" && apiKey === "replace-me")
    throw new TypeError("POLYBILL_API_KEY cannot use the development placeholder in live");
  return { apiKey };
}

function memoryNonceStore() {
  const values = new Map<string, number>();
  return {
    async putIfAbsent(key: string, expiresAtSeconds: number): Promise<boolean> {
      const now = Math.floor(Date.now() / 1000);
      const current = values.get(key);
      if (current !== undefined && current > now) return false;
      values.set(key, expiresAtSeconds);
      return true;
    },
  };
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) throw new TypeError(`${name} is required`);
  return value;
}
