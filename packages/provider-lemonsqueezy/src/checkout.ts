import {
  assertHostedHttpsUrl,
  invalid,
  object,
  optionalString,
  providerIntegerAmount,
  providerNumericIdentifier,
  stringField,
  type CheckoutProvider,
  type ProviderCheckoutCommand,
  type ProviderCheckoutSnapshot,
  type ProviderContext,
  type ProviderOperationResult,
} from "@polybill/adapter-kit";
import { PolybillError, parseIsoDateTime } from "@polybill/core";
import { lemonRequest } from "./client.js";

export const lemonCheckout: CheckoutProvider = {
  async create(context, command) {
    return create(context, command);
  },
  async get(context, externalId) {
    const value = decode(
      context,
      (await lemonRequest(context, "GET", `/checkouts/${encodeURIComponent(externalId)}`)).json(),
    );
    if (value.externalId !== externalId)
      throw invalid("lemonSqueezy", "lemonSqueezy.checkout.read");
    return result(context, value);
  },
};

async function create(
  context: ProviderContext,
  command: ProviderCheckoutCommand,
): Promise<ProviderOperationResult<ProviderCheckoutSnapshot>> {
  const line = command.lines[0];
  const storeId = context.credentials.storeId;
  if (storeId === undefined)
    throw new PolybillError("Lemon Squeezy store ID is missing", {
      code: "authentication_failed",
      operation: "lemonSqueezy.checkout.create",
      provider: "lemonSqueezy",
      connectionId: context.connection.id,
      retryable: false,
    });
  if (
    command.discount !== undefined ||
    command.lines.length !== 1 ||
    line === undefined ||
    line.externalPriceId === undefined ||
    line.quantity !== 1
  )
    throw new PolybillError(
      "Lemon Squeezy checkout requires one mapped variant with quantity one",
      {
        code: "unsupported_capability",
        operation: "lemonSqueezy.checkout.create",
        provider: "lemonSqueezy",
        connectionId: context.connection.id,
        retryable: false,
      },
    );
  const body = {
    data: {
      type: "checkouts",
      attributes: {
        test_mode: context.connection.environment === "test",
        product_options: {
          redirect_url: command.successUrl,
          enabled_variants: [providerNumericIdentifier(line.externalPriceId, "lemonSqueezy")],
        },
        checkout_data: {
          ...(command.customerEmail === undefined ? {} : { email: command.customerEmail }),
          custom: { ...command.metadata, polybill_order_id: command.orderId },
        },
        ...(line.price.kind === "custom"
          ? {
              custom_price: providerIntegerAmount(
                line.unitAmount.amount,
                "lemonSqueezy",
                Number.MAX_SAFE_INTEGER,
                1,
              ),
            }
          : {}),
      },
      relationships: {
        store: { data: { type: "stores", id: storeId } },
        variant: { data: { type: "variants", id: line.externalPriceId } },
      },
    },
  };
  const value = decode(context, (await lemonRequest(context, "POST", "/checkouts", body)).json());
  return {
    ...result(context, value),
    warnings: [
      {
        code: "cancel_url_not_supported",
        message: "Lemon Squeezy checkout does not accept a distinct cancel URL",
      },
    ],
  };
}

function decode(context: ProviderContext, value: unknown): ProviderCheckoutSnapshot {
  const root = object(value, "lemonSqueezy", "lemonSqueezy.checkout.decode");
  const data = object(root.data, "lemonSqueezy", "lemonSqueezy.checkout.decode");
  const attributes = object(data.attributes, "lemonSqueezy", "lemonSqueezy.checkout.decode");
  if (attributes.test_mode !== (context.connection.environment === "test"))
    throw invalid("lemonSqueezy", "lemonSqueezy.checkout.decode");
  const rawUrl = optionalString(attributes, "url");
  const url =
    rawUrl === undefined
      ? undefined
      : assertHostedHttpsUrl(rawUrl, "lemonSqueezy", "lemonSqueezy.checkout.decode");
  const rawExpiresAt = optionalString(attributes, "expires_at");
  const expiresAt = rawExpiresAt === undefined ? undefined : parseIsoDateTime(rawExpiresAt);
  const expired =
    expiresAt !== undefined && Date.parse(expiresAt) <= Date.parse(context.clock.now());
  return {
    externalId: stringField(data, "id", "lemonSqueezy", "lemonSqueezy.checkout.decode"),
    status: expired ? "expired" : "open",
    ...(url === undefined ? {} : { url }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    rawStatus: expired ? "expired" : "created",
  };
}

function result(
  context: ProviderContext,
  value: ProviderCheckoutSnapshot,
): ProviderOperationResult<ProviderCheckoutSnapshot> {
  return {
    value,
    evidence: {
      provider: "lemonSqueezy",
      environment: context.connection.environment,
      externalId: value.externalId,
      observedAt: context.clock.now(),
      rawStatus: value.rawStatus,
    },
    idempotency: "polybill",
    warnings: [],
  };
}
