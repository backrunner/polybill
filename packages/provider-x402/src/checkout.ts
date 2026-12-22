import {
  epochSecondsToIso,
  invalid,
  type CheckoutProvider,
  type ProviderCheckoutSnapshot,
  type ProviderContext,
  type ProviderOperationResult,
} from "@polybill/adapter-kit";
import { PolybillError } from "@polybill/core";
import { createPaymentRef, getRef, listRefs } from "x402-paysdk/merchant";
import { InjectedMerchantClient } from "./client.js";
import { assertX402Environment, assertX402RefUrl, type X402AdapterOptions } from "./config.js";
import { decodePaymentRef, decodePaymentRefSnapshot, decodeRefList } from "./refs-codec.js";

export function createX402Checkout(options: X402AdapterOptions): CheckoutProvider {
  return {
    async create(context, command) {
      assertX402Environment(options, context.connection.environment, "x402.checkout.create");
      if (command.discount !== undefined)
        throw unsupported(context, "x402 does not support canonical checkout discounts");
      if (command.total.currency !== options.settlement.pricingCurrency)
        throw unsupported(
          context,
          "x402 fixed settlement only accepts the configured pricing currency",
        );
      if (BigInt(command.total.amount) <= 0n)
        throw new PolybillError("x402 checkout total must be positive", {
          code: "invalid_request",
          operation: "x402.checkout.create",
          provider: "x402",
          connectionId: context.connection.id,
          retryable: false,
        });
      const amount = toAtomicAmount(command.total.amount, options.settlement.atomicPerMinor);
      const ref = decodePaymentRef(
        await createPaymentRef(client(context, options), {
          payTo: options.payTo,
          network: options.network,
          asset: "USDC",
          amount,
          invoiceId: command.orderId,
          ...(options.notifyUrl === undefined ? {} : { notifyUrl: options.notifyUrl }),
          ...(options.expiresInSeconds === undefined
            ? {}
            : { expiresInSecs: options.expiresInSeconds }),
          label: `Polybill order ${command.orderId}`,
        }),
      );
      if (
        ref.snapshot.network !== options.network ||
        ref.snapshot.payTo.toLowerCase() !== options.payTo.toLowerCase() ||
        ref.snapshot.asset !== "USDC" ||
        ref.snapshot.amount !== amount ||
        (ref.snapshot.invoiceId !== undefined && ref.snapshot.invoiceId !== command.orderId)
      )
        throw invalid("x402", "x402.checkout.create");
      const url = assertX402RefUrl(
        ref.refUrl,
        options.gateway,
        context.connection.environment,
        "x402.checkout.create",
      );
      assertX402RefUrl(
        ref.snapshot.resource,
        options.gateway,
        context.connection.environment,
        "x402.checkout.create",
      );
      const value: ProviderCheckoutSnapshot = {
        externalId: ref.refId,
        status: "open",
        url,
        ...(ref.snapshot.expiresAt === undefined
          ? {}
          : {
              expiresAt: epochSecondsToIso(ref.snapshot.expiresAt, "x402", "x402.checkout.create"),
            }),
        total: command.total,
        rawStatus: "active",
      };
      return result(context, value);
    },
    async get(context, externalId) {
      assertX402Environment(options, context.connection.environment, "x402.checkout.read");
      const ref = decodePaymentRefSnapshot(await getRef(client(context, options), externalId));
      if (
        ref.network !== options.network ||
        ref.payTo.toLowerCase() !== options.payTo.toLowerCase() ||
        ref.asset !== "USDC"
      )
        throw invalid("x402", "x402.checkout.read");
      const url = assertX402RefUrl(
        ref.resource,
        options.gateway,
        context.connection.environment,
        "x402.checkout.read",
      );
      const expiresAt =
        ref.expiresAt === undefined
          ? undefined
          : epochSecondsToIso(ref.expiresAt, "x402", "x402.checkout.read");
      const expired =
        expiresAt !== undefined && Date.parse(expiresAt) <= Date.parse(context.clock.now());
      const value: ProviderCheckoutSnapshot = {
        externalId,
        status: expired ? "expired" : "open",
        url,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        rawStatus: expired ? "expired" : "active",
      };
      return result(context, value);
    },
    async recoverByIdempotencyKey(context, _key, command) {
      assertX402Environment(options, context.connection.environment, "x402.checkout.recover");
      const amount = toAtomicAmount(command.total.amount, options.settlement.atomicPerMinor);
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < 100; page += 1) {
        const refs = decodeRefList(
          await listRefs(client(context, options), {
            payTo: options.payTo,
            limit: 100,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        const match = refs.items.find(
          (item) =>
            item.invoiceId === command.orderId &&
            item.network === options.network &&
            item.payTo.toLowerCase() === options.payTo.toLowerCase() &&
            item.asset === "USDC" &&
            item.amount === amount,
        );
        if (match !== undefined) {
          const snapshot = decodePaymentRefSnapshot(
            await getRef(client(context, options), match.refId),
          );
          if (
            snapshot.network !== options.network ||
            snapshot.payTo.toLowerCase() !== options.payTo.toLowerCase() ||
            snapshot.asset !== "USDC" ||
            snapshot.amount !== amount ||
            snapshot.invoiceId !== command.orderId
          )
            throw invalid("x402", "x402.checkout.recover");
          const url = assertX402RefUrl(
            snapshot.resource,
            options.gateway,
            context.connection.environment,
            "x402.checkout.recover",
          );
          const expiresAt =
            match.expiresAt === undefined
              ? undefined
              : epochSecondsToIso(match.expiresAt, "x402", "x402.checkout.recover");
          const expired =
            expiresAt !== undefined && Date.parse(expiresAt) <= Date.parse(context.clock.now());
          return result(context, {
            externalId: match.refId,
            status: match.status === "revoked" ? "canceled" : expired ? "expired" : "open",
            url,
            ...(expiresAt === undefined ? {} : { expiresAt }),
            total: command.total,
            rawStatus: match.status === "revoked" ? "revoked" : expired ? "expired" : match.status,
          });
        }
        if (refs.nextCursor === undefined) return undefined;
        if (seenCursors.has(refs.nextCursor)) throw invalid("x402", "x402.checkout.recover");
        seenCursors.add(refs.nextCursor);
        cursor = refs.nextCursor;
      }
      throw invalid("x402", "x402.checkout.recover");
    },
  };
}

function toAtomicAmount(amount: string, atomicPerMinor: string): string {
  return (BigInt(amount) * BigInt(atomicPerMinor)).toString();
}

function client(context: ProviderContext, options: X402AdapterOptions): InjectedMerchantClient {
  const apiKey = context.credentials.apiKey;
  if (apiKey === undefined)
    throw new PolybillError("x402 merchant API key is missing", {
      code: "authentication_failed",
      operation: "x402.authenticate",
      provider: "x402",
      connectionId: context.connection.id,
      retryable: false,
    });
  return new InjectedMerchantClient(context, {
    gateway: options.gateway,
    apiKey,
    payTo: options.payTo,
    network: options.network,
    notifyNonceStore: options.nonceStore,
  });
}

function result(
  context: ProviderContext,
  value: ProviderCheckoutSnapshot,
): ProviderOperationResult<ProviderCheckoutSnapshot> {
  return {
    value,
    evidence: {
      provider: "x402",
      environment: context.connection.environment,
      externalId: value.externalId,
      observedAt: context.clock.now(),
      rawStatus: value.rawStatus,
    },
    idempotency: "both",
    warnings: [
      {
        code: "manual_reauthorization",
        message: "x402 settlement requires a payer authorization for every payment",
      },
    ],
  };
}

function unsupported(context: ProviderContext, message: string): PolybillError {
  return new PolybillError(message, {
    code: "unsupported_capability",
    operation: "x402.checkout.create",
    provider: "x402",
    connectionId: context.connection.id,
    retryable: false,
  });
}
