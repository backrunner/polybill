import {
  nativeCapability,
  subscriptionCapabilityGaps,
  unsupportedCapability,
  type ProviderAdapter,
} from "@polybill/adapter-kit";
import { fastSpringCheckout } from "./checkout.js";
import { apiVersion, fastSpringCredentials, provider } from "./client.js";
import { fastSpringRefunds } from "./refunds.js";
import { fastSpringSubscriptions } from "./subscriptions.js";
import { fastSpringWebhooks } from "./webhooks.js";

export { verifyFastSpringOrder } from "./orders.js";

export function createFastSpringAdapter(): ProviderAdapter {
  return {
    descriptor: {
      name: provider,
      displayName: "FastSpring",
      adapterVersion: "0.1.0",
      maturity: "experimental",
    },
    async getCapabilities(context) {
      const { evidenceRef } = fastSpringCredentials(context);
      const native = nativeCapability("pinned");
      return {
        provider,
        adapterVersion: "0.1.0",
        providerApiVersion: apiVersion,
        capabilities: {
          ...subscriptionCapabilityGaps(
            "FastSpring subscriptions start through hosted catalog checkout",
          ),
          "checkout.hosted": {
            ...native,
            constraints: {
              mappedPrices: true,
              maxItems: 1,
              providerConfiguredRedirects: true,
              automaticUnknownRetry: false,
            },
          },
          "checkout.multi_item": unsupportedCapability(
            "The adapter verifies a single mapped product",
          ),
          "checkout.ad_hoc_price": unsupportedCapability(
            "Checkout requires a mapped FastSpring product path",
          ),
          "checkout.discount": unsupportedCapability(
            "Canonical discount redemption is not implemented for FastSpring",
          ),
          "payment.one_time": native,
          "order.read": {
            ...native,
            constraints: { providerExtension: true, verifiedOrderTags: true },
          },
          "subscription.read": { ...native, constraints: { addOns: false } },
          "subscription.cancel": {
            ...native,
            constraints: { timing: ["immediately", "period_end"], addOns: false },
          },
          "refund.full": {
            ...native,
            constraints: { partialPriorRefunds: false, metadata: false },
          },
          "refund.partial": unsupportedCapability(
            "FastSpring partial returns require per-product allocations",
          ),
          "webhook.verify": native,
          "commercial.merchant_of_record": native,
          "commercial.tax_calculation": native,
          "commercial.tax_invoice": native,
          "commercial.dispute_responsibility": native,
          "migration.payment_method": unsupportedCapability(
            "Payment portability requires FastSpring-assisted migration",
          ),
        },
        commercialTerms: {
          model: "merchant_of_record",
          sellerOfRecord: "provider",
          taxCalculation: "provider",
          taxInvoiceIssuer: "provider",
          disputeResponsibility: "provider",
          observedAt: context.clock.now(),
          evidenceRef,
        },
        observedAt: context.clock.now(),
      };
    },
    checkout: fastSpringCheckout,
    subscriptions: fastSpringSubscriptions,
    refunds: fastSpringRefunds,
    webhooks: fastSpringWebhooks,
    reconcile: {
      async checkout(context, externalId) {
        const { value } = await fastSpringCheckout.get(context, externalId);
        return value.status === "unknown"
          ? [{ kind: "unknown_remote_state", externalId, details: { rawStatus: value.rawStatus } }]
          : [];
      },
    },
  };
}
