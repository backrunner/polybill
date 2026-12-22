import {
  arrayField,
  createHttpTransport,
  invalid,
  object,
  type JsonObject,
  type ProviderContext,
  type ProviderOperationResult,
} from "@polybill/adapter-kit";
import { money, parseId, PolybillError } from "@polybill/core";

export const provider = "fastspring";
export const apiVersion = "sessions-v2";

const checkoutPathPattern = /^[a-z0-9][a-z0-9-]*\/web-[a-z0-9][a-z0-9-]*$/i;
const credentialPattern = /^[\x21-\x7e]+$/;

export function fastSpringCredentials(context: ProviderContext) {
  const { username, password, checkoutPath, environment, commercialTermsRef } = context.credentials;
  if (
    context.connection.provider !== provider ||
    environment !== context.connection.environment ||
    !username ||
    username.includes(":") ||
    !credentialPattern.test(username) ||
    !password ||
    !credentialPattern.test(password) ||
    !checkoutPath ||
    !checkoutPathPattern.test(checkoutPath)
  )
    throw requestError("authentication_failed", "fastspring.authenticate");

  try {
    return {
      authorization: `Basic ${globalThis.btoa(`${username}:${password}`)}`,
      checkoutPath,
      evidenceRef: parseId<"EvidenceId">(commercialTermsRef, "evi"),
    };
  } catch {
    throw requestError("permission_denied", "fastspring.commercial_terms");
  }
}

export async function fastSpringRequest(
  context: ProviderContext,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: object,
): Promise<JsonObject> {
  const { authorization } = fastSpringCredentials(context);
  const transport = createHttpTransport({
    fetch: context.fetch,
    provider,
    deadline: context.deadline,
    clock: context.clock,
  });
  const response = await transport.send({
    url: `https://api.fastspring.com${path}`,
    method,
    headers: {
      Authorization: authorization,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const { status } = response;
  if (status >= 400) {
    const code =
      status === 401
        ? "authentication_failed"
        : status === 403
          ? "permission_denied"
          : status === 404
            ? "not_found"
            : status === 409
              ? "conflict"
              : status === 429
                ? "rate_limited"
                : status >= 500
                  ? "provider_unavailable"
                  : "invalid_request";
    throw requestError(code, "fastspring.request", status === 429 || status >= 500);
  }
  return object(response.json(), provider, "fastspring.response");
}

export function requestError(
  code: ConstructorParameters<typeof PolybillError>[1]["code"],
  operation: string,
  retryable = false,
): PolybillError {
  return new PolybillError("FastSpring operation did not match the reviewed contract", {
    code,
    operation,
    provider,
    retryable,
  });
}

export function fastSpringId(value: unknown, operation: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
    throw invalid(provider, operation);
  return value;
}

export function assertFastSpringEnvironment(
  root: JsonObject,
  context: ProviderContext,
  operation: string,
): void {
  if (root.live !== (context.connection.environment === "live")) throw invalid(provider, operation);
}

export function singleFastSpringRecord(
  root: JsonObject,
  key: "orders" | "subscriptions" | "returns",
  operation: string,
): JsonObject {
  if (root[key] === undefined && key !== "returns") {
    if (root.result !== undefined && root.result !== "success") throw invalid(provider, operation);
    return root;
  }
  const rows = arrayField(root, key, provider, operation);
  if (rows.length !== 1) throw invalid(provider, operation);
  const row = object(rows[0], provider, operation);
  if (row.result !== undefined && row.result !== "success") throw invalid(provider, operation);
  return row;
}

// FastSpring serializes major units as JSON numbers. Accept only reviewed ISO-4217 exponents.
const twoMinorDigits = new Set(
  "AED ARS AUD BRL CAD CHF CNY COP CZK DKK EUR GBP HKD HUF IDR INR MXN MYR NOK NZD PEN PHP PLN RON RUB SAR SEK SGD THB TRY TWD USD ZAR".split(
    " ",
  ),
);
const zeroMinorDigits = new Set(["CLP", "JPY", "KRW", "VND"]);

export function supportsFastSpringCurrency(currency: string): boolean {
  return twoMinorDigits.has(currency) || zeroMinorDigits.has(currency);
}

export function fastSpringMoney(amount: unknown, currency: unknown, operation: string) {
  if (
    typeof currency !== "string" ||
    !supportsFastSpringCurrency(currency) ||
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount < 0
  )
    throw invalid(provider, operation);
  const scale = twoMinorDigits.has(currency) ? 2 : 0;
  const parsed = /^(0|[1-9]\d{0,11})(?:\.(\d+))?$/.exec(String(amount));
  const whole = parsed?.[1];
  const fraction = parsed?.[2] ?? "";
  if (whole === undefined || fraction.length > scale) throw invalid(provider, operation);
  return money(BigInt(whole + fraction.padEnd(scale, "0")).toString(), currency);
}

export function fastSpringResult<
  T extends { readonly externalId: string; readonly rawStatus: string },
>(context: ProviderContext, value: T): ProviderOperationResult<T> {
  return {
    value,
    evidence: {
      provider,
      environment: context.connection.environment,
      externalId: value.externalId,
      rawStatus: value.rawStatus,
      observedAt: context.clock.now(),
    },
    idempotency: "polybill",
    warnings: [],
  };
}
