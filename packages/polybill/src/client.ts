import {
  createWebCryptoPort,
  type CapabilitySnapshot,
  type CredentialResolver,
  type CryptoPort,
  type ProviderAdapter,
  type ProviderContext,
  type ResolvedCredentials,
} from "@polybill/adapter-kit";
import {
  CatalogService,
  CatalogSyncService,
  CheckoutService,
  CommerceQueryService,
  CustomerService,
  DiscountService,
  DiscountSyncService,
  RefundService,
  ReconciliationService,
  ResourceRuntime,
  SubscriptionService,
  SubscriptionAuthorizationService,
  SubscriptionScheduleService,
  CreditService,
  CreditWalletService,
  UsageService,
  type BillingStore,
  type ApplicationStore,
  type IdGenerator,
  type Logger,
} from "@polybill/application";
import {
  parseId,
  parseIsoDateTime,
  type Clock,
  type CommercialPolicy,
  type ConnectionRef,
  type TenantId,
} from "@polybill/core";
import {
  EntitlementService,
  LicenseService,
  VoucherService,
  type LicensingStore,
  type SecretCrypto,
} from "@polybill/licensing";
import { MigrationRunner, type MigrationRunnerOptions } from "@polybill/migration";
import {
  createWebhookConsumer,
  createWebhookHandler,
  providerSlug,
  type InboxRecord,
  type WebhookConnectionResolver,
  type WebhookInboxStore,
  type WebhookQueue,
} from "@polybill/webhooks";
import { noopLogger, SecureIdGenerator, systemClock } from "./runtime.js";
import { createModeration, type ModerationClient } from "./moderation.js";

export interface PolybillOptions {
  readonly tenantId: TenantId;
  readonly connection: ConnectionRef;
  readonly credentials: ResolvedCredentials | CredentialResolver;
  readonly adapter: ProviderAdapter;
  readonly store: ApplicationStore;
  readonly crypto?: CryptoPort;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  readonly fetch?: typeof globalThis.fetch;
  readonly logger?: Logger;
  readonly commercialPolicy?: CommercialPolicy;
  readonly timeoutMs?: number;
  readonly billing?: { readonly store: BillingStore };
  readonly licensing?: {
    readonly store: LicensingStore;
    readonly crypto: SecretCrypto;
  };
  readonly migration?: MigrationRunnerOptions;
  readonly webhooks?: {
    readonly resolver: WebhookConnectionResolver;
    readonly inbox: WebhookInboxStore;
    readonly queue: WebhookQueue;
    readonly adapters?: ReadonlyMap<string, ProviderAdapter>;
    readonly maxBodyBytes?: number;
    readonly now?: () => string;
  };
}

export interface PolybillClient {
  readonly catalog: CatalogService;
  readonly catalogSync: CatalogSyncService;
  readonly customers: CustomerService;
  readonly checkouts: CheckoutService;
  readonly orders: {
    get(
      id: Parameters<CommerceQueryService["order"]>[0],
    ): ReturnType<CommerceQueryService["order"]>;
  };
  readonly payments: {
    get(
      id: Parameters<CommerceQueryService["payment"]>[0],
    ): ReturnType<CommerceQueryService["payment"]>;
  };
  readonly refunds: RefundService;
  readonly subscriptions: SubscriptionService;
  readonly subscriptionAuthorizations: SubscriptionAuthorizationService;
  readonly subscriptionSchedules: SubscriptionScheduleService | undefined;
  readonly credits: CreditService | undefined;
  readonly creditWallets: CreditWalletService;
  readonly moderation: ModerationClient | undefined;
  readonly usage: UsageService | undefined;
  readonly reconcile: ReconciliationService;
  readonly discounts: DiscountService;
  readonly discountSync: DiscountSyncService;
  readonly entitlements: EntitlementService | undefined;
  readonly licenses: LicenseService | undefined;
  readonly vouchers: VoucherService | undefined;
  readonly migrations: MigrationRunner | undefined;
  readonly webhooks: {
    readonly handler: ((request: Request) => Promise<Response>) | undefined;
    readonly consume: ((record: InboxRecord) => Promise<void>) | undefined;
  };
  getCapabilities(): Promise<CapabilitySnapshot>;
}

export function createPolybill(options: PolybillOptions): PolybillClient {
  const crypto = options.crypto ?? createWebCryptoPort();
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? new SecureIdGenerator(crypto);
  const fetch = options.fetch ?? globalThis.fetch;
  if (fetch === undefined) throw new Error("Fetch is unavailable in this runtime");

  const shared = {
    tenantId: options.tenantId,
    connection: options.connection,
    credentials: options.credentials,
    adapter: options.adapter,
    store: options.store,
    crypto,
    clock,
    ids,
    fetch,
    logger: options.logger ?? noopLogger,
    ...(options.commercialPolicy === undefined
      ? {}
      : { commercialPolicy: options.commercialPolicy }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
  const resources = new ResourceRuntime(shared);
  const queries = new CommerceQueryService(resources);
  const entitlements =
    options.licensing === undefined
      ? undefined
      : new EntitlementService({
          store: options.licensing.store,
          crypto: options.licensing.crypto,
          ids,
          clock,
        });
  const discounts = new DiscountService({
    tenantId: options.tenantId,
    store: options.store,
    crypto,
    ids,
    clock,
  });
  const licenses =
    options.licensing === undefined
      ? undefined
      : new LicenseService({
          store: options.licensing.store,
          crypto: options.licensing.crypto,
          ids,
          clock,
        });
  const vouchers =
    options.licensing === undefined
      ? undefined
      : new VoucherService({
          store: options.licensing.store,
          crypto: options.licensing.crypto,
          ids,
          clock,
        });

  const webhookAdapters =
    options.webhooks?.adapters ??
    new Map([[providerSlug(options.connection.provider), options.adapter]]);
  const webhookHandler =
    options.webhooks === undefined
      ? undefined
      : createWebhookHandler({
          adapters: webhookAdapters,
          inbox: options.webhooks.inbox,
          queue: options.webhooks.queue,
          resolver: options.webhooks.resolver,
          ...(options.webhooks.maxBodyBytes === undefined
            ? {}
            : { maxBodyBytes: options.webhooks.maxBodyBytes }),
          ...(options.webhooks.now === undefined ? {} : { now: options.webhooks.now }),
        });
  const webhookConsumer =
    options.webhooks === undefined
      ? undefined
      : createWebhookConsumer({
          adapters: webhookAdapters,
          inbox: options.webhooks.inbox,
          mappingStore: options.store,
        });

  return {
    catalog: new CatalogService(resources),
    catalogSync: new CatalogSyncService(resources),
    customers: new CustomerService(resources),
    checkouts: new CheckoutService(shared),
    orders: { get: (id) => queries.order(id) },
    payments: { get: (id) => queries.payment(id) },
    refunds: new RefundService(resources),
    subscriptions: new SubscriptionService(resources),
    subscriptionAuthorizations: new SubscriptionAuthorizationService(resources),
    subscriptionSchedules:
      options.billing === undefined
        ? undefined
        : new SubscriptionScheduleService(resources, options.billing.store),
    credits:
      options.billing === undefined
        ? undefined
        : new CreditService(resources, options.billing.store),
    creditWallets: new CreditWalletService(resources),
    moderation:
      options.adapter.moderation === undefined
        ? undefined
        : createModeration({
            connection: options.connection,
            credentials: options.credentials,
            provider: options.adapter.moderation,
            crypto,
            ids,
            clock,
            fetch,
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          }),
    usage:
      options.billing === undefined
        ? undefined
        : new UsageService(resources, options.billing.store),
    reconcile: new ReconciliationService(resources),
    discounts,
    discountSync: new DiscountSyncService(resources),
    entitlements,
    licenses,
    vouchers,
    migrations:
      options.migration === undefined ? undefined : new MigrationRunner(options.migration),
    webhooks: { handler: webhookHandler, consume: webhookConsumer },
    async getCapabilities() {
      const context = await providerContext(shared, undefined);
      const snapshot = await options.adapter.getCapabilities(context);
      if (options.billing === undefined) return snapshot;
      const emulated = {
        support: "emulated",
        fidelity: "workflow",
        strategy: "polybill_control_plane",
        environments: [options.connection.environment],
        constraints: {},
        migration: "portable",
      } as const;
      const items = snapshot.capabilities["subscription.change_items"];
      const reads = snapshot.capabilities["subscription.read"];
      const existingCredit = snapshot.capabilities["usage.credit"];
      const existingSchedule = snapshot.capabilities["subscription.schedule"];
      return {
        ...snapshot,
        capabilities: {
          ...snapshot.capabilities,
          ...(existingCredit?.support === "native"
            ? {}
            : {
                "usage.credit": {
                  ...emulated,
                  fidelity: "exact",
                  constraints: { providerWallet: false, negativeBalance: false },
                },
              }),
          ...(existingSchedule?.support !== "native" &&
          items !== undefined &&
          items.support !== "unsupported" &&
          reads !== undefined &&
          reads.support !== "unsupported"
            ? {
                "subscription.schedule": {
                  ...emulated,
                  strategy: "host_scheduled_item_changes",
                  constraints: {
                    requiresHostScheduler: true,
                    exactInvoiceTiming: false,
                    maximumPhases: 10,
                  },
                },
              }
            : {}),
        },
      };
    },
  };
}

async function providerContext(
  options: {
    readonly tenantId: TenantId;
    readonly connection: ConnectionRef;
    readonly credentials: ResolvedCredentials | CredentialResolver;
    readonly store: ApplicationStore;
    readonly crypto: CryptoPort;
    readonly clock: Clock;
    readonly ids: IdGenerator;
    readonly fetch: typeof globalThis.fetch;
    readonly timeoutMs?: number;
  },
  idempotencyKey: ProviderContext["idempotencyKey"],
): Promise<ProviderContext> {
  await options.store.bindConnection(options.connection);
  const now = options.clock.now();
  const credentials =
    typeof options.credentials === "function" ? await options.credentials() : options.credentials;
  return {
    tenantId: options.tenantId,
    connection: options.connection,
    credentials,
    requestId: parseId<"RequestId">(options.ids.next("req"), "req"),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    deadline: parseIsoDateTime(
      new Date(Date.parse(now) + (options.timeoutMs ?? 10_000)).toISOString(),
    ),
    fetch: options.fetch,
    crypto: options.crypto,
    clock: options.clock,
  };
}
