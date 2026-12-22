import type {
  ProviderCheckoutCommand,
  ProviderCheckoutSnapshot,
  ProviderContext,
  ProviderOperationResult,
} from "@polybill/adapter-kit";
import {
  PolybillError,
  addMoney,
  checkCommercialPolicy,
  money,
  multiplyMoney,
  parseId,
  parseIsoDateTime,
  validateBillingInterval,
  type CustomerId,
  type EvidenceId,
  type IdempotencyKey,
  type Money,
  type PriceModel,
} from "@polybill/core";
import {
  fixedUnitAmount,
  assertCheckoutItems,
  invalidCheckout,
  parseStoredCheckoutResult,
  parseStoredPreparedCheckout,
  stableStringify,
  validatedRedirectUrl,
  type StoredPreparedCheckout,
} from "./checkout-helpers.js";
import type { CheckoutServiceOptions, CreateCheckoutResult } from "./checkout.js";
import type { IdempotencyScope } from "./ports.js";
import { trackMutation } from "./mutation-attempt.js";
import { commitRemoteCheckout } from "./checkout-result.js";

export interface CreateAdHocCheckoutItem {
  readonly skuId: ProviderCheckoutCommand["lines"][number]["skuId"];
  readonly price: PriceModel;
  readonly unitAmount?: Money;
  readonly quantity: number;
  readonly persistence: "session" | "reusable";
}

export interface CreateAdHocCheckoutCommand {
  readonly idempotencyKey: IdempotencyKey;
  readonly customerId?: CustomerId;
  readonly customerEmail?: string;
  readonly items: readonly CreateAdHocCheckoutItem[];
  readonly successUrl: string;
  readonly cancelUrl: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export class AdHocCheckoutService {
  readonly #options: CheckoutServiceOptions;

  constructor(options: CheckoutServiceOptions) {
    if (
      options.connection.tenantId !== options.tenantId ||
      options.adapter.descriptor.name !== options.connection.provider
    )
      throw new PolybillError("Connection does not match the requested tenant and provider", {
        code: "invalid_request",
        operation: "checkout.initialize",
        retryable: false,
      });
    this.#options = options;
  }

  async create(command: CreateAdHocCheckoutCommand): Promise<CreateCheckoutResult> {
    assertInput(command);
    const baseContext = await this.#context(command.idempotencyKey);
    const commercialTermsRef = await this.#assertCapability(baseContext, command.items.length);
    const scope: IdempotencyScope = {
      tenantId: this.#options.tenantId,
      connectionId: this.#options.connection.id,
      operation: "checkout.create_ad_hoc",
      key: command.idempotencyKey,
    };
    const claim = await this.#options.store.claim(
      scope,
      await this.#options.crypto.sha256(new TextEncoder().encode(stableStringify(command))),
    );
    if (claim.kind === "replay") return parseStoredCheckoutResult(claim.result);
    if (claim.kind === "conflict" || claim.kind === "in_progress")
      throw commandError(
        claim.kind === "conflict" ? "idempotency_conflict" : "conflict",
        this.#options,
      );

    let remoteObserved = false;
    let markerAttempted = false;
    const attempt = trackMutation(
      baseContext,
      claim.kind === "claimed"
        ? async () => {
            markerAttempted = true;
            await this.#options.store.markUnknown(scope, claim.leaseToken);
          }
        : undefined,
    );
    try {
      const checkout = this.#options.adapter.checkout;
      if (checkout === undefined) throw unsupported(this.#options);
      if (claim.kind === "outcome_unknown") {
        if (checkout.recoverByIdempotencyKey === undefined)
          throw commandError("outcome_unknown", this.#options);
        const prepared = parseStoredPreparedCheckout(claim.recoveryContext);
        const recovered = await checkout.recoverByIdempotencyKey(
          baseContext,
          command.idempotencyKey,
          prepared.providerCommand,
          prepared.attemptedAt,
        );
        if (recovered === undefined) throw commandError("outcome_unknown", this.#options);
        remoteObserved = true;
        return await this.#commit(scope, claim.leaseToken, prepared, recovered);
      }
      const externalCustomerId =
        command.customerId === undefined
          ? undefined
          : await this.#options.store.getExternalId(
              this.#options.tenantId,
              this.#options.connection.id,
              "customer",
              command.customerId,
            );
      const prepared = prepare(command, this.#options, commercialTermsRef, externalCustomerId);
      await this.#options.store.saveRecoveryContext(scope, claim.leaseToken, prepared);
      const remote = await checkout.create(attempt.context, prepared.providerCommand);
      remoteObserved = true;
      return await this.#commit(scope, claim.leaseToken, prepared, remote);
    } catch (error) {
      if (markerAttempted) throw error;
      if (
        (error instanceof PolybillError &&
          (error.code === "outcome_unknown" || error.code === "provider_unavailable")) ||
        remoteObserved ||
        attempt.mayHaveMutated()
      ) {
        if (claim.kind === "claimed")
          await this.#options.store.markUnknown(
            scope,
            claim.leaseToken,
            error instanceof PolybillError ? error.evidenceRef : undefined,
          );
      } else if (claim.kind === "claimed")
        await this.#options.store.release(scope, claim.leaseToken);
      throw error;
    }
  }

  async #assertCapability(context: ProviderContext, itemCount: number): Promise<EvidenceId> {
    const snapshot = await this.#options.adapter.getCapabilities(context);
    for (const key of ["checkout.hosted", "checkout.ad_hoc_price"] as const) {
      const capability = snapshot.capabilities[key];
      if (
        (capability?.support !== "native" && capability?.support !== "emulated") ||
        !capability.environments.includes(this.#options.connection.environment)
      )
        throw unsupported(this.#options, `Provider does not support ${key}`);
    }
    if (itemCount > 1) {
      const multi = snapshot.capabilities["checkout.multi_item"];
      if (
        (multi?.support !== "native" && multi?.support !== "emulated") ||
        !multi.environments.includes(this.#options.connection.environment)
      )
        throw unsupported(this.#options, "Provider does not support multi-item checkout");
    }
    const violations = checkCommercialPolicy(
      this.#options.commercialPolicy ?? {},
      snapshot.commercialTerms,
    );
    if (violations.length > 0)
      throw new PolybillError(`Commercial policy is incompatible: ${violations.join(", ")}`, {
        code: "commercial_policy_incompatible",
        operation: "checkout.create_ad_hoc",
        provider: this.#options.connection.provider,
        connectionId: this.#options.connection.id,
        retryable: false,
      });
    return snapshot.commercialTerms.evidenceRef;
  }

  async #context(idempotencyKey: IdempotencyKey): Promise<ProviderContext> {
    await this.#options.store.bindConnection(this.#options.connection);
    const now = this.#options.clock.now();
    return {
      tenantId: this.#options.tenantId,
      connection: this.#options.connection,
      credentials:
        typeof this.#options.credentials === "function"
          ? await this.#options.credentials()
          : this.#options.credentials,
      requestId: parseId<"RequestId">(this.#options.ids.next("req"), "req"),
      idempotencyKey,
      deadline: parseIsoDateTime(
        new Date(Date.parse(now) + (this.#options.timeoutMs ?? 10_000)).toISOString(),
      ),
      fetch: this.#options.fetch,
      crypto: this.#options.crypto,
      clock: this.#options.clock,
    };
  }

  async #commit(
    scope: IdempotencyScope,
    leaseToken: string,
    prepared: StoredPreparedCheckout,
    remote: ProviderOperationResult<ProviderCheckoutSnapshot>,
  ): Promise<CreateCheckoutResult> {
    return commitRemoteCheckout(this.#options, scope, leaseToken, prepared, remote);
  }
}

function prepare(
  command: CreateAdHocCheckoutCommand,
  options: CheckoutServiceOptions,
  commercialTermsRef: EvidenceId,
  externalCustomerId: string | undefined,
): StoredPreparedCheckout {
  const lines = command.items.map((item) => ({
    skuId: item.skuId,
    quantity: item.quantity,
    price: item.price,
    unitAmount: unitAmount(item.price, item.unitAmount),
  }));
  const total = lines.reduce<Money | undefined>((sum, line) => {
    const subtotal = multiplyMoney(line.unitAmount, line.quantity);
    return sum === undefined ? subtotal : addMoney(sum, subtotal);
  }, undefined);
  if (total === undefined) throw invalidCheckout("Checkout must include at least one line item");
  const orderId = parseId<"OrderId">(options.ids.next("ord"), "ord");
  return {
    orderId,
    attemptedAt: options.clock.now(),
    checkoutId: parseId<"CheckoutId">(options.ids.next("chk"), "chk"),
    paymentId: parseId<"PaymentId">(options.ids.next("pay"), "pay"),
    commercialTermsRef,
    evidenceId: parseId<"EvidenceId">(options.ids.next("evi"), "evi"),
    lines,
    providerCommand: {
      orderId,
      ...(command.customerId === undefined ? {} : { customerId: command.customerId }),
      ...(externalCustomerId === undefined ? {} : { externalCustomerId }),
      ...(command.customerEmail === undefined ? {} : { customerEmail: command.customerEmail }),
      lines,
      grossTotal: total,
      total,
      successUrl: validatedRedirectUrl(command.successUrl),
      cancelUrl: validatedRedirectUrl(command.cancelUrl),
      metadata: command.metadata ?? {},
    },
  };
}

function assertInput(command: CreateAdHocCheckoutCommand): void {
  assertCheckoutItems(command.items);
  if (command.items.some((item) => item.persistence !== "session"))
    throw invalidCheckout("Reusable ad hoc prices must be created through the catalog service");
  validatedRedirectUrl(command.successUrl);
  validatedRedirectUrl(command.cancelUrl);
}

function unitAmount(price: PriceModel, explicit: Money | undefined): Money {
  if (price.kind === "recurring" || price.kind === "seat") validateBillingInterval(price.interval);
  if (price.kind !== "custom") {
    if (explicit !== undefined)
      throw invalidCheckout("An explicit unit amount is only valid for a custom price");
    const fixed = fixedUnitAmount(price);
    return money(fixed.amount, fixed.currency);
  }
  if (explicit === undefined) throw invalidCheckout("A custom price requires an explicit amount");
  let parsed: Money;
  try {
    parsed = money(explicit.amount, explicit.currency);
  } catch {
    throw invalidCheckout("The custom price amount must be valid Money");
  }
  if (price.minimum !== undefined) {
    let min: Money;
    try {
      min = money(price.minimum.amount, price.minimum.currency);
    } catch {
      throw invalidCheckout("The custom price minimum must be valid Money");
    }
    if (parsed.currency !== min.currency)
      throw invalidCheckout("The custom price currency does not match its minimum");
    if (BigInt(parsed.amount) < BigInt(min.amount))
      throw invalidCheckout("The custom price is below its minimum");
  }
  return parsed;
}

function unsupported(options: CheckoutServiceOptions, message = "Hosted checkout is unsupported") {
  return new PolybillError(message, {
    code: "unsupported_capability",
    operation: "checkout.create_ad_hoc",
    provider: options.connection.provider,
    connectionId: options.connection.id,
    retryable: false,
  });
}

function commandError(
  code: "idempotency_conflict" | "conflict" | "outcome_unknown",
  options: CheckoutServiceOptions,
) {
  return new PolybillError(`Ad hoc checkout command failed: ${code}`, {
    code,
    operation: "checkout.create_ad_hoc",
    provider: options.connection.provider,
    connectionId: options.connection.id,
    retryable: code !== "idempotency_conflict",
  });
}
