# Financial-Grade Reliability Audit & Follow-Up — 2026-12-23

This review audited all workspace packages (`core`, `adapter-kit`, `application`, `licensing`,
`webhooks`, `migration`, `store-d1`, `store-drizzle`, `store-memory`, `polybill`, all 9 provider
adapters, and both example apps), upstream OpenAPI contracts (Polar `2026-10` / `2027-01`, Creem
OpenAPI, FastSpring Sessions v2 / Orders / Returns / Subscriptions, Stripe Managed Payments), and
runtime/dev dependencies.

## Key contract & invariant fixes

1. **Money, discount, settlement, and voucher validation at every boundary**:
   - `addMoney`, `subtractMoney`, `multiplyMoney`, `percentageOf`, and `compareMoney` validate
     `parseMinorUnit` and `parseCurrency` on operands so unvalidated runtime negative/malformed
     `Money` objects cannot inflate credit vouchers or produce negative-discount surcharges.
   - `validateDiscount`, `VoucherService`, `CatalogService.createPrice`, `AdHocCheckoutService`,
     and `RefundService` validate `Money`, `PriceModel`, `IsoDateTime`, and `beneficiaryRef` before
     any store write or remote mutation (preventing `NaN` expiration bypasses and voucher burns).
2. **Refund ledger integrity**:
   - `RefundService.create` requires `payment.status === "succeeded"` and tracks `pending` refunds
     via additive `Payment.pendingRefundAmount` so concurrent or repeated pending refunds cannot
     exceed captured payment totals.
   - `RefundService.refresh` reads the current refund inside the idempotent mutation after
     `bindConnection` and reverts `Order.paymentStatus` to `"paid"` when a previously succeeded
     refund rolls back to `failed`/`canceled` and leaves zero refunded balance.
3. **Commercial policy / MoR & checkout safety**:
   - `ResourceRuntime` enforces `commercialPolicy` on billable subscription operations
     (`subscription.create`, `subscription.change_items`), closing the MoR bypass.
   - `checkCommercialPolicy` fails closed on unrecognized policy values.
   - `CheckoutService` and `AdHocCheckoutService` enforce tenant/provider binding in constructors,
     check `checkout.multi_item` environment scope, persist `snapshot.commercialTerms.evidenceRef`,
     record pre-transport `markUnknown` before calling provider checkout creation (preventing
     permanently stranded `in_progress` claims), and avoid leaking discount reservations if
     preparation throws.
   - `SubscriptionService.changeItems` enforces `subscription.proration`; `assertSubscriptionPausePolicy`
     rejects period-end collection pauses before transport.
   - `SubscriptionScheduleService.runDue` advances `dueAt` by a lease window when claiming
     `state: "attempted"` so overlapping cron runs do not stall healthy multi-phase schedules.
   - `stableStringify` uses deterministic code-unit key ordering, omits `undefined` properties, and
     rejects non-finite numbers.
4. **D1, Drizzle, Memory store, Webhooks, Migration & Facade hardening**:
   - Migration `0013_financial_hardening.sql` rebuilds `polybill_outbox` with
     `PRIMARY KEY (tenant_id, event_id, destination)` plus a tenant dispatch index and adds
     `environment` to `polybill_discount_redemptions` (backfilled from `polybill_connections`) to
     isolate `test` and `live` discount quotas.
   - `D1WebhookInbox.markApplied` guards outbox inserts and inbox updates atomically on
     `state != 'applied'`; `createWebhookConsumer` dead-letters non-retryable failures;
     `createWebhookHandler` separates `markQueued` errors from `queue.send`.
   - `D1ApplicationStore.getPrice` and `MemoryStore.getPrice` prefer `polybill_snapshots` /
     `#resources` over legacy catalog tables so retired prices cannot be checked out.
   - `D1LicensingStore.redeemVoucher` guards statement 2 against concurrent idempotent retries and
     recovers replay; `activateLicense` checks row update counts and re-verifies active license
     state.
   - `D1DiscountRedemptionStore` fixes concurrent reactivation/release races; `MemoryStore`
     enforces `maxRedemptionsPerCustomer` on anonymous checkouts, uses code-unit cursor sorting
     (fixing skipped reconciliation targets), and matches D1 idempotency state guards.
   - `MigrationRunner` enforces `dependsOn` completion under concurrency, validates `cutover()`
     against the persisted `saved` plan, requires zero failed items before `verifying`/`ready`,
     expands secret redaction in `planner`/`analyze`, requires `--yes` on `resume`, and adds
     cycle/page caps in `analyzeSource`.
   - `createPolybill` exposes full `MigrationRunnerOptions` (including capability drift checks),
     preserves native `usage.credit`/`subscription.schedule` capabilities, and binds connections
     before `getCapabilities`.
   - `apps/example-node` rejects invalid environments, forbids `"replace-me"` defaults in `live`,
     and bounds streamed request bodies; `apps/example-worker` normalizes and HMAC-hashes voucher
     codes for Durable Object sharding.
5. **Provider adapter & protocol hardening**:
   - Fixed missing `throw` on `invalid(...)` in 5 migration scanners (`polar`, `lemonsqueezy`,
     `creem`, `stripe`, `paddle`) and empty-page pagination loops in `polar` and `lemonsqueezy`.
   - **x402**: Enforced `test` (`eip155:84532`) vs `live` (`eip155:8453`) network isolation and
     forbade plaintext loopback gateways in `live`; verified returned `PaymentRef` snapshot & URL
     origin; enforced `expectedMerchantId` and `notify.event` in `verifyX402Settlement`; fixed
     webhook key-rotation overwrite, `payment.settled` checkout fallback, and unknown-event mapping.
   - **Lemon Squeezy**: Enforced `test_mode` across all API responses and webhooks; fixed past
     `cancelled` subscription status check, `checkout.get` expiry / `reconcile.checkout` unknown
     state, and `order_created` payment status mapping.
   - **FastSpring**: Pinned checkout URL strictly to `<store-id>.onfastspring.com` (and `.test.` in
     test), supported subtotal + tax order verification, checked prior `returns` before full return
     creation, and checked `cancelAtPeriodEnd` when `deactivationDate` is omitted.
   - **Stripe & Managed Payments**: Blocked Managed Payments subscriptions on ordinary `stripe`
     connections (including before `changeItems` writes), handled metered subscription items,
     derived Managed Payments checkout `total` from pre-tax `amount_subtotal` while verifying
     `amount_total >= amount_subtotal`, rejected unsupported Stripe currency exponent mismatches
     (`ISK`/`UGX`/`MGA`/3-decimal) on both requests and responses, checked `livemode` when present,
     fixed provider error attribution, enforced provider scope in `webhooks.map`, and validated
     hosted URLs.
   - **Paddle**: Fixed `transaction.completed` / `transaction.payment_failed` webhook aggregate from
     `"order"` to `"payment"`, enforced `action === "refund"` in adjustment decoding, and filtered
     `inactive` subscription items when active items exist (retaining items on paused/canceled
     subscriptions).
   - **Creem**: Fixed `credit-wallets.ts` `recoverAdjustment` (`optionalString` for
     `idempotency_key` and fail-closed on `has_more: true`) and 409 unit verification; kept minimal
     `{ walletName }` read-hint data on credit webhooks and mapped `expired` subscription status to
     retryable `unpaid`.
   - **Dodo**: Made `previous_billing_date`/`next_billing_date` optional in subscription decode,
     passed `billing_currency` for custom prices, and verified `payment.status === "succeeded"` in
     `checkout.get`.
   - **Polar**: Guarded `PendingSubscriptionUpdate.catalog_migration_id != null` in `2027-01`
     `clearScheduledChange` and `changeItems`, and refreshed reviewed `2026-10` / `2027-01` OpenAPI
     baselines against `polarsource/polar@c557deaa21219b85ea7e45a3d650984c2e594718`.
   - **Waffo**: Verified all `v1=` signatures during rotation, guarded `NaN` webhook age, checked
     GraphQL `errors` in checkout, and rejected query strings on portal URLs.
   - **Cross-provider**: Validated hosted checkout/portal HTTPS URLs, rejected empty webhook IDs,
     bounded epoch timestamps, enforced `provider` scope in webhook decode/map, and replaced raw
     `TypeError` response-decode errors with structured `PolybillError`.

## Rollout & Dependencies

- Apply D1 migration `0013_financial_hardening.sql` before deploying updated D1 stores.
- Updated runtime dependency `drizzle-orm` `0.45.2 -> 0.45.4` (`@polybill/store-drizzle`).
- Updated dev/test toolchain (`vitest`, `miniflare` unified across `store-d1` and `example-worker`,
  `wrangler`, `@changesets/cli`, `eslint`, `@typescript-eslint/*`, `prettier`, `publint`) to clear
  known security advisories.
