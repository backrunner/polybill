import {
  arrayField,
  invalid,
  object,
  stringField,
  type CheckoutProvider,
  type JsonObject,
  type ProviderCheckoutCommand,
  type ProviderCheckoutLine,
  type ProviderCheckoutSnapshot,
  type ProviderContext,
} from "@polybill/adapter-kit";
import { compareMoney, parseIsoDateTime } from "@polybill/core";
import {
  assertFastSpringEnvironment,
  fastSpringCredentials,
  fastSpringId,
  fastSpringMoney,
  fastSpringRequest,
  fastSpringResult,
  provider,
  requestError,
  supportsFastSpringCurrency,
} from "./client.js";

export const orderTag = "polybill_order";
export const connectionTag = "polybill_connection";

const createOperation = "fastspring.checkout.create";
const readOperation = "fastspring.checkout.read";

export const fastSpringCheckout: CheckoutProvider = {
  async create(context, command) {
    const { checkoutPath } = fastSpringCredentials(context);
    const items = linesFor(command);
    const live = context.connection.environment === "live";
    const root = await fastSpringRequest(context, "POST", sessionsPath(checkoutPath), {
      live,
      orderTags: {
        ...command.metadata,
        [orderTag]: command.orderId,
        [connectionTag]: context.connection.id,
      },
      ...(command.externalCustomerId !== undefined
        ? { customer: { accountId: command.externalCustomerId } }
        : command.customerEmail === undefined
          ? {}
          : { customer: { billToContact: { email: command.customerEmail } } }),
      cart: { lineItems: items },
    });
    const snapshot = decode(context, checkoutPath, root, createOperation);
    const statuses = arrayField(root, "checkoutStatus", provider, createOperation);
    const tags = object(root.orderTags, provider, createOperation);
    if (
      snapshot.status !== "open" ||
      snapshot.url === undefined ||
      snapshot.total === undefined ||
      snapshot.total.currency !== command.total.currency ||
      compareMoney(snapshot.total, command.total) !== 0 ||
      tags[orderTag] !== command.orderId ||
      !statuses.includes("READY_FOR_CHECKOUT")
    )
      throw invalid(provider, createOperation);
    verifyCart(root, command.lines, snapshot.total.currency);
    return fastSpringResult(context, snapshot);
  },
  async get(context, externalId) {
    const { checkoutPath } = fastSpringCredentials(context);
    const root = await fastSpringRequest(
      context,
      "GET",
      `${sessionsPath(checkoutPath)}/${fastSpringId(externalId, readOperation)}`,
    );
    const snapshot = decode(context, checkoutPath, root, readOperation);
    if (snapshot.externalId !== externalId) throw invalid(provider, readOperation);
    return fastSpringResult(context, snapshot);
  },
};

function sessionsPath(checkoutPath: string): string {
  return `/v2/checkouts/${checkoutPath}/sessions`;
}

function linesFor(command: ProviderCheckoutCommand) {
  if (
    command.lines.length !== 1 ||
    command.discount !== undefined ||
    !supportsFastSpringCurrency(command.total.currency)
  )
    throw requestError("unsupported_capability", createOperation);
  return command.lines.map((line) => {
    const path = line.externalPriceId;
    if (
      !path ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(path) ||
      (line.price.kind !== "one_time" && line.price.kind !== "recurring") ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      (line.price.kind === "recurring" && line.quantity !== 1)
    )
      throw requestError("unsupported_capability", createOperation);
    return {
      productPath: path,
      quantity: line.quantity,
      quantityDefault: line.quantity,
      quantityBehavior: "LOCK",
    };
  });
}

function verifyCart(
  root: JsonObject,
  requested: readonly ProviderCheckoutLine[],
  currency: string,
) {
  const cart = object(root.cart, provider, createOperation);
  const rows = arrayField(cart, "lineItems", provider, createOperation);
  const line = requested[0];
  if (rows.length !== 1 || line === undefined) throw invalid(provider, createOperation);
  const item = object(rows[0], provider, createOperation);
  const price = object(item.price, provider, createOperation);
  const amount = fastSpringMoney(price.unitNetPrice, currency, createOperation);
  if (
    item.productPath !== line.externalPriceId ||
    item.quantity !== line.quantity ||
    item.quantityBehavior !== "LOCK" ||
    item.productType !== (line.price.kind === "recurring" ? "SUBSCRIPTION_PLAN" : "ONE_TIME") ||
    amount.currency !== line.unitAmount.currency ||
    compareMoney(amount, line.unitAmount) !== 0
  )
    throw invalid(provider, createOperation);
  if (line.price.kind === "recurring") {
    const subscription = object(item.subscription, provider, createOperation);
    const interval = object(subscription.billingFrequency, provider, createOperation);
    if (
      interval.intervalUnit !== line.price.interval.unit.toUpperCase() ||
      interval.intervalLength !== line.price.interval.count ||
      (typeof interval.intervalCount === "number" && interval.intervalCount > 0) ||
      (typeof subscription.trialDays === "number" && subscription.trialDays > 0)
    )
      throw invalid(provider, createOperation);
  }
}

function decode(
  context: ProviderContext,
  checkoutPath: string,
  root: JsonObject,
  operation: string,
): ProviderCheckoutSnapshot {
  assertFastSpringEnvironment(root, context, operation);
  const tags = object(root.orderTags, provider, operation);
  if (tags[connectionTag] !== context.connection.id) throw invalid(provider, operation);
  const externalId = fastSpringId(root.id, operation);
  const rawStatus = stringField(root, "status", provider, operation);
  const status =
    rawStatus === "OPEN" || rawStatus === "PENDING_ORDER"
      ? "open"
      : rawStatus === "COMPLETED"
        ? "complete"
        : rawStatus === "EXPIRED"
          ? "expired"
          : rawStatus === "CANCELLED"
            ? "canceled"
            : "unknown";
  const url =
    rawStatus === "OPEN" && root.checkoutUrls !== undefined
      ? hostedUrl(
          object(root.checkoutUrls, provider, operation).webcheckoutUrl,
          checkoutPath,
          context.connection.environment,
          operation,
        )
      : undefined;
  const cart = object(root.cart, provider, operation);
  const expiresAt =
    root.expires === undefined || root.expires === null
      ? undefined
      : parseFastSpringDate(stringField(root, "expires", provider, operation), operation);
  return {
    externalId,
    status,
    ...(url === undefined ? {} : { url }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    total: fastSpringMoney(cart.netTotal, root.currency, operation),
    rawStatus,
  };
}

function parseFastSpringDate(value: string, operation: string) {
  try {
    return parseIsoDateTime(value);
  } catch {
    throw invalid(provider, operation);
  }
}

function hostedUrl(
  value: unknown,
  checkoutPath: string,
  environment: ProviderContext["connection"]["environment"],
  operation: string,
): string {
  if (typeof value !== "string") throw invalid(provider, operation);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(provider, operation);
  }
  const storeId = checkoutPath.split("/")[0]?.toLowerCase();
  const host = url.hostname.toLowerCase();
  const allowed =
    storeId !== undefined &&
    (host === `${storeId}.onfastspring.com` ||
      (environment === "test" && host === `${storeId}.test.onfastspring.com`));
  if (url.protocol !== "https:" || !allowed || url.port || url.username || url.password)
    throw invalid(provider, operation);
  return value;
}
