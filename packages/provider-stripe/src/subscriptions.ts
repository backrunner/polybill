import {
  arrayField,
  assertProviderSubscriptionItems,
  assertSubscriptionIdentity,
  epochSecondsToIso,
  invalid,
  object,
  optionalString,
  stringField,
  type ProviderContext,
  type ProviderSubscriptionSnapshot,
  type SubscriptionProvider,
} from "@polybill/adapter-kit";
import {
  PolybillError,
  assertFutureSubscriptionDate,
  assertSubscriptionPausePolicy,
  assertSubscriptionItemChangePolicy,
  validateBillingInterval,
  type SubscriptionItemChangePolicy,
  type SubscriptionPausePolicy,
  type SubscriptionStatus,
} from "@polybill/core";
import { stripeRequest } from "./client.js";
import { stripeResult } from "./result.js";
import { completeStripeSubscription } from "./subscription-items.js";
import { isManagedStripeObject, managedProvider, stripeManagedObject } from "./managed-scope.js";

export const stripeSubscriptions = {
  async create(context, input) {
    assertProviderSubscriptionItems(input.items);
    const body = new URLSearchParams({ customer: input.externalCustomerId });
    if (input.trial !== undefined) {
      validateBillingInterval(input.trial);
      if (input.trial.unit !== "day" && input.trial.unit !== "week")
        throw unsupported(context, "Stripe trial creation requires a day or week interval");
      const days = input.trial.count * (input.trial.unit === "week" ? 7 : 1);
      if (days > 730) throw unsupported(context, "Stripe trials cannot exceed 730 days");
      body.set("trial_period_days", String(days));
    }
    input.items.forEach((item, index) => {
      body.set(`items[${index}][price]`, item.externalPriceId);
      body.set(`items[${index}][quantity]`, String(item.quantity));
    });
    for (const [key, value] of Object.entries(input.metadata)) body.set(`metadata[${key}]`, value);
    return stripeResult(
      context,
      await decodeResponse(
        context,
        (await stripeRequest(context, "POST", "/v1/subscriptions", body)).json(),
      ),
    );
  },
  async get(context, externalId) {
    return stripeResult(
      context,
      await decodeResponse(
        context,
        (
          await stripeRequest(context, "GET", `/v1/subscriptions/${encodeURIComponent(externalId)}`)
        ).json(),
        externalId,
      ),
    );
  },
  async changeItems(context, externalId, input) {
    assertProviderSubscriptionItems(input.items);
    assertSubscriptionItemChangePolicy(input.policy);
    assertItemChange(
      context.connection.id,
      input.policy,
      input.items.map((item) => item.externalPriceId),
    );
    const current = await stripeRequest(
      context,
      "GET",
      `/v1/subscriptions/${encodeURIComponent(externalId)}`,
    );
    const provider = context.connection.provider;
    const currentObject =
      provider === managedProvider
        ? stripeManagedObject(context, current.json(), "stripe.subscription.read")
        : object(current.json(), provider, "stripe.subscription.read");
    if (provider === "stripe" && isManagedStripeObject(currentObject))
      throw invalid("stripe", "stripe.subscription.read");
    if (
      currentObject.livemode !== undefined &&
      currentObject.livemode !== (context.connection.environment === "live")
    )
      throw invalid(provider, "stripe.subscription.read");
    const complete = await completeStripeSubscription(context, currentObject, externalId);
    const body = itemChangeBody(complete, input.items, input.policy);
    return stripeResult(
      context,
      await decodeResponse(
        context,
        (
          await stripeRequest(
            context,
            "POST",
            `/v1/subscriptions/${encodeURIComponent(externalId)}`,
            body,
          )
        ).json(),
        externalId,
      ),
    );
  },
  async pause(context, externalId, policy) {
    assertSubscriptionPausePolicy(policy, context.clock.now());
    assertPause(context.connection.id, policy);
    const body = new URLSearchParams({ "pause_collection[behavior]": stripePauseBehavior(policy) });
    if (policy.resumesAt !== undefined)
      body.set(
        "pause_collection[resumes_at]",
        String(Math.floor(Date.parse(policy.resumesAt) / 1000)),
      );
    return update(context, externalId, body);
  },
  async resume(context, externalId) {
    const provider = context.connection.provider;
    const current = object(
      (
        await stripeRequest(context, "GET", `/v1/subscriptions/${encodeURIComponent(externalId)}`)
      ).json(),
      provider,
      "stripe.subscription.read",
    );
    if (provider === "stripe" && isManagedStripeObject(current))
      throw invalid("stripe", "stripe.subscription.read");
    if (
      current.livemode !== undefined &&
      current.livemode !== (context.connection.environment === "live")
    )
      throw invalid(provider, "stripe.subscription.read");
    assertSubscriptionIdentity(current.id, externalId, provider);
    if (current.status === "paused")
      return stripeResult(
        context,
        await decodeResponse(
          context,
          (
            await stripeRequest(
              context,
              "POST",
              `/v1/subscriptions/${encodeURIComponent(externalId)}/resume`,
              new URLSearchParams({ billing_cycle_anchor: "now", proration_behavior: "none" }),
            )
          ).json(),
          externalId,
        ),
      );
    return update(context, externalId, new URLSearchParams({ pause_collection: "" }));
  },
  async clearScheduledChange(context, externalId, kind) {
    if (kind !== "cancel")
      throw unsupported(context, "This Stripe operation clears a pending cancellation only");
    return update(
      context,
      externalId,
      new URLSearchParams({ cancel_at_period_end: "false", cancel_at: "" }),
    );
  },
  async setTrialEnd(context, externalId, end) {
    if (end !== "now") assertFutureSubscriptionDate(end, context.clock.now());
    return update(
      context,
      externalId,
      new URLSearchParams({
        trial_end: end === "now" ? "now" : String(Math.floor(Date.parse(end) / 1000)),
      }),
    );
  },
  async cancel(context, externalId, timing) {
    const response =
      timing === "immediately"
        ? await stripeRequest(
            context,
            "DELETE",
            `/v1/subscriptions/${encodeURIComponent(externalId)}`,
          )
        : await stripeRequest(
            context,
            "POST",
            `/v1/subscriptions/${encodeURIComponent(externalId)}`,
            new URLSearchParams({ cancel_at_period_end: "true" }),
          );
    return stripeResult(context, await decodeResponse(context, response.json(), externalId));
  },
} satisfies SubscriptionProvider;

async function update(
  context: Parameters<NonNullable<SubscriptionProvider["get"]>>[0],
  externalId: string,
  body: URLSearchParams,
) {
  return stripeResult(
    context,
    await decodeResponse(
      context,
      (
        await stripeRequest(
          context,
          "POST",
          `/v1/subscriptions/${encodeURIComponent(externalId)}`,
          body,
        )
      ).json(),
      externalId,
    ),
  );
}

function itemChangeBody(
  value: unknown,
  desired: readonly { readonly externalPriceId: string; readonly quantity: number }[],
  policy: SubscriptionItemChangePolicy,
): URLSearchParams {
  const root = object(value, "stripe", "stripe.subscription.decode");
  const itemsRoot = object(root.items, "stripe", "stripe.subscription.decode");
  const existing = arrayField(itemsRoot, "data", "stripe", "stripe.subscription.decode").map(
    (entry) => {
      const item = object(entry, "stripe", "stripe.subscription.decode");
      const price = object(item.price, "stripe", "stripe.subscription.decode");
      return {
        id: stringField(item, "id", "stripe", "stripe.subscription.decode"),
        price: stringField(price, "id", "stripe", "stripe.subscription.decode"),
      };
    },
  );
  const desiredByPrice = new Map(desired.map((item) => [item.externalPriceId, item]));
  const body = new URLSearchParams({ proration_behavior: stripeProration(policy.proration) });
  let index = 0;
  for (const item of existing) {
    body.set(`items[${index}][id]`, item.id);
    const replacement = desiredByPrice.get(item.price);
    if (replacement === undefined) body.set(`items[${index}][deleted]`, "true");
    else {
      body.set(`items[${index}][quantity]`, String(replacement.quantity));
      desiredByPrice.delete(item.price);
    }
    index += 1;
  }
  for (const item of desiredByPrice.values()) {
    body.set(`items[${index}][price]`, item.externalPriceId);
    body.set(`items[${index}][quantity]`, String(item.quantity));
    index += 1;
  }
  return body;
}

async function decodeResponse(
  context: ProviderContext,
  value: unknown,
  expectedId?: string,
): Promise<ProviderSubscriptionSnapshot> {
  const provider = context.connection.provider;
  const operation = "stripe.subscription.decode";
  const root =
    provider === managedProvider
      ? stripeManagedObject(context, value, operation)
      : object(value, provider, operation);
  if (provider === "stripe" && isManagedStripeObject(root)) throw invalid("stripe", operation);
  if (root.livemode !== undefined && root.livemode !== (context.connection.environment === "live"))
    throw invalid(provider, operation);
  return decodeSubscription(provider, await completeStripeSubscription(context, root, expectedId));
}

function decodeSubscription(
  provider: ProviderContext["connection"]["provider"],
  value: unknown,
): ProviderSubscriptionSnapshot {
  const operation = "stripe.subscription.decode";
  const root = object(value, provider, operation);
  const rawStatus = stringField(root, "status", provider, operation);
  const itemsRoot = object(root.items, provider, operation);
  const entries = arrayField(itemsRoot, "data", provider, operation);
  const items = entries.map((entry) => {
    const item = object(entry, provider, operation);
    const price = object(item.price, provider, operation);
    const recurring =
      typeof price.recurring === "object" &&
      price.recurring !== null &&
      !Array.isArray(price.recurring)
        ? object(price.recurring, provider, operation)
        : undefined;
    const metered = item.quantity === undefined && recurring?.usage_type === "metered";
    const quantity = metered ? 1 : item.quantity;
    if (!Number.isSafeInteger(quantity) || Number(quantity) < 1) throw invalid(provider, operation);
    return {
      externalPriceId: stringField(price, "id", provider, operation),
      quantity: Number(quantity),
      ...timestamp(item.current_period_start, "currentPeriodStart", provider),
      ...timestamp(item.current_period_end, "currentPeriodEnd", provider),
    };
  });
  return {
    externalId: stringField(root, "id", provider, operation),
    externalCustomerId: stringField(root, "customer", provider, operation),
    status: subscriptionStatus(rawStatus),
    items,
    ...timestamp(
      root.current_period_start ?? commonPeriod(entries, "current_period_start", provider),
      "currentPeriodStart",
      provider,
    ),
    ...timestamp(
      root.current_period_end ?? commonPeriod(entries, "current_period_end", provider),
      "currentPeriodEnd",
      provider,
    ),
    cancelAtPeriodEnd: root.cancel_at_period_end === true,
    ...(typeof root.cancel_at === "number" &&
    rawStatus !== "canceled" &&
    rawStatus !== "incomplete_expired"
      ? {
          scheduledChange: {
            kind: "cancel" as const,
            effectiveAt: epochSecondsToIso(root.cancel_at, provider, operation),
          },
        }
      : {}),
    ...collectionPause(root.pause_collection, provider),
    ...(typeof root.trial_end === "number"
      ? { trialEnd: epochSecondsToIso(root.trial_end, provider, operation) }
      : {}),
    rawStatus,
  };
}

function commonPeriod(
  entries: readonly unknown[],
  field: string,
  provider: ProviderContext["connection"]["provider"],
): unknown {
  const values = entries.map(
    (entry) => object(entry, provider, "stripe.subscription.decode")[field],
  );
  return values.length > 0 && values.every((value) => value === values[0]) ? values[0] : undefined;
}

function assertItemChange(
  connectionId: Parameters<typeof unsupported>[0]["connection"]["id"],
  policy: SubscriptionItemChangePolicy,
  priceIds: readonly string[],
): void {
  if (policy.timing !== "immediately")
    throw policyUnsupported(
      connectionId,
      "Stripe period-end item changes require a subscription schedule",
    );
  if (new Set(priceIds).size !== priceIds.length)
    throw policyUnsupported(connectionId, "Stripe item changes require unique prices");
}

function assertPause(
  connectionId: Parameters<typeof unsupported>[0]["connection"]["id"],
  policy: SubscriptionPausePolicy,
): void {
  if (
    policy.timing !== "immediately" ||
    policy.invoiceBehavior === "stop_billing" ||
    policy.invoiceBehavior === "free"
  )
    throw policyUnsupported(
      connectionId,
      "Stripe pause_collection only supports immediate invoice handling and does not stop billing periods",
    );
}

function stripeProration(value: SubscriptionItemChangePolicy["proration"]): string {
  if (value === "none") return "none";
  if (value === "prorate_next_invoice") return "create_prorations";
  return "always_invoice";
}

function stripePauseBehavior(policy: SubscriptionPausePolicy): string {
  if (policy.invoiceBehavior === "void") return "void";
  if (policy.invoiceBehavior === "keep_draft") return "keep_as_draft";
  if (policy.invoiceBehavior === "mark_uncollectible") return "mark_uncollectible";
  throw new PolybillError("Stripe stop-billing pause is unsupported", {
    code: "unsupported_capability",
    operation: "stripe.subscription.pause",
    provider: "stripe",
    retryable: false,
  });
}

function policyUnsupported(
  connectionId: Parameters<typeof unsupported>[0]["connection"]["id"],
  message: string,
) {
  return new PolybillError(message, {
    code: "unsupported_capability",
    operation: "stripe.subscription.mutate",
    provider: "stripe",
    connectionId,
    retryable: false,
  });
}

function subscriptionStatus(value: string): SubscriptionStatus | "unknown" {
  if (value === "trialing") return "trialing";
  if (value === "active") return "active";
  if (value === "past_due") return "past_due";
  if (value === "paused") return "paused";
  if (value === "unpaid") return "unpaid";
  if (value === "canceled" || value === "incomplete_expired") return "canceled";
  if (value === "incomplete") return "incomplete";
  return "unknown";
}

function collectionPause(
  value: unknown,
  provider: ProviderContext["connection"]["provider"],
): Pick<ProviderSubscriptionSnapshot, "collectionPause"> {
  if (value === null || value === undefined) return {};
  const operation = "stripe.subscription.decode";
  const root = object(value, provider, operation);
  const behavior = optionalString(root, "behavior");
  const invoiceBehavior = behavior === "keep_as_draft" ? "keep_draft" : behavior;
  if (
    invoiceBehavior !== "void" &&
    invoiceBehavior !== "keep_draft" &&
    invoiceBehavior !== "mark_uncollectible"
  )
    throw invalid(provider, operation);
  return {
    collectionPause: {
      invoiceBehavior,
      ...(typeof root.resumes_at === "number"
        ? { resumesAt: epochSecondsToIso(root.resumes_at, provider, operation) }
        : {}),
    },
  };
}

function timestamp(
  value: unknown,
  key: "currentPeriodStart" | "currentPeriodEnd",
  provider: ProviderContext["connection"]["provider"],
) {
  return value !== undefined && value !== null
    ? { [key]: epochSecondsToIso(value, provider, "stripe.subscription.decode") }
    : {};
}

function unsupported(
  context: Parameters<NonNullable<SubscriptionProvider["create"]>>[0],
  message: string,
) {
  return new PolybillError(message, {
    code: "unsupported_capability",
    operation: "stripe.subscription.create",
    provider: "stripe",
    connectionId: context.connection.id,
    retryable: false,
  });
}
