import {
  invalid,
  nativeCapability,
  object,
  stringField,
  subscriptionCapabilityGaps,
  unsupportedCapability,
  type CapabilitySnapshot,
  type ProviderAdapter,
  type ProviderContext,
} from "@polybill/adapter-kit";
import { PolybillError } from "@polybill/core";
import { stripeManagedCheckout } from "./checkout.js";
import { decodeStripeMoney, STRIPE_API_VERSION, stripeRequest } from "./client.js";
import { managedProvider, managedTermsRef, stripeManagedObject } from "./managed-scope.js";
import { stripeRefunds } from "./refunds.js";
import { stripeSubscriptions } from "./subscriptions.js";
import { stripeManagedWebhooks } from "./webhooks.js";

export function createStripeManagedPaymentsAdapter(): ProviderAdapter {
  return {
    descriptor: {
      name: managedProvider,
      displayName: "Stripe Managed Payments",
      adapterVersion: "0.1.0",
      maturity: "experimental",
    },
    getCapabilities: async (context) => capabilities(context),
    checkout: stripeManagedCheckout,
    subscriptions: {
      async get(context, externalId) {
        managedTermsRef(context);
        return stripeSubscriptions.get(context, externalId);
      },
      async cancel(context, externalId, timing) {
        managedTermsRef(context);
        const current = await stripeSubscriptions.get(context, externalId);
        if (
          current.value.status === "canceled" ||
          (timing === "period_end" && current.value.cancelAtPeriodEnd)
        )
          return current;
        if (current.value.status === "unknown")
          throw invalid(managedProvider, "stripe.subscription.cancel");
        return stripeSubscriptions.cancel(context, externalId, timing);
      },
    },
    refunds: {
      async create(context, input) {
        const expected = input.expectedAmount ?? input.amount;
        if (
          expected === undefined ||
          BigInt(expected.amount) <= 0n ||
          (input.amount !== undefined &&
            (input.amount.currency !== expected.currency ||
              input.amount.amount !== expected.amount))
        )
          throw unsupported("stripe.refund.verify_amount");
        const payment = await readPaymentIntent(context, input.externalPaymentId, true);
        const remaining = refundableAmount(context, payment, input.externalPaymentId);
        if (
          !payment.succeeded ||
          expected.currency !== payment.amount.currency ||
          BigInt(expected.amount) > remaining ||
          (input.amount === undefined && BigInt(expected.amount) !== remaining)
        )
          throw unsupported("stripe.refund.verify_amount");
        // Explicit amount preserves the canonical bound if another actor refunds concurrently.
        const refund = await stripeRefunds.create(context, { ...input, amount: expected });
        if (
          refund.value.externalPaymentId !== input.externalPaymentId ||
          refund.value.amount.amount !== expected.amount ||
          refund.value.amount.currency !== expected.currency
        )
          throw invalid(managedProvider, "stripe.refund.create");
        return refund;
      },
      async get(context, externalId) {
        managedTermsRef(context);
        const refund = await stripeRefunds.get(context, externalId);
        if (refund.value.externalId !== externalId)
          throw invalid(managedProvider, "stripe.refund.read");
        await readStripeManagedPayment(context, refund.value.externalPaymentId);
        return refund;
      },
    },
    webhooks: stripeManagedWebhooks,
    reconcile: {
      async checkout(context, externalId) {
        const { value } = await stripeManagedCheckout.get(context, externalId);
        return value.status === "unknown"
          ? [{ kind: "unknown_remote_state", externalId, details: { rawStatus: value.rawStatus } }]
          : [];
      },
    },
  };
}

export async function readStripeManagedPayment(
  context: ProviderContext,
  externalPaymentId: string,
) {
  const { succeeded, amount } = await readPaymentIntent(context, externalPaymentId, false);
  return { succeeded, amount };
}

async function readPaymentIntent(
  context: ProviderContext,
  externalPaymentId: string,
  expandCharge: boolean,
) {
  managedTermsRef(context);
  const operation = "stripe.managed.read_payment";
  const query = expandCharge ? `?${new URLSearchParams({ "expand[]": "latest_charge" })}` : "";
  const response = await stripeRequest(
    context,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(externalPaymentId)}${query}`,
  );
  const root = stripeManagedObject(context, response.json(), operation);
  if (root.id !== externalPaymentId) throw invalid(managedProvider, operation);
  return {
    succeeded: stringField(root, "status", managedProvider, operation) === "succeeded",
    amount: decodeStripeMoney(
      root.amount_received,
      stringField(root, "currency", managedProvider, operation),
      operation,
      managedProvider,
    ),
    latestCharge: root.latest_charge,
  };
}

function refundableAmount(
  context: ProviderContext,
  payment: Awaited<ReturnType<typeof readPaymentIntent>>,
  externalId: string,
) {
  const operation = "stripe.refund.verify_amount";
  const charge = object(payment.latestCharge, managedProvider, operation);
  if (
    (charge.livemode !== undefined &&
      charge.livemode !== (context.connection.environment === "live")) ||
    charge.payment_intent !== externalId ||
    typeof charge.amount_captured !== "number" ||
    !Number.isSafeInteger(charge.amount_captured) ||
    String(charge.amount_captured) !== payment.amount.amount ||
    charge.currency !== payment.amount.currency.toLowerCase() ||
    typeof charge.amount_refunded !== "number" ||
    !Number.isSafeInteger(charge.amount_refunded) ||
    charge.amount_refunded < 0 ||
    charge.amount_refunded > charge.amount_captured
  )
    throw invalid(managedProvider, operation);
  return BigInt(charge.amount_captured) - BigInt(charge.amount_refunded);
}

function capabilities(context: ProviderContext): CapabilitySnapshot {
  const evidenceRef = managedTermsRef(context);
  const native = nativeCapability("pinned");
  const gaps = "Managed Payments subscriptions are created through eligible hosted checkout";
  return {
    provider: managedProvider,
    adapterVersion: "0.1.0",
    providerApiVersion: STRIPE_API_VERSION,
    capabilities: {
      ...subscriptionCapabilityGaps(gaps),
      "checkout.hosted": { ...native, constraints: { mappedPrices: true } },
      "checkout.multi_item": native,
      "checkout.ad_hoc_price": unsupportedCapability(
        "Managed Payments requires mapped eligible Stripe Prices",
      ),
      "checkout.discount": unsupportedCapability(
        "Managed Payments discount totals have not been reviewed",
      ),
      "payment.one_time": native,
      "subscription.bind_checkout": native,
      "subscription.read": native,
      "subscription.cancel": { ...native, constraints: { timing: ["immediately", "period_end"] } },
      "refund.full": native,
      "refund.partial": native,
      "webhook.verify": native,
      "commercial.merchant_of_record": native,
      "commercial.tax_invoice": native,
      "commercial.dispute_responsibility": native,
      "migration.payment_method": unsupportedCapability(
        "Payment method import is an upstream migration workflow",
      ),
    },
    commercialTerms: {
      model: "merchant_of_record",
      sellerOfRecord: "provider",
      taxCalculation: "conditional",
      taxInvoiceIssuer: "provider",
      disputeResponsibility: "provider",
      observedAt: context.clock.now(),
      evidenceRef,
    },
    observedAt: context.clock.now(),
  };
}

function unsupported(operation: string): PolybillError {
  return new PolybillError("Managed Payments operation does not match the reviewed contract", {
    code: "unsupported_capability",
    operation,
    provider: managedProvider,
    retryable: false,
  });
}
