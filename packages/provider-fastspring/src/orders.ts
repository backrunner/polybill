import { arrayField, invalid, object, type ProviderContext } from "@polybill/adapter-kit";
import { addMoney, compareMoney, money, parseId, type Money, type OrderId } from "@polybill/core";
import { connectionTag, orderTag } from "./checkout.js";
import {
  assertFastSpringEnvironment,
  fastSpringId,
  fastSpringMoney,
  fastSpringRequest,
  provider,
  requestError,
  singleFastSpringRecord,
} from "./client.js";

const operation = "fastspring.order.read";

export async function verifyFastSpringOrder(
  context: ProviderContext,
  input: {
    readonly externalOrderId: string;
    readonly orderId: OrderId;
    readonly expectedTotal?: Money;
    readonly expectedSubtotal?: Money;
    readonly expectedProductPath: string;
    readonly expectedQuantity: number;
  },
) {
  if (input.expectedTotal === undefined && input.expectedSubtotal === undefined)
    throw requestError("invalid_request", operation);
  const { id, orderId, completed, amount, subtotal, tax, items } = await readOrder(
    context,
    input.externalOrderId,
  );
  if (items.length !== 1) throw invalid(provider, operation);
  const item = object(items[0], provider, operation);
  const totalMatches =
    input.expectedTotal === undefined ||
    (amount.currency === input.expectedTotal.currency &&
      compareMoney(amount, input.expectedTotal) === 0);
  const zeroTax = money("0", amount.currency);
  const subtotalMatches =
    input.expectedSubtotal === undefined ||
    (subtotal !== undefined &&
      subtotal.currency === input.expectedSubtotal.currency &&
      compareMoney(subtotal, input.expectedSubtotal) === 0 &&
      compareMoney(addMoney(subtotal, tax ?? zeroTax), amount) === 0);
  if (
    orderId !== input.orderId ||
    !totalMatches ||
    !subtotalMatches ||
    item.product !== input.expectedProductPath ||
    item.quantity !== input.expectedQuantity ||
    item.isAddon === true
  )
    throw invalid(provider, operation);
  return {
    orderId,
    completed,
    amount,
    ...(subtotal === undefined ? {} : { subtotal }),
    ...(tax === undefined ? {} : { tax }),
    evidence: {
      provider,
      environment: context.connection.environment,
      externalId: id,
      observedAt: context.clock.now(),
    },
  };
}

export async function readOrder(context: ProviderContext, externalId: string) {
  const root = await fastSpringRequest(
    context,
    "GET",
    `/orders/${fastSpringId(externalId, operation)}`,
  );
  const row = singleFastSpringRecord(root, "orders", operation);
  assertFastSpringEnvironment(row, context, operation);
  const tags = object(row.tags, provider, operation);
  if (
    row.id !== externalId ||
    row.order !== externalId ||
    tags[connectionTag] !== context.connection.id ||
    typeof row.completed !== "boolean" ||
    (row.returns !== undefined && !Array.isArray(row.returns))
  )
    throw invalid(provider, operation);
  let orderId: OrderId;
  try {
    orderId = parseId<"OrderId">(tags[orderTag], "ord");
  } catch {
    throw requestError("provider_response_invalid", operation);
  }
  return {
    id: externalId,
    orderId,
    completed: row.completed,
    amount: fastSpringMoney(row.total, row.currency, operation),
    ...(row.subtotal === undefined
      ? {}
      : { subtotal: fastSpringMoney(row.subtotal, row.currency, operation) }),
    ...(row.tax === undefined ? {} : { tax: fastSpringMoney(row.tax, row.currency, operation) }),
    hasReturns: Array.isArray(row.returns) && row.returns.length > 0,
    items: arrayField(row, "items", provider, operation),
  };
}
