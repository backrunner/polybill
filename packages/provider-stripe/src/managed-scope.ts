import { invalid, object, type JsonObject, type ProviderContext } from "@polybill/adapter-kit";
import { parseId, PolybillError } from "@polybill/core";

export const managedProvider = "stripe-managed-payments";

export function managedTermsRef(context: ProviderContext) {
  if (context.connection.provider !== managedProvider)
    throw new PolybillError("Stripe Managed Payments requires a dedicated connection", {
      code: "invalid_request",
      operation: "stripe.managed.scope",
      provider: managedProvider,
      retryable: false,
    });
  try {
    return parseId<"EvidenceId">(context.credentials.managedPaymentsTermsRef, "evi");
  } catch {
    throw new PolybillError("Stripe Managed Payments account and catalog evidence is required", {
      code: "permission_denied",
      operation: "stripe.managed.eligibility",
      provider: managedProvider,
      retryable: false,
    });
  }
}

export function isManagedStripeObject(root: JsonObject): boolean {
  const settings = root.managed_payments;
  return (
    typeof settings === "object" &&
    settings !== null &&
    "enabled" in settings &&
    settings.enabled === true
  );
}

export function stripeManagedObject(context: ProviderContext, value: unknown, operation: string) {
  const root = object(value, managedProvider, operation);
  if (!isManagedStripeObject(root) || root.livemode !== (context.connection.environment === "live"))
    throw invalid(managedProvider, operation);
  return root;
}
