import {
  invalid,
  object,
  optionalString,
  stringField,
  type CatalogProvider,
  type ProviderContext,
  type ProviderPriceSnapshot,
  type ProviderProductSnapshot,
} from "@polybill/adapter-kit";
import { PolybillError, type PriceModel } from "@polybill/core";
import { assertStripeCurrency, decodeStripeMoney, stripeRequest } from "./client.js";
import { stripeResult } from "./result.js";

export const stripeCatalog: CatalogProvider = {
  async createProduct(context, input) {
    const body = metadata(
      new URLSearchParams({
        name: input.name,
        ...(input.description === undefined ? {} : { description: input.description }),
      }),
      input.metadata,
    );
    return stripeResult(
      context,
      decodeProduct(context, (await stripeRequest(context, "POST", "/v1/products", body)).json()),
    );
  },
  async getProduct(context, externalId) {
    const snapshot = decodeProduct(
      context,
      (
        await stripeRequest(context, "GET", `/v1/products/${encodeURIComponent(externalId)}`)
      ).json(),
    );
    if (snapshot.externalId !== externalId) throw invalid("stripe", "stripe.product.read");
    return stripeResult(context, snapshot);
  },
  async updateProduct(context, externalId, input) {
    const body = metadata(
      new URLSearchParams({
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.description === undefined ? {} : { description: input.description }),
      }),
      input.metadata ?? {},
    );
    const snapshot = decodeProduct(
      context,
      (
        await stripeRequest(context, "POST", `/v1/products/${encodeURIComponent(externalId)}`, body)
      ).json(),
    );
    if (snapshot.externalId !== externalId) throw invalid("stripe", "stripe.product.update");
    return stripeResult(context, snapshot);
  },
  async archiveProduct(context, externalId) {
    const snapshot = decodeProduct(
      context,
      (
        await stripeRequest(
          context,
          "POST",
          `/v1/products/${encodeURIComponent(externalId)}`,
          new URLSearchParams({ active: "false" }),
        )
      ).json(),
    );
    if (snapshot.externalId !== externalId) throw invalid("stripe", "stripe.product.archive");
    return stripeResult(context, snapshot);
  },
  async createPrice(context, input) {
    const body = encodePrice(input.externalProductId, input.model, input.taxBehavior);
    for (const [key, value] of Object.entries(input.metadata)) body.set(`metadata[${key}]`, value);
    return stripeResult(
      context,
      decodePrice(context, (await stripeRequest(context, "POST", "/v1/prices", body)).json()),
    );
  },
  async getPrice(context, externalId) {
    const snapshot = decodePrice(
      context,
      (await stripeRequest(context, "GET", `/v1/prices/${encodeURIComponent(externalId)}`)).json(),
    );
    if (snapshot.externalId !== externalId) throw invalid("stripe", "stripe.price.read");
    return stripeResult(context, snapshot);
  },
  async retirePrice(context, externalId) {
    const snapshot = decodePrice(
      context,
      (
        await stripeRequest(
          context,
          "POST",
          `/v1/prices/${encodeURIComponent(externalId)}`,
          new URLSearchParams({ active: "false" }),
        )
      ).json(),
    );
    if (snapshot.externalId !== externalId) throw invalid("stripe", "stripe.price.retire");
    return stripeResult(context, snapshot);
  },
};

function encodePrice(product: string, model: PriceModel, taxBehavior: string): URLSearchParams {
  const body = new URLSearchParams({ product, tax_behavior: taxBehavior });
  if (model.kind === "free") {
    assertStripeCurrency(model.currency, "stripe.price.create", "stripe");
    body.set("currency", model.currency.toLowerCase());
    body.set("unit_amount", "0");
    return body;
  }
  if (model.kind === "custom" || model.kind === "metered")
    throw new PolybillError(
      "Stripe reusable price mapper does not support custom or metered models yet",
      {
        code: "unsupported_capability",
        operation: "stripe.price.create",
        provider: "stripe",
        retryable: false,
      },
    );
  assertStripeCurrency(model.unit.currency, "stripe.price.create", "stripe");
  body.set("currency", model.unit.currency.toLowerCase());
  body.set("unit_amount", model.unit.amount);
  if (model.kind === "recurring" || model.kind === "seat") {
    body.set("recurring[interval]", model.interval.unit);
    body.set("recurring[interval_count]", String(model.interval.count));
  }
  return body;
}

function decodeProduct(context: ProviderContext, value: unknown): ProviderProductSnapshot {
  const root = object(value, "stripe", "stripe.product.decode");
  if (root.livemode !== undefined && root.livemode !== (context.connection.environment === "live"))
    throw invalid("stripe", "stripe.product.decode");
  const active = root.active;
  const description = optionalString(root, "description");
  return {
    externalId: stringField(root, "id", "stripe", "stripe.product.decode"),
    name: stringField(root, "name", "stripe", "stripe.product.decode"),
    ...(description === undefined ? {} : { description }),
    status: active === true ? "active" : active === false ? "archived" : "unknown",
    rawStatus: String(active),
  };
}

function decodePrice(context: ProviderContext, value: unknown): ProviderPriceSnapshot {
  const root = object(value, "stripe", "stripe.price.decode");
  if (root.livemode !== undefined && root.livemode !== (context.connection.environment === "live"))
    throw invalid("stripe", "stripe.price.decode");
  const unit = decodeStripeMoney(
    root.unit_amount,
    stringField(root, "currency", "stripe", "stripe.price.decode"),
    "stripe.price.decode",
    "stripe",
  );
  const recurring = root.recurring;
  const model: PriceModel =
    recurring === null || recurring === undefined
      ? { kind: "one_time", unit }
      : recurringModel(recurring, unit);
  const active = root.active;
  return {
    externalId: stringField(root, "id", "stripe", "stripe.price.decode"),
    externalProductId: stringField(root, "product", "stripe", "stripe.price.decode"),
    model,
    status: active === true ? "active" : active === false ? "retired" : "unknown",
    rawStatus: String(active),
  };
}

function recurringModel(value: unknown, unit: ReturnType<typeof decodeStripeMoney>): PriceModel {
  const root = object(value, "stripe", "stripe.price.decode");
  const interval = stringField(root, "interval", "stripe", "stripe.price.decode");
  const count = root.interval_count;
  if (
    !["day", "week", "month", "year"].includes(interval) ||
    !Number.isSafeInteger(count) ||
    Number(count) < 1
  )
    throw invalid("stripe", "stripe.price.decode");
  return {
    kind: "recurring",
    unit,
    interval: { unit: interval as "day" | "week" | "month" | "year", count: Number(count) },
  };
}

function metadata(
  body: URLSearchParams,
  values: Readonly<Record<string, string>>,
): URLSearchParams {
  for (const [key, value] of Object.entries(values)) body.set(`metadata[${key}]`, value);
  return body;
}
