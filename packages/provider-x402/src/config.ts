import { PolybillError, type Environment } from "@polybill/core";
import type { NotifyNonceStore } from "x402-paysdk/merchant";

export interface X402AdapterOptions {
  readonly gateway: string;
  readonly payTo: string;
  readonly network: string;
  readonly expectedMerchantId?: string;
  readonly notifyUrl?: string;
  readonly settlement: {
    readonly kind: "fixed";
    readonly pricingCurrency: "USD";
    readonly atomicPerMinor: string;
    readonly acceptPegRisk: true;
  };
  readonly trustedReceiptSigners: readonly string[];
  readonly minConfirmations: number;
  readonly nonceStore: NotifyNonceStore;
  readonly expiresInSeconds?: number;
  readonly notifyToleranceSeconds?: number;
  readonly notifyMaxBodyBytes?: number;
}

const TESTNET_NETWORKS = new Set(["eip155:84532"]);
const MAINNET_NETWORKS = new Set(["eip155:8453"]);

export function assertX402Options(options: X402AdapterOptions): void {
  if (
    options.settlement.kind !== "fixed" ||
    options.settlement.pricingCurrency !== "USD" ||
    options.settlement.acceptPegRisk !== true
  )
    throw new TypeError("x402 fixed settlement requires explicit USD peg-risk acceptance");
  const gateway = new URL(options.gateway);
  if (gateway.username !== "" || gateway.password !== "")
    throw new TypeError("x402 gateway must not include credentials");
  if (
    (gateway.pathname !== "/" && gateway.pathname !== "") ||
    gateway.search !== "" ||
    gateway.hash !== ""
  )
    throw new TypeError("x402 gateway must be an origin without a path, query or fragment");
  if (gateway.protocol !== "https:" && !isLoopback(gateway))
    throw new TypeError("x402 gateway must use HTTPS outside local development");
  if (!/^[1-9][0-9]*$/.test(options.settlement.atomicPerMinor))
    throw new TypeError("x402 atomicPerMinor must be a positive integer string");
  positiveInteger(options.minConfirmations, "x402 minConfirmations");
  if (options.expiresInSeconds !== undefined)
    positiveInteger(options.expiresInSeconds, "x402 expiresInSeconds");
  if (options.notifyToleranceSeconds !== undefined)
    positiveInteger(options.notifyToleranceSeconds, "x402 notifyToleranceSeconds");
  if (options.notifyMaxBodyBytes !== undefined)
    positiveInteger(options.notifyMaxBodyBytes, "x402 notifyMaxBodyBytes");
  if (options.trustedReceiptSigners.length === 0)
    throw new TypeError("x402 requires at least one trusted receipt signer");
}

export function assertX402Environment(
  options: X402AdapterOptions,
  environment: Environment,
  operation: string,
): void {
  const gateway = new URL(options.gateway);
  if (environment === "live" && gateway.protocol !== "https:")
    throw new PolybillError("x402 live environment requires an HTTPS gateway", {
      code: "invalid_request",
      operation,
      provider: "x402",
      retryable: false,
    });
  const allowed = environment === "live" ? MAINNET_NETWORKS : TESTNET_NETWORKS;
  if (!allowed.has(options.network))
    throw new PolybillError("x402 network does not match the connection environment", {
      code: "invalid_request",
      operation,
      provider: "x402",
      retryable: false,
    });
}

export function assertX402RefUrl(
  value: string,
  gateway: string,
  environment: Environment,
  operation: string,
): string {
  if (/^x402pay:\/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?$/.test(value))
    return value;
  let parsed: URL;
  let base: URL;
  try {
    parsed = new URL(value);
    base = new URL(gateway);
  } catch {
    throw invalidRefUrl(operation);
  }
  if (
    parsed.origin !== base.origin ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (environment === "live" && parsed.protocol !== "https:")
  )
    throw invalidRefUrl(operation);
  return value;
}

function invalidRefUrl(operation: string): PolybillError {
  return new PolybillError("x402 payment reference URL failed origin validation", {
    code: "provider_response_invalid",
    operation,
    provider: "x402",
    retryable: false,
  });
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError(`${name} must be a positive safe integer`);
}

function isLoopback(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  );
}
