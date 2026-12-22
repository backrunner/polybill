# FastSpring and Stripe Managed Payments

Both integrations start at `experimental`. The host configures scoped credentials and stores
provider IDs in connection mappings. Offline fixtures do not establish merchant eligibility or
prove that production transactions or recurring renewals are enabled.

## FastSpring

- `fastspring` uses FastSpring Sessions v2 for hosted checkout and the REST Orders, Returns and
  Subscriptions APIs for resource read-back. The scoped credential includes `environment`,
  `username`, `password`, `commercialTermsRef` and `checkoutPath`
  (`store-id/web-checkout-id`). Use a separate test
  checkout and webhook destination. Basic-auth API credentials are issued at the store level,
  so the adapter also checks the environment on every resource snapshot and webhook event.
- Checkout uses one previously mapped FastSpring product path, fixed quantities and the canonical
  catalog quote. It compares product, quantity, billing kind, currency and total before returning
  a URL, and pins the hosted checkout host to the configured store subdomain
  (`<store-id>.onfastspring.com` in live, `<store-id>.onfastspring.com` or
  `<store-id>.test.onfastspring.com` in test). The hosted page controls its redirect and may
  recalculate tax using the buyer's address. FastSpring has no documented checkout idempotency-key
  replay for this endpoint. An uncertain create remains unknown. Read-back uses a known session ID.
- The v2 session schema has no order or subscription ID. Write reserved order and connection
  tags at creation, then verify an order found from an event or receipt via the FastSpring Orders
  API. The provider extension checks IDs, tags, environment, final cart, completion, currency,
  settled `total` (or pre-tax `subtotal` plus provider-calculated `tax` when `expectedSubtotal` is
  supplied). Session completion and webhook receipt alone never confirm payment. The host owns
  linking the confirmed external order ID to the canonical payment for subsequent refund operations.
- Use only full order refunds with a matching original-order balance, reject orders with recorded
  prior `returns` before transport, and read the return ledger. Partial returns are product-item
  allocations, outside the canonical amount-only refund contract. Subscription read and cancel
  use the provider's distinct canceled-but-active and deactivated states (`cancelAtPeriodEnd` is
  honored even when `deactivationDate` is omitted). The first version handles subscriptions with a
  single base product and no add-ons.
- Verify HMAC-SHA256 over original bytes. FastSpring has no batch delivery ID, so the inbox
  keys the signed envelope by its raw digest and canonical events by member ID. This permits
  recovery when a retry is rebatched and prevents duplicate outbox events. Live/test events use
  separate webhook destinations. FastSpring manual resends can supply new IDs. Lifecycle events
  remain synchronization evidence.

Sources: [Sessions v2](https://developer.fastspring.com/reference/createsession),
[Orders](https://developer.fastspring.com/reference/retrieve-an-order),
[Returns](https://developer.fastspring.com/reference/create-a-return),
[subscriptions](https://developer.fastspring.com/reference/cancel-a-subscription),
[webhooks](https://developer.fastspring.com/reference/webhooks-overview).

## Stripe Managed Payments

- `stripe-managed-payments` is an independent provider identity with its own connection IDs,
  credentials, webhook route and store mappings. It reuses the Stripe REST transport and reviewed
  Basil API pin. The host supplies a `managedPaymentsTermsRef` evidence ID attesting that
  Managed Payments is enabled for the configured account and eligible catalog. Tax calculation
  stays conditional because coverage depends on the buyer's jurisdiction.
- Send `managed_payments[enabled]=true` on hosted Checkout with mapped Prices and verify the
  returned Managed Payments flag, scope metadata, environment and pre-tax checkout subtotal. There is no automatic fallback. Require
  Managed Payments attribution on checkout and subscription reads (and reject Managed Payments
  objects on ordinary `stripe` PSP checkout and subscription reads), and check the original
  PaymentIntent and remaining captured amount before issuing a refund. Direct subscription creation, inline prices and
  operations with unreviewed Managed Payments behavior are unsupported.
- Stripe-signed events are mapped only when the underlying payload proves the product line or
  a previously persisted scoped refund mapping provides evidence. Other events remain inbox
  evidence. A paid checkout requires a separate authoritative payment read before fulfillment.
- The Lemon Squeezy migration remains an upstream account eligibility and import workflow.
  Existing Stripe PSP subscriptions and PayPal-funded Lemon Squeezy subscriptions do not become
  Managed Payments subscriptions through an adapter configuration change.

Sources: [Managed Payments setup](https://docs.stripe.com/payments/managed-payments/set-up),
[eligibility](https://docs.stripe.com/payments/managed-payments/eligibility),
[commercial responsibilities](https://docs.stripe.com/payments/managed-payments/how-it-works),
[Lemon Squeezy migration](https://docs.lemonsqueezy.com/migration/faq).
