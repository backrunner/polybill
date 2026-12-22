import {
  assertHostedHttpsUrl,
  epochSecondsToIso,
  invalid,
  object,
  optionalString,
  stringField,
  type CheckoutProvider,
  type ProviderCheckoutCommand,
  type ProviderCheckoutSnapshot,
  type ProviderContext,
  type ProviderOperationResult,
} from "@polybill/adapter-kit";
import { PolybillError } from "@polybill/core";
import { assertStripeCurrency, decodeStripeMoney, stripeRequest } from "./client.js";
import {
  isManagedStripeObject,
  managedProvider,
  managedTermsRef,
  stripeManagedObject,
} from "./managed-scope.js";

const connectionMetadata = "polybill_connection";

export const stripeCheckout = checkoutFor("stripe");
export const stripeManagedCheckout = checkoutFor(managedProvider);

function checkoutFor(provider: "stripe" | typeof managedProvider): CheckoutProvider {
  function assertScope(context: ProviderContext): void {
    if (context.connection.provider !== provider)
      throw new PolybillError("Stripe checkout connection does not match the adapter", {
        code: "invalid_request",
        operation: "stripe.checkout.scope",
        provider,
        retryable: false,
      });
    if (provider === managedProvider) managedTermsRef(context);
  }

  return {
    async create(context, command) {
      assertScope(context);
      return create(context, command);
    },
    async get(context, externalId) {
      assertScope(context);
      const response = await stripeRequest(
        context,
        "GET",
        `/v1/checkout/sessions/${encodeURIComponent(externalId)}`,
      );
      const snapshot = decode(context, response.json());
      if (snapshot.externalId !== externalId) throw invalid(provider, "stripe.checkout.read");
      return result(context, snapshot);
    },
    async recoverByIdempotencyKey(context, key, command, attemptedAt) {
      assertScope(context);
      const age =
        attemptedAt === undefined ? NaN : Date.parse(context.clock.now()) - Date.parse(attemptedAt);
      if (
        context.idempotencyKey !== key ||
        !Number.isFinite(age) ||
        age < 0 ||
        age >= 23 * 60 * 60 * 1000
      )
        throw new PolybillError("Stripe checkout recovery is outside the safe idempotency window", {
          code: "outcome_unknown",
          operation: "stripe.checkout.recover",
          provider,
          retryable: false,
        });
      return create(context, command);
    },
  };
}

async function create(
  context: ProviderContext,
  command: ProviderCheckoutCommand,
): Promise<ProviderOperationResult<ProviderCheckoutSnapshot>> {
  assertStripeCurrency(
    command.total.currency,
    "stripe.checkout.create",
    context.connection.provider,
  );
  const body = encode(command, context.connection.provider);
  const managed = context.connection.provider === managedProvider;
  if (managed) {
    if (
      command.lines.length === 0 ||
      command.discount !== undefined ||
      command.lines.some(
        (line) =>
          !line.externalPriceId ||
          (line.price.kind !== "one_time" &&
            line.price.kind !== "recurring" &&
            line.price.kind !== "seat"),
      )
    )
      throw new PolybillError(
        "Managed Payments checkout requires mapped fixed or recurring prices",
        {
          code: "unsupported_capability",
          operation: "stripe.checkout.create",
          provider: managedProvider,
          retryable: false,
        },
      );
    body.set("managed_payments[enabled]", "true");
    body.set(`metadata[${connectionMetadata}]`, context.connection.id);
  }
  const value = (await stripeRequest(context, "POST", "/v1/checkout/sessions", body)).json();
  if (managed) {
    const root = object(value, managedProvider, "stripe.checkout.create");
    const totalDetails =
      typeof root.total_details === "object" &&
      root.total_details !== null &&
      !Array.isArray(root.total_details)
        ? object(root.total_details, managedProvider, "stripe.checkout.create")
        : undefined;
    const discountAmount = totalDetails?.amount_discount;
    if (
      root.client_reference_id !== command.orderId ||
      root.currency !== command.total.currency.toLowerCase() ||
      !Number.isSafeInteger(root.amount_subtotal) ||
      String(root.amount_subtotal) !== command.total.amount ||
      !Number.isSafeInteger(root.amount_total) ||
      Number(root.amount_total) < Number(root.amount_subtotal) ||
      (discountAmount !== undefined && discountAmount !== 0)
    )
      throw invalid(managedProvider, "stripe.checkout.create");
  }
  const snapshot = decode(context, value);
  if (managed && (snapshot.status !== "open" || snapshot.url === undefined))
    throw invalid(managedProvider, "stripe.checkout.create");
  return result(context, snapshot);
}

function encode(
  command: ProviderCheckoutCommand,
  provider: ProviderContext["connection"]["provider"],
): URLSearchParams {
  const body = new URLSearchParams({
    mode: command.lines.some(
      (line) =>
        line.price.kind === "recurring" ||
        line.price.kind === "seat" ||
        line.price.kind === "metered",
    )
      ? "subscription"
      : "payment",
    success_url: command.successUrl,
    cancel_url: command.cancelUrl,
    client_reference_id: command.orderId,
  });
  if (command.externalCustomerId !== undefined) body.set("customer", command.externalCustomerId);
  else if (command.customerEmail !== undefined) body.set("customer_email", command.customerEmail);
  if (command.discount !== undefined)
    body.set("discounts[0][coupon]", command.discount.externalDiscountId);
  for (const [key, value] of Object.entries(command.metadata)) body.set(`metadata[${key}]`, value);
  command.lines.forEach((line, index) => {
    const prefix = `line_items[${index}]`;
    body.set(`${prefix}[quantity]`, String(line.quantity));
    if (line.externalPriceId !== undefined) {
      body.set(`${prefix}[price]`, line.externalPriceId);
      return;
    }
    assertStripeCurrency(line.unitAmount.currency, "stripe.checkout.create", provider);
    body.set(`${prefix}[price_data][currency]`, line.unitAmount.currency.toLowerCase());
    body.set(`${prefix}[price_data][unit_amount]`, line.unitAmount.amount);
    body.set(`${prefix}[price_data][product_data][name]`, line.skuId);
    if (line.price.kind === "recurring" || line.price.kind === "seat") {
      body.set(`${prefix}[price_data][recurring][interval]`, line.price.interval.unit);
      body.set(
        `${prefix}[price_data][recurring][interval_count]`,
        String(line.price.interval.count),
      );
    }
  });
  return body;
}

function decode(context: ProviderContext, value: unknown): ProviderCheckoutSnapshot {
  const provider = context.connection.provider;
  const operation = "stripe.checkout.decode";
  const root =
    provider === managedProvider
      ? stripeManagedObject(context, value, operation)
      : object(value, provider, operation);
  if (provider === "stripe" && isManagedStripeObject(root)) throw invalid(provider, operation);
  if (root.livemode !== undefined && root.livemode !== (context.connection.environment === "live"))
    throw invalid(provider, operation);
  if (
    provider === managedProvider &&
    object(root.metadata, provider, operation)[connectionMetadata] !== context.connection.id
  )
    throw invalid(provider, operation);
  const externalPaymentId = optionalString(root, "payment_intent");
  const status = statusOf(optionalString(root, "status"));
  const expires = root.expires_at;
  const rawUrl = optionalString(root, "url");
  const url =
    rawUrl === undefined
      ? undefined
      : provider === managedProvider
        ? assertHostedHttpsUrl(
            rawUrl,
            provider,
            operation,
            (location) => location.origin === "https://checkout.stripe.com",
          )
        : assertHostedHttpsUrl(rawUrl, provider, operation);
  const currency = optionalString(root, "currency");
  // Managed Payments calculates tax at checkout; canonical total tracks pre-tax amount_subtotal.
  const canonicalAmount = provider === managedProvider ? root.amount_subtotal : root.amount_total;
  const total =
    canonicalAmount !== undefined && canonicalAmount !== null && currency !== undefined
      ? decodeStripeMoney(canonicalAmount, currency, operation, provider)
      : undefined;
  return {
    externalId: stringField(root, "id", provider, operation),
    externalSubscriptionIds:
      optionalString(root, "subscription") === undefined
        ? []
        : [stringField(root, "subscription", provider, operation)],
    ...(externalPaymentId === undefined ? {} : { externalPaymentId }),
    status,
    ...(url === undefined ? {} : { url }),
    ...(expires !== undefined && expires !== null
      ? { expiresAt: epochSecondsToIso(expires, provider, operation) }
      : {}),
    ...(total === undefined ? {} : { total }),
    rawStatus: optionalString(root, "status") ?? "unknown",
  };
}

function statusOf(value: string | undefined): ProviderCheckoutSnapshot["status"] {
  return value === "open" || value === "complete" || value === "expired" ? value : "unknown";
}

function result(
  context: ProviderContext,
  value: ProviderCheckoutSnapshot,
): ProviderOperationResult<ProviderCheckoutSnapshot> {
  return {
    value,
    evidence: {
      provider: context.connection.provider,
      environment: context.connection.environment,
      externalId: value.externalId,
      observedAt: context.clock.now(),
      rawStatus: value.rawStatus,
    },
    idempotency: "both",
    warnings: [],
  };
}
