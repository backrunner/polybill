import { PolybillError, money, type Money, type PriceModel } from "@polybill/core";
import type { CreateCheckoutResult } from "./checkout.js";
import type { ProviderCheckoutCommand } from "@polybill/adapter-kit";
import type {
  CheckoutId,
  DiscountRedemptionId,
  EvidenceId,
  OrderId,
  PaymentId,
  IsoDateTime,
} from "@polybill/core";

export function fixedUnitAmount(model: PriceModel): Money {
  if (model.kind === "free") return money("0", model.currency);
  if (model.kind === "one_time" || model.kind === "recurring" || model.kind === "seat") {
    return model.unit;
  }
  throw invalidCheckout(`Price model ${model.kind} requires an explicit checkout strategy`);
}

export function validatedRedirectUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidCheckout("Checkout redirect URLs must be absolute HTTPS URLs");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.href.length > 2048
  ) {
    throw invalidCheckout("Checkout redirect URLs must be safe HTTPS URLs");
  }
  return url.href;
}

export function invalidCheckout(message: string): PolybillError {
  return new PolybillError(message, {
    code: "invalid_request",
    operation: "checkout.create",
    retryable: false,
  });
}

export function assertCheckoutItems(items: readonly { readonly quantity: number }[]): void {
  if (items.length === 0) throw invalidCheckout("Checkout must include at least one line item");
  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
      throw invalidCheckout("Checkout quantities must be positive safe integers");
    }
  }
}

export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite numbers cannot be canonicalized");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value !== "object")
    throw new TypeError(`Unsupported value type in canonical payload: ${typeof value}`);
  if (value instanceof Date)
    throw new TypeError("Date instances cannot be canonicalized; pass IsoDateTime strings");
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Readonly<Record<string, unknown>>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

export function parseStoredCheckoutResult(value: unknown): CreateCheckoutResult {
  if (
    typeof value !== "object" ||
    value === null ||
    !("checkout" in value) ||
    !("order" in value) ||
    !("payment" in value) ||
    !("provider" in value) ||
    !("warnings" in value)
  ) {
    throw new PolybillError("Stored idempotency result is invalid", {
      code: "provider_response_invalid",
      operation: "checkout.idempotency_replay",
      retryable: false,
    });
  }
  return value as unknown as CreateCheckoutResult;
}

export interface StoredPreparedCheckout {
  readonly attemptedAt?: IsoDateTime;
  readonly orderId: OrderId;
  readonly checkoutId: CheckoutId;
  readonly paymentId: PaymentId;
  readonly lines: ProviderCheckoutCommand["lines"];
  readonly discountReservationId?: DiscountRedemptionId;
  readonly commercialTermsRef?: EvidenceId;
  readonly evidenceId?: EvidenceId;
  readonly providerCommand: ProviderCheckoutCommand;
}

export function parseStoredPreparedCheckout(value: unknown): StoredPreparedCheckout {
  if (
    typeof value !== "object" ||
    value === null ||
    !("orderId" in value) ||
    !("checkoutId" in value) ||
    !("paymentId" in value) ||
    !("lines" in value) ||
    !("providerCommand" in value) ||
    typeof value.providerCommand !== "object" ||
    value.providerCommand === null ||
    !("total" in value.providerCommand)
  ) {
    throw new PolybillError("Stored recovery context is invalid", {
      code: "provider_response_invalid",
      operation: "checkout.recover",
      retryable: false,
    });
  }
  const providerCommand = value.providerCommand as unknown as Record<string, unknown>;
  return {
    ...(value as unknown as StoredPreparedCheckout),
    providerCommand: {
      ...(providerCommand as unknown as ProviderCheckoutCommand),
      grossTotal:
        "grossTotal" in providerCommand
          ? (providerCommand.grossTotal as ProviderCheckoutCommand["grossTotal"])
          : (providerCommand.total as ProviderCheckoutCommand["total"]),
    },
  };
}
