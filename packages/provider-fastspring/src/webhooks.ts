import {
  arrayField,
  canonicalWebhookEvent,
  object,
  rawDeliveryKey,
  signatureError,
  stringField,
  verifyHmacBase64,
  type DecodedProviderEvent,
  type WebhookMapContext,
  type WebhookProvider,
} from "@polybill/adapter-kit";
import { parseIsoDateTime, type Environment } from "@polybill/core";
import { connectionTag, orderTag } from "./checkout.js";
import { fastSpringId, provider } from "./client.js";

const operation = "fastspring.webhook.decode";
const batchType = "fastspring.batch";

export const fastSpringWebhooks: WebhookProvider = {
  async verify(input) {
    const signature = input.headers.get("x-fs-signature");
    if (signature === null || input.secret.active.length === 0) throw signatureError(provider);
    const active = await verifyHmacBase64(input.secret.active, input.rawBody, signature);
    const previous =
      !active &&
      input.secret.previous !== undefined &&
      input.secret.previous.length > 0 &&
      (await verifyHmacBase64(input.secret.previous, input.rawBody, signature));
    if (!active && !previous) throw signatureError(provider);
    const ids = batch(input.rawBody, input.environment).map((entry) =>
      fastSpringId(entry.externalIds.event, operation),
    );
    if (new Set(ids).size !== ids.length) throw signatureError(provider);
    const keyId = active ? input.secret.activeKeyId : input.secret.previousKeyId;
    return {
      provider,
      environment: input.environment,
      deliveryKey: await rawDeliveryKey(provider, input.rawBody),
      ...(ids.length === 1 && ids[0] !== undefined ? { providerEventId: ids[0] } : {}),
      rawBody: input.rawBody,
      verifiedAt: input.now,
      ...(keyId === undefined ? {} : { keyId }),
    };
  },
  decode(event) {
    if (event.provider !== provider) throw signatureError(provider);
    return {
      type: batchType,
      externalIds: { event: event.deliveryKey },
      payload: batch(event.rawBody, event.environment),
    };
  },
  async map(event, context) {
    if (context.connection.provider !== provider || event.type !== batchType)
      throw signatureError(provider);
    if (!Array.isArray(event.payload)) throw signatureError(provider);
    const entries: readonly unknown[] = event.payload;
    return Promise.all(entries.map((entry) => mapEvent(readMember(entry), context)));
  },
};

function batch(raw: Uint8Array, environment: Environment): readonly DecodedProviderEvent[] {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
  } catch {
    throw signatureError(provider);
  }
  const entries = arrayField(object(value, provider, operation), "events", provider, operation);
  if (entries.length === 0) throw signatureError(provider);
  return entries.map((value) => {
    const event = object(value, provider, operation);
    if (event.live !== (environment === "live")) throw signatureError(provider);
    const type = stringField(event, "type", provider, operation);
    const payload =
      typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
        ? object(event.data, provider, operation)
        : {};
    const scopedId = type.startsWith("return.")
      ? extractFastSpringRef(payload.return, "return")
      : type.startsWith("order.")
        ? extractFastSpringRef(payload.order, "order")
        : type.startsWith("subscription.")
          ? extractFastSpringRef(payload.subscription, "subscription")
          : undefined;
    const identifier = scopedId ?? (typeof payload.id === "string" ? payload.id : undefined);
    const time = event.created;
    return {
      type,
      externalIds: {
        event: fastSpringId(event.id, operation),
        ...(typeof identifier === "string" ? { object: identifier } : {}),
      },
      ...(typeof time === "number" && Number.isSafeInteger(time) && time > 0 && time < 8.64e15
        ? { occurredAt: parseIsoDateTime(new Date(time).toISOString()) }
        : {}),
      payload,
    };
  });
}

function extractFastSpringRef(
  value: unknown,
  key: "return" | "order" | "subscription",
): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Readonly<Record<string, unknown>>;
    return typeof record[key] === "string"
      ? record[key]
      : typeof record.id === "string"
        ? record.id
        : undefined;
  }
  return undefined;
}

function readMember(value: unknown): DecodedProviderEvent {
  const member = object(value, provider, operation);
  const external = object(member.externalIds, provider, operation);
  return {
    type: stringField(member, "type", provider, operation),
    externalIds: {
      event: fastSpringId(external.event, operation),
      ...(typeof external.object === "string" ? { object: external.object } : {}),
    },
    ...(typeof member.occurredAt === "string"
      ? { occurredAt: parseIsoDateTime(member.occurredAt) }
      : {}),
    payload: member.payload,
  };
}

async function mapEvent(event: DecodedProviderEvent, context: WebhookMapContext) {
  const mapping = mappings[event.type];
  const externalId = event.externalIds.object;
  const canonicalId =
    mapping === undefined || externalId === undefined
      ? undefined
      : await context.lookup.findCanonicalId({
          tenantId: context.tenantId,
          connectionId: context.connection.id,
          entityType: mapping.aggregate,
          externalId,
        });
  const payload = object(event.payload, provider, operation);
  const tags =
    typeof payload.tags === "object" && payload.tags !== null && !Array.isArray(payload.tags)
      ? object(payload.tags, provider, operation)
      : {};
  const orderHint = tags[orderTag];
  return canonicalWebhookEvent({
    event: {
      ...event,
      externalIds: {
        ...event.externalIds,
        ...(tags[connectionTag] === context.connection.id &&
        typeof orderHint === "string" &&
        /^ord_[A-Za-z0-9_-]+$/.test(orderHint)
          ? { orderReference: orderHint }
          : {}),
      },
    },
    context,
    type:
      canonicalId === undefined || mapping === undefined
        ? "unmapped_provider_event.v1"
        : mapping.type,
    aggregateType:
      canonicalId === undefined || mapping === undefined ? "connection" : mapping.aggregate,
    aggregateId: canonicalId ?? context.connection.id,
  });
}

const mappings: Readonly<Record<string, { readonly type: string; readonly aggregate: string }>> = {
  "order.completed": { aggregate: "payment", type: "payment.succeeded.v1" },
  "order.payment.pending": { aggregate: "payment", type: "payment.processing.v1" },
  "order.failed": { aggregate: "payment", type: "payment.failed.v1" },
  "order.canceled": { aggregate: "payment", type: "payment.canceled.v1" },
  "subscription.activated": { aggregate: "subscription", type: "subscription.created.v1" },
  "subscription.updated": { aggregate: "subscription", type: "subscription.changed.v1" },
  "subscription.canceled": { aggregate: "subscription", type: "subscription.changed.v1" },
  "subscription.uncanceled": { aggregate: "subscription", type: "subscription.changed.v1" },
  "subscription.deactivated": { aggregate: "subscription", type: "subscription.canceled.v1" },
  "subscription.charge.completed": { aggregate: "subscription", type: "subscription.changed.v1" },
  "return.created": { aggregate: "refund", type: "refund.changed.v1" },
};
