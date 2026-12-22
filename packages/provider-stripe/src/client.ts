import {
  createHttpTransport,
  assertCredentialEnvironment,
  invalid,
  providerIdempotencyKey,
  type HttpResponse,
  type ProviderContext,
} from "@polybill/adapter-kit";
import { money, parseCurrency, PolybillError, type Money } from "@polybill/core";

const API = "https://api.stripe.com";
export const STRIPE_API_VERSION = "2025-08-27.basil";

export async function stripeRequest(
  context: ProviderContext,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: URLSearchParams,
): Promise<HttpResponse> {
  assertCredentialEnvironment(context, "stripe.authenticate");
  const apiKey = context.credentials.apiKey;
  if (apiKey === undefined || !matchesEnvironment(apiKey, context.connection.environment)) {
    throw new PolybillError("Stripe credential does not match the connection environment", {
      code: "authentication_failed",
      operation: "stripe.authenticate",
      provider: context.connection.provider,
      connectionId: context.connection.id,
      retryable: false,
    });
  }
  const key = await providerIdempotencyKey(context, method, path);
  const response = await createHttpTransport({
    fetch: context.fetch,
    provider: context.connection.provider,
    deadline: context.deadline,
    clock: context.clock,
  }).send({
    url: `${API}${path}`,
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Stripe-Version": STRIPE_API_VERSION,
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
      ...(body === undefined ? {} : { "Content-Type": "application/x-www-form-urlencoded" }),
    },
    ...(body === undefined ? {} : { body }),
  });
  if (response.status >= 400) throw stripeError(response.status, context);
  return response;
}

function matchesEnvironment(key: string, environment: "test" | "live"): boolean {
  return environment === "test" ? /^(sk|rk)_test_/.test(key) : /^(sk|rk)_live_/.test(key);
}

// Currencies where Stripe's integer wire unit differs from ISO-4217 minor units.
const unsupportedStripeCurrencies = new Set([
  "BHD",
  "IQD",
  "ISK",
  "JOD",
  "KWD",
  "LYD",
  "MGA",
  "OMR",
  "TND",
  "UGX",
]);

export function assertStripeCurrency(
  currency: string,
  operation: string,
  provider: ProviderContext["connection"]["provider"],
): void {
  if (unsupportedStripeCurrencies.has(currency.toUpperCase()))
    throw new PolybillError(`Stripe currency ${currency} uses a non-ISO minor-unit scale`, {
      code: "unsupported_capability",
      operation,
      provider,
      retryable: false,
    });
}

export function decodeStripeMoney(
  amount: unknown,
  rawCurrency: string,
  operation: string,
  provider: ProviderContext["connection"]["provider"],
): Money {
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0)
    throw invalid(provider, operation);
  let currency: ReturnType<typeof parseCurrency>;
  try {
    currency = parseCurrency(rawCurrency.toUpperCase());
  } catch {
    throw invalid(provider, operation);
  }
  assertStripeCurrency(currency, operation, provider);
  return money(String(amount), currency);
}

function stripeError(status: number, context: ProviderContext): PolybillError {
  const code =
    status === 401
      ? "authentication_failed"
      : status === 403
        ? "permission_denied"
        : status === 404
          ? "not_found"
          : status === 429
            ? "rate_limited"
            : status >= 500
              ? "provider_unavailable"
              : "invalid_request";
  return new PolybillError("Stripe rejected the request", {
    code,
    operation: "stripe.request",
    provider: context.connection.provider,
    connectionId: context.connection.id,
    retryable: status === 429 || status >= 500,
  });
}
