import {
  canonicalWebhookEvent,
  joinBytes,
  object,
  optionalString,
  rawDeliveryKey,
  signatureError,
  stringField,
  utf8,
  verifyRsaSha256,
  type WebhookProvider,
} from "@polybill/adapter-kit";
import { PolybillError, parseIsoDateTime } from "@polybill/core";

export const waffoWebhooks: WebhookProvider = {
  async verify(input) {
    const header = input.headers.get("x-waffo-signature");
    if (header === null || input.secret.active.length === 0) throw signatureError("waffo");
    const parts = header.split(",").map((part) => part.trim());
    const timestampText = parts.find((part) => part.startsWith("t="))?.slice(2);
    const signatures = parts
      .filter((part) => part.startsWith("v1="))
      .map((part) => part.slice(3))
      .filter((sig) => sig.length > 0);
    if (timestampText === undefined || signatures.length === 0) throw signatureError("waffo");
    const timestamp = Number(timestampText);
    const age = Date.parse(input.now) - timestamp;
    if (
      !Number.isSafeInteger(timestamp) ||
      !Number.isFinite(age) ||
      age > 45 * 60 * 1000 ||
      age < -60 * 1000
    )
      throw new PolybillError("Waffo webhook timestamp is outside the accepted tolerance", {
        code: "replay_rejected",
        operation: "webhook.verify",
        provider: "waffo",
        retryable: false,
      });
    const message = joinBytes(utf8(`${timestampText}.`), input.rawBody);
    const active = await matchesRsa(input.secret.active, message, signatures);
    const previous =
      !active &&
      input.secret.previous !== undefined &&
      input.secret.previous.length > 0 &&
      (await matchesRsa(input.secret.previous, message, signatures));
    if (!active && !previous) throw signatureError("waffo");
    const root = decodeRoot(input.rawBody);
    const mode = stringField(root, "mode", "waffo", "waffo.webhook.decode");
    if (mode !== (input.environment === "test" ? "test" : "prod")) throw signatureError("waffo");
    const headerEnvironment = input.headers.get("x-environment");
    if (headerEnvironment !== null && headerEnvironment !== mode) throw signatureError("waffo");
    const id = stringField(root, "id", "waffo", "waffo.webhook.decode");
    if (id.length === 0) throw signatureError("waffo");
    const keyId = active ? input.secret.activeKeyId : input.secret.previousKeyId;
    return {
      provider: "waffo",
      environment: input.environment,
      deliveryKey: await rawDeliveryKey("waffo", input.rawBody),
      providerEventId: id,
      rawBody: input.rawBody,
      verifiedAt: input.now,
      ...(keyId === undefined ? {} : { keyId }),
    };
  },
  decode(event) {
    if (event.provider !== "waffo") throw signatureError("waffo");
    const root = decodeRoot(event.rawBody);
    const payload = object(root.data, "waffo", "waffo.webhook.decode");
    const type = stringField(root, "eventType", "waffo", "waffo.webhook.decode");
    const order = optionalString(payload, "orderId");
    const externalId =
      type.startsWith("subscription.") && type !== "subscription.payment_succeeded"
        ? order
        : optionalString(root, "eventId");
    return {
      type,
      externalIds: {
        event: event.deliveryKey,
        ...(externalId === undefined ? {} : { object: externalId }),
        ...(order === undefined ? {} : { order }),
      },
      occurredAt: parseIsoDateTime(stringField(root, "timestamp", "waffo", "waffo.webhook.decode")),
      payload,
    };
  },
  async map(event, context) {
    if (context.connection.provider !== "waffo") throw signatureError("waffo");
    const mapping = mappingFor(event.type);
    const externalId = event.externalIds.object;
    if (mapping === undefined || externalId === undefined)
      return [
        await canonicalWebhookEvent({
          event,
          context,
          type: "unmapped_provider_event.v1",
          aggregateType: "connection",
          aggregateId: context.connection.id,
        }),
      ];
    const id = await context.lookup.findCanonicalId({
      tenantId: context.tenantId,
      connectionId: context.connection.id,
      entityType: mapping.aggregate,
      externalId,
    });
    return [
      await canonicalWebhookEvent({
        event,
        context,
        type: id === undefined ? "unmapped_provider_event.v1" : mapping.type,
        aggregateType: id === undefined ? "connection" : mapping.aggregate,
        aggregateId: id ?? context.connection.id,
      }),
    ];
  },
};

async function matchesRsa(
  publicKey: string,
  message: Uint8Array,
  signatures: readonly string[],
): Promise<boolean> {
  for (const signature of signatures)
    if (await verifyRsaSha256(publicKey, message, signature)) return true;
  return false;
}

function decodeRoot(raw: Uint8Array) {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
  } catch {
    throw signatureError("waffo");
  }
  return object(value, "waffo", "waffo.webhook.decode");
}
function mappingFor(
  type: string,
): { readonly type: string; readonly aggregate: string } | undefined {
  const map: Readonly<Record<string, { readonly type: string; readonly aggregate: string }>> = {
    "order.completed": { type: "payment.succeeded.v1", aggregate: "payment" },
    "subscription.activated": { type: "subscription.created.v1", aggregate: "subscription" },
    "subscription.renewed": { type: "subscription.changed.v1", aggregate: "subscription" },
    "subscription.recovered": { type: "subscription.changed.v1", aggregate: "subscription" },
    "subscription.uncanceled": { type: "subscription.changed.v1", aggregate: "subscription" },
    "subscription.plan_changed": { type: "subscription.changed.v1", aggregate: "subscription" },
    "subscription.plan_change_scheduled": {
      type: "subscription.changed.v1",
      aggregate: "subscription",
    },
    "subscription.plan_change_failed": {
      type: "subscription.changed.v1",
      aggregate: "subscription",
    },
    "subscription.payment_succeeded": { type: "payment.succeeded.v1", aggregate: "payment" },
    "subscription.canceling": { type: "subscription.changed.v1", aggregate: "subscription" },
    "subscription.canceled": { type: "subscription.canceled.v1", aggregate: "subscription" },
    "subscription.past_due": { type: "subscription.past_due.v1", aggregate: "subscription" },
    "refund.succeeded": { type: "refund.succeeded.v1", aggregate: "refund" },
    "refund.failed": { type: "refund.failed.v1", aggregate: "refund" },
  };
  return map[type];
}
