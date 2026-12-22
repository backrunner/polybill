import {
  invalid,
  object,
  stringField,
  type ProviderContext,
  type ProviderSubscriptionSnapshot,
  type SubscriptionProvider,
} from "@polybill/adapter-kit";
import { parseIsoDateTime } from "@polybill/core";
import { connectionTag } from "./checkout.js";
import {
  assertFastSpringEnvironment,
  fastSpringId,
  fastSpringRequest,
  fastSpringResult,
  provider,
  requestError,
  singleFastSpringRecord,
} from "./client.js";

const readOperation = "fastspring.subscription.read";
const cancelOperation = "fastspring.subscription.cancel";

export const fastSpringSubscriptions: SubscriptionProvider = {
  async get(context, externalId) {
    return fastSpringResult(context, await readSubscription(context, externalId));
  },
  async cancel(context, externalId, timing) {
    const current = await readSubscription(context, externalId);
    if (
      current.status === "canceled" ||
      (timing === "period_end" &&
        (current.cancelAtPeriodEnd || current.scheduledChange?.kind === "cancel"))
    )
      return fastSpringResult(context, current);
    if (current.status === "unknown") throw invalid(provider, cancelOperation);
    const query = new URLSearchParams({ billingPeriod: timing === "immediately" ? "0" : "1" });
    const root = await fastSpringRequest(
      context,
      "DELETE",
      `${subscriptionPath(externalId)}?${query}`,
    );
    const reply = singleFastSpringRecord(root, "subscriptions", cancelOperation);
    if (reply.subscription !== externalId || reply.result !== "success")
      throw invalid(provider, cancelOperation);
    const updated = await readSubscription(context, externalId);
    if (
      updated.status !== "canceled" &&
      (timing === "immediately" ||
        (!updated.cancelAtPeriodEnd && updated.scheduledChange?.kind !== "cancel"))
    )
      throw requestError("outcome_unknown", cancelOperation, true);
    return fastSpringResult(context, updated);
  },
};

function subscriptionPath(externalId: string) {
  return `/subscriptions/${fastSpringId(externalId, readOperation)}`;
}

async function readSubscription(
  context: ProviderContext,
  externalId: string,
): Promise<ProviderSubscriptionSnapshot> {
  const query = new URLSearchParams({ scope: context.connection.environment });
  const root = await fastSpringRequest(context, "GET", `${subscriptionPath(externalId)}?${query}`);
  const row = singleFastSpringRecord(root, "subscriptions", readOperation);
  assertFastSpringEnvironment(row, context, readOperation);
  if (row.id !== externalId || row.subscription !== externalId || typeof row.active !== "boolean")
    throw invalid(provider, readOperation);
  if (row.tags !== undefined) {
    const tags = object(row.tags, provider, readOperation);
    if (tags[connectionTag] !== context.connection.id) throw invalid(provider, readOperation);
  }
  if (row.addons !== undefined && (!Array.isArray(row.addons) || row.addons.length > 0))
    throw requestError("unsupported_capability", readOperation);
  const quantity = row.quantity;
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1)
    throw invalid(provider, readOperation);
  const rawStatus = stringField(row, "state", provider, readOperation);
  const status = statusOf(rawStatus, row.active);
  const cancelAtPeriodEnd = rawStatus === "canceled" && row.active;
  const scheduledAt = cancelAtPeriodEnd ? maybeDate(row.deactivationDate) : undefined;
  return {
    externalId,
    externalCustomerId: fastSpringId(row.account, readOperation),
    status,
    items: [
      {
        externalPriceId: stringField(row, "product", provider, readOperation),
        quantity,
      },
    ],
    cancelAtPeriodEnd,
    ...(scheduledAt === undefined
      ? {}
      : {
          scheduledChange: { kind: "cancel", effectiveAt: scheduledAt },
        }),
    rawStatus,
  };
}

function statusOf(state: string, active: boolean): ProviderSubscriptionSnapshot["status"] {
  if (state === "trial" && active) return "trialing";
  if (state === "overdue") return "past_due";
  if (state === "deactivated" && !active) return "canceled";
  if (state === "canceled") return active ? "active" : "canceled";
  if (state === "active" && active) return "active";
  if (state === "paused") return "paused";
  return "unknown";
}

function maybeDate(value: unknown) {
  if (typeof value === "string") {
    try {
      return parseIsoDateTime(value);
    } catch {
      throw invalid(provider, readOperation);
    }
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 8.64e15)
    return parseIsoDateTime(new Date(value).toISOString());
  if (value === undefined || value === null) return undefined;
  throw invalid(provider, readOperation);
}
