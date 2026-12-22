import {
  invalid,
  object,
  type JsonObject,
  type ProviderContext,
  type ProviderRefundSnapshot,
  type RefundProvider,
} from "@polybill/adapter-kit";
import { compareMoney } from "@polybill/core";
import {
  assertFastSpringEnvironment,
  fastSpringId,
  fastSpringMoney,
  fastSpringRequest,
  fastSpringResult,
  provider,
  requestError,
  singleFastSpringRecord,
} from "./client.js";
import { readOrder } from "./orders.js";

const createOperation = "fastspring.refund.create";
const readOperation = "fastspring.refund.read";

const reasons: Readonly<Record<string, string>> = {
  duplicate: "DUPLICATE_ORDER",
  fraudulent: "FRAUDULENT",
  requested_by_customer: "OTHER",
};

export const fastSpringRefunds: RefundProvider = {
  async create(context, input) {
    if (input.amount !== undefined || input.expectedAmount === undefined)
      throw requestError("unsupported_capability", createOperation);
    if (Object.keys(input.metadata).length !== 0)
      throw requestError("unsupported_capability", createOperation);
    const reason = input.reason === undefined ? undefined : reasons[input.reason];
    if (input.reason !== undefined && reason === undefined)
      throw requestError("unsupported_capability", createOperation);
    const order = await readOrder(context, input.externalPaymentId);
    if (order.hasReturns) throw requestError("conflict", createOperation);
    if (
      !order.completed ||
      order.amount.currency !== input.expectedAmount.currency ||
      compareMoney(order.amount, input.expectedAmount) !== 0 ||
      BigInt(order.amount.amount) <= 0n
    )
      throw requestError("invalid_request", createOperation);
    const root = await fastSpringRequest(context, "POST", "/returns", {
      returns: [
        { order: order.id, refundType: "FULL", ...(reason === undefined ? {} : { reason }) },
      ],
    });
    const value = decode(context, root, createOperation);
    if (
      value.externalPaymentId !== order.id ||
      value.amount.currency !== order.amount.currency ||
      compareMoney(value.amount, order.amount) !== 0
    )
      throw invalid(provider, createOperation);
    return fastSpringResult(context, value);
  },
  async get(context, externalId) {
    const root = await fastSpringRequest(
      context,
      "GET",
      `/returns/${fastSpringId(externalId, readOperation)}`,
    );
    const value = decode(context, root, readOperation);
    if (value.externalId !== externalId) throw invalid(provider, readOperation);
    await readOrder(context, value.externalPaymentId);
    return fastSpringResult(context, value);
  },
};

function decode(
  context: ProviderContext,
  root: JsonObject,
  operation: string,
): ProviderRefundSnapshot {
  const row = singleFastSpringRecord(root, "returns", operation);
  assertFastSpringEnvironment(row, context, operation);
  if (row.type !== "RETURN" || typeof row.completed !== "boolean")
    throw invalid(provider, operation);
  const original = object(row.original, provider, operation);
  return {
    externalId: fastSpringId(row.return, operation),
    externalPaymentId: fastSpringId(original.order, operation),
    amount: fastSpringMoney(row.totalReturn, row.currency, operation),
    rawStatus: row.completed ? "completed" : "processing",
    status: row.completed ? "succeeded" : "pending",
  };
}
