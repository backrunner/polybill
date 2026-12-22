import {
  invalid,
  object,
  optionalString,
  stringField,
  type ProviderRefundSnapshot,
  type RefundProvider,
} from "@polybill/adapter-kit";
import { PolybillError, money, parseCurrency } from "@polybill/core";
import { dodoRequest } from "./client.js";
import { dodoResult } from "./result.js";

export const dodoRefunds: RefundProvider = {
  async create(context, input) {
    if (input.amount !== undefined)
      throw new PolybillError("Dodo partial refunds require provider item IDs", {
        code: "unsupported_capability",
        operation: "dodo.refund.create",
        provider: "dodo",
        connectionId: context.connection.id,
        retryable: false,
      });
    const snapshot = decode(
      (
        await dodoRequest(context, "POST", "/refunds", {
          payment_id: input.externalPaymentId,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          metadata: input.metadata,
        })
      ).json(),
    );
    if (snapshot.externalPaymentId !== input.externalPaymentId)
      throw invalid("dodo", "dodo.refund.create");
    return dodoResult(context, snapshot);
  },
  async get(context, externalId) {
    const snapshot = decode(
      (await dodoRequest(context, "GET", `/refunds/${encodeURIComponent(externalId)}`)).json(),
    );
    if (snapshot.externalId !== externalId) throw invalid("dodo", "dodo.refund.read");
    return dodoResult(context, snapshot);
  },
};

function decode(value: unknown): ProviderRefundSnapshot {
  const root = object(value, "dodo", "dodo.refund.decode");
  const amount = root.amount;
  const currency = optionalString(root, "currency");
  if (!Number.isSafeInteger(amount) || Number(amount) < 0 || currency === undefined)
    throw invalid("dodo", "dodo.refund.decode");
  const rawStatus = stringField(root, "status", "dodo", "dodo.refund.decode");
  return {
    externalId: stringField(root, "refund_id", "dodo", "dodo.refund.decode"),
    externalPaymentId: stringField(root, "payment_id", "dodo", "dodo.refund.decode"),
    amount: money(String(amount), parseCurrency(currency.toUpperCase())),
    status:
      rawStatus === "succeeded" || rawStatus === "failed" || rawStatus === "pending"
        ? rawStatus
        : "unknown",
    rawStatus,
  };
}
