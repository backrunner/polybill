import {
  arrayField,
  assertSubscriptionIdentity,
  object,
  stringField,
  type ProviderContext,
} from "@polybill/adapter-kit";
import { PolybillError } from "@polybill/core";
import { stripeRequest } from "./client.js";

export async function completeStripeSubscription(
  context: ProviderContext,
  value: unknown,
  expectedId?: string,
): Promise<Readonly<Record<string, unknown>>> {
  const provider = context.connection.provider;
  const operation = "stripe.subscription.items";
  const root = object(value, provider, operation);
  const id = stringField(root, "id", provider, operation);
  if (expectedId !== undefined) assertSubscriptionIdentity(id, expectedId, provider);
  let page = object(root.items, provider, operation);
  const items: unknown[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < 10; index += 1) {
    const entries = arrayField(page, "data", provider, operation);
    for (const entry of entries) {
      const item = object(entry, provider, operation);
      const itemId = stringField(item, "id", provider, operation);
      if (seen.has(itemId)) throw invalid(provider);
      if (item.subscription !== undefined || index > 0)
        assertSubscriptionIdentity(item.subscription, id, provider);
      seen.add(itemId);
      items.push(item);
    }
    if (page.has_more === false || (index === 0 && page.has_more === undefined))
      return { ...root, items: { ...page, data: items, has_more: false } };
    if (page.has_more !== true || entries.length === 0 || index === 9) throw invalid(provider);
    const last = object(entries.at(-1), provider, operation);
    const query = new URLSearchParams({
      subscription: id,
      limit: "100",
      starting_after: stringField(last, "id", provider, operation),
    });
    page = object(
      (await stripeRequest(context, "GET", `/v1/subscription_items?${query}`)).json(),
      provider,
      operation,
    );
  }
  throw invalid(provider);
}

function invalid(provider: ProviderContext["connection"]["provider"]): PolybillError {
  return new PolybillError("Invalid or incomplete subscription item pagination", {
    code: "provider_response_invalid",
    operation: "stripe.subscription.items",
    provider,
    retryable: false,
  });
}
