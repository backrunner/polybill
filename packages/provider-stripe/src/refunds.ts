import {
  invalid,
  object,
  stringField,
  type ProviderContext,
  type ProviderRefundSnapshot,
  type RefundProvider,
} from "@polybill/adapter-kit";
import { assertStripeCurrency, decodeStripeMoney, stripeRequest } from "./client.js";
import { stripeResult } from "./result.js";

export const stripeRefunds = {
  async create(context, input) {
    const body = new URLSearchParams({ payment_intent: input.externalPaymentId });
    const currencyToCheck = input.amount?.currency ?? input.expectedAmount?.currency;
    if (currencyToCheck !== undefined)
      assertStripeCurrency(currencyToCheck, "stripe.refund.create", context.connection.provider);
    if (input.amount !== undefined) body.set("amount", input.amount.amount);
    if (
      input.reason !== undefined &&
      ["duplicate", "fraudulent", "requested_by_customer"].includes(input.reason)
    )
      body.set("reason", input.reason);
    for (const [key, value] of Object.entries(input.metadata)) body.set(`metadata[${key}]`, value);
    const snapshot = decodeRefund(
      context,
      (await stripeRequest(context, "POST", "/v1/refunds", body)).json(),
    );
    if (snapshot.externalPaymentId !== input.externalPaymentId)
      throw invalid(context.connection.provider, "stripe.refund.create");
    return stripeResult(context, snapshot);
  },
  async get(context, externalId) {
    const snapshot = decodeRefund(
      context,
      (await stripeRequest(context, "GET", `/v1/refunds/${encodeURIComponent(externalId)}`)).json(),
    );
    if (snapshot.externalId !== externalId)
      throw invalid(context.connection.provider, "stripe.refund.read");
    return stripeResult(context, snapshot);
  },
} satisfies RefundProvider;

function decodeRefund(context: ProviderContext, value: unknown): ProviderRefundSnapshot {
  const provider = context.connection.provider;
  const operation = "stripe.refund.decode";
  const root = object(value, provider, operation);
  if (root.livemode !== undefined && root.livemode !== (context.connection.environment === "live"))
    throw invalid(provider, operation);
  const rawStatus = stringField(root, "status", provider, operation);
  return {
    externalId: stringField(root, "id", provider, operation),
    externalPaymentId: stringField(root, "payment_intent", provider, operation),
    amount: decodeStripeMoney(
      root.amount,
      stringField(root, "currency", provider, operation),
      operation,
      provider,
    ),
    status:
      rawStatus === "pending" ||
      rawStatus === "succeeded" ||
      rawStatus === "failed" ||
      rawStatus === "canceled"
        ? rawStatus
        : "unknown",
    rawStatus,
  };
}
