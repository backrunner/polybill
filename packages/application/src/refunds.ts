import {
  PolybillError,
  addMoney,
  compareMoney,
  money,
  parseId,
  type IdempotencyKey,
  type Money,
  type Order,
  type Payment,
  type PaymentId,
  type Refund,
  subtractMoney,
} from "@polybill/core";
import { requireExternalId } from "./resource-runtime.js";
import type { ResourceRuntime } from "./resource-runtime.js";
import type { ResourceCommit } from "./ports.js";

export interface CreateRefundCommand {
  readonly idempotencyKey: IdempotencyKey;
  readonly paymentId: PaymentId;
  readonly amount?: Money;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export class RefundService {
  readonly #runtime: ResourceRuntime;
  constructor(runtime: ResourceRuntime) {
    this.#runtime = runtime;
  }

  async create(command: CreateRefundCommand): Promise<Refund> {
    let requestedAmount: Money | undefined;
    if (command.amount !== undefined) {
      try {
        requestedAmount = money(command.amount.amount, command.amount.currency);
      } catch {
        throw invalidRefundRequest("Refund amount must be a valid Money value", "refund.create");
      }
      if (BigInt(requestedAmount.amount) <= 0n)
        throw invalidRefundRequest("Refund amount must be positive", "refund.create");
    }
    return this.#runtime.mutate({
      operation: "refund.create",
      key: command.idempotencyKey,
      payload: command,
      decodeReplay: decodeRefund,
      execute: async (context) => {
        const payment = await this.#runtime.options.store.getResource<Payment>(
          this.#runtime.options.tenantId,
          "payment",
          command.paymentId,
        );
        if (payment === undefined) throw missingPayment("refund.create", command.paymentId);
        if (payment.status !== "succeeded")
          throw new PolybillError("Only succeeded payments can be refunded", {
            code: "conflict",
            operation: "refund.create",
            retryable: false,
          });
        const pendingBefore = payment.pendingRefundAmount ?? moneyZero(payment.amount);
        const committed = addMoney(payment.refundedAmount, pendingBefore);
        const remaining = subtractMoney(payment.amount, committed);
        if (compareMoney(remaining, moneyZero(payment.amount)) === 0)
          throw invalidRefundRequest("Payment has no refundable balance", "refund.create");
        const isPartial =
          requestedAmount !== undefined || compareMoney(remaining, payment.amount) !== 0;
        await this.#runtime.requireCapability(
          isPartial ? "refund.partial" : "refund.full",
          context,
        );
        const port = this.#runtime.options.adapter.refunds?.create;
        if (port === undefined) throw unsupported();
        const externalPaymentId = requireExternalId(
          await this.#runtime.options.store.getExternalId(
            this.#runtime.options.tenantId,
            this.#runtime.options.connection.id,
            "payment",
            command.paymentId,
          ),
          "refund.create",
        );
        if (
          requestedAmount !== undefined &&
          (requestedAmount.currency !== payment.amount.currency ||
            BigInt(requestedAmount.amount) > BigInt(remaining.amount))
        )
          throw invalidRefundRequest(
            "Refund amount must match the payment currency and remaining balance",
            "refund.create",
          );
        const remote = await port(context, {
          externalPaymentId,
          expectedAmount: requestedAmount ?? remaining,
          ...(isPartial ? { amount: requestedAmount ?? remaining } : {}),
          ...(command.reason === undefined ? {} : { reason: command.reason }),
          metadata: command.metadata ?? {},
        });
        if (remote.value.externalPaymentId !== externalPaymentId)
          throw refundInvalid("Provider refund belongs to a different payment", "refund.decode");
        if (remote.value.status === "unknown")
          throw new PolybillError("Provider returned an unknown refund status", {
            code: "provider_response_invalid",
            operation: "refund.decode",
            retryable: false,
          });
        validateRemoteAmount(
          remote.value.amount,
          payment,
          requestedAmount,
          remaining,
          remote.value.status,
        );
        if (
          requestedAmount === undefined &&
          (remote.value.status === "pending" || remote.value.status === "succeeded") &&
          compareMoney(remote.value.amount, remaining) !== 0
        )
          throw refundInvalid(
            "Provider full refund amount does not cover the remaining payment balance",
            "refund.decode",
          );
        const refund: Refund = {
          id: parseId<"RefundId">(this.#runtime.options.ids.next("ref"), "ref"),
          paymentId: command.paymentId,
          amount: remote.value.amount,
          status: remote.value.status,
          evidence: [],
        };
        await this.#commitWithRetry("refund.commit", async () => {
          const latestPayment =
            (await this.#runtime.options.store.getResource<Payment>(
              this.#runtime.options.tenantId,
              "payment",
              command.paymentId,
            )) ?? payment;
          const commits: ResourceCommit[] = [
            {
              tenantId: this.#runtime.options.tenantId,
              connectionId: this.#runtime.options.connection.id,
              provider: this.#runtime.options.connection.provider,
              entityType: "refund",
              entityId: refund.id,
              externalId: remote.value.externalId,
              value: refund,
              evidence: remote.evidence,
              occurredAt: this.#runtime.options.clock.now(),
            },
            ...(await this.#projectPaymentCommits(
              latestPayment,
              undefined,
              refund,
              remote.evidence,
            )),
          ];
          return commits;
        });
        return refund;
      },
    });
  }
  get(id: Refund["id"]): Promise<Refund | undefined> {
    return this.#runtime.options.store.getResource(this.#runtime.options.tenantId, "refund", id);
  }

  async refresh(id: Refund["id"], idempotencyKey: IdempotencyKey): Promise<Refund> {
    return this.#runtime.mutate({
      operation: "refund.refresh",
      key: idempotencyKey,
      payload: { id },
      decodeReplay: decodeRefund,
      execute: async (context) => {
        const current = await this.get(id);
        if (current === undefined)
          throw new PolybillError("Canonical refund was not found", {
            code: "not_found",
            operation: "refund.refresh",
            retryable: false,
          });
        const port = this.#runtime.options.adapter.refunds?.get;
        if (port === undefined) throw unsupported();
        const externalId = requireExternalId(
          await this.#runtime.options.store.getExternalId(
            this.#runtime.options.tenantId,
            this.#runtime.options.connection.id,
            "refund",
            id,
          ),
          "refund.refresh",
        );
        const remote = await port(context, externalId);
        const expectedPaymentId = await this.#runtime.options.store.getExternalId(
          this.#runtime.options.tenantId,
          this.#runtime.options.connection.id,
          "payment",
          current.paymentId,
        );
        if (
          remote.value.externalId !== externalId ||
          remote.value.externalPaymentId !== expectedPaymentId
        )
          throw refundInvalid(
            "Provider refund identity does not match its mapping",
            "refund.refresh",
          );
        const remoteStatus = remote.value.status;
        if (remoteStatus === "unknown")
          throw new PolybillError("Provider returned an unknown refund status", {
            code: "provider_response_invalid",
            operation: "refund.refresh",
            retryable: false,
          });
        let committedRefund: Refund | undefined;
        await this.#commitWithRetry("refund.refresh.commit", async () => {
          const latestRefund = (await this.get(id)) ?? current;
          const payment = await this.#runtime.options.store.getResource<Payment>(
            this.#runtime.options.tenantId,
            "payment",
            latestRefund.paymentId,
          );
          if (payment === undefined) throw missingPayment("refund.refresh", latestRefund.paymentId);
          const zero = moneyZero(payment.amount);
          const pendingBefore = payment.pendingRefundAmount ?? zero;
          const reservedBefore = addMoney(payment.refundedAmount, pendingBefore);
          const accountedSucceeded =
            latestRefund.status === "succeeded"
              ? compareMoney(payment.refundedAmount, latestRefund.amount) >= 0
                ? latestRefund.amount
                : payment.refundedAmount
              : zero;
          const accountedPending = accountedPendingBefore(payment, latestRefund, zero);
          const unclampedRemaining = addMoney(
            subtractMoney(payment.amount, reservedBefore),
            addMoney(accountedSucceeded, accountedPending),
          );
          const remainingBefore =
            compareMoney(unclampedRemaining, payment.amount) > 0
              ? payment.amount
              : unclampedRemaining;
          validateRemoteAmount(
            remote.value.amount,
            payment,
            undefined,
            remainingBefore,
            remoteStatus,
          );
          const refund: Refund = {
            ...latestRefund,
            amount: remote.value.amount,
            status: remoteStatus,
          };
          committedRefund = refund;
          return [
            {
              tenantId: this.#runtime.options.tenantId,
              connectionId: this.#runtime.options.connection.id,
              provider: this.#runtime.options.connection.provider,
              entityType: "refund",
              entityId: id,
              externalId,
              expectedPreviousValue: latestRefund,
              value: refund,
              evidence: remote.evidence,
              occurredAt: this.#runtime.options.clock.now(),
            },
            ...(await this.#projectPaymentCommits(payment, latestRefund, refund, remote.evidence)),
          ];
        });
        if (committedRefund === undefined) throw new Error("Refund refresh did not produce state");
        return committedRefund;
      },
    });
  }

  async #projectPaymentCommits(
    payment: Payment,
    previous: Refund | undefined,
    next: Refund,
    evidence: unknown,
  ): Promise<readonly ResourceCommit[]> {
    const zero = moneyZero(payment.amount);
    const beforeSucceeded =
      previous?.status === "succeeded"
        ? compareMoney(payment.refundedAmount, previous.amount) >= 0
          ? previous.amount
          : payment.refundedAmount
        : zero;
    const afterSucceeded = next.status === "succeeded" ? next.amount : zero;
    const beforePending = accountedPendingBefore(payment, previous, zero);
    const afterPending = isPendingRefund(next.status) ? next.amount : zero;
    const refundedAmount = addMoney(
      subtractMoney(payment.refundedAmount, beforeSucceeded),
      afterSucceeded,
    );
    const currentPending = payment.pendingRefundAmount ?? zero;
    const pendingRefundAmount = addMoney(
      subtractMoney(currentPending, beforePending),
      afterPending,
    );
    if (compareMoney(addMoney(refundedAmount, pendingRefundAmount), payment.amount) > 0)
      throw new PolybillError("Concurrent refund exceeded the refundable payment balance", {
        code: "outcome_unknown",
        operation: "refund.commit",
        provider: this.#runtime.options.connection.provider,
        connectionId: this.#runtime.options.connection.id,
        retryable: true,
      });
    const projected: Payment = {
      ...payment,
      refundedAmount,
      ...(compareMoney(pendingRefundAmount, zero) === 0 ? {} : { pendingRefundAmount }),
    };
    if (compareMoney(pendingRefundAmount, zero) === 0 && "pendingRefundAmount" in projected) {
      const { pendingRefundAmount: _removed, ...clean } = projected;
      void _removed;
      return this.#paymentAndOrderCommits(clean, payment, previous, refundedAmount, evidence);
    }
    return this.#paymentAndOrderCommits(projected, payment, previous, refundedAmount, evidence);
  }

  async #paymentAndOrderCommits(
    projected: Payment,
    payment: Payment,
    previous: Refund | undefined,
    refundedAmount: Money,
    evidence: unknown,
  ): Promise<readonly ResourceCommit[]> {
    const commits: ResourceCommit[] = [
      {
        tenantId: this.#runtime.options.tenantId,
        connectionId: this.#runtime.options.connection.id,
        provider: this.#runtime.options.connection.provider,
        entityType: "payment",
        entityId: payment.id,
        expectedPreviousValue: payment,
        value: projected,
        evidence,
        occurredAt: this.#runtime.options.clock.now(),
      },
    ];
    const order = await this.#runtime.options.store.getResource<Order>(
      this.#runtime.options.tenantId,
      "order",
      payment.orderId,
    );
    if (order === undefined) {
      return commits;
    }
    const paymentStatus =
      compareMoney(refundedAmount, payment.amount) === 0
        ? "refunded"
        : compareMoney(refundedAmount, moneyZero(payment.amount)) > 0
          ? "partially_refunded"
          : previous?.status === "succeeded"
            ? "paid"
            : order.paymentStatus;
    if (paymentStatus === order.paymentStatus) {
      return commits;
    }
    commits.push({
      tenantId: this.#runtime.options.tenantId,
      connectionId: this.#runtime.options.connection.id,
      provider: this.#runtime.options.connection.provider,
      entityType: "order",
      entityId: order.id,
      expectedPreviousValue: order,
      value: { ...order, paymentStatus },
      evidence,
      occurredAt: this.#runtime.options.clock.now(),
    });
    return commits;
  }

  async #commitWithRetry(
    operation: string,
    buildCommits: () => Promise<readonly ResourceCommit[]>,
  ): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const commits = await buildCommits();
      try {
        await this.#runtime.options.store.commitResources(commits);
        return;
      } catch (cause) {
        if (cause instanceof PolybillError && cause.code === "conflict" && cause.retryable)
          continue;
        throw new PolybillError("Refund was accepted but canonical persistence failed", {
          code: "outcome_unknown",
          operation,
          provider: this.#runtime.options.connection.provider,
          connectionId: this.#runtime.options.connection.id,
          retryable: true,
          cause,
        });
      }
    }
    throw new PolybillError("Refund persistence conflicted after concurrent updates", {
      code: "outcome_unknown",
      operation,
      provider: this.#runtime.options.connection.provider,
      connectionId: this.#runtime.options.connection.id,
      retryable: true,
    });
  }
}

function accountedPendingBefore(
  payment: Payment,
  previous: Refund | undefined,
  zero: Money,
): Money {
  if (previous === undefined || !isPendingRefund(previous.status)) return zero;
  // Legacy payment snapshots created before pendingRefundAmount existed have undefined here.
  if (payment.pendingRefundAmount === undefined) return zero;
  if (compareMoney(payment.pendingRefundAmount, previous.amount) < 0)
    throw new PolybillError("Payment pending refund balance drifted before refresh", {
      code: "conflict",
      operation: "refund.refresh",
      retryable: true,
    });
  return previous.amount;
}

function validateRemoteAmount(
  remote: Money,
  payment: Payment,
  requested: Money | undefined,
  remaining: Money,
  status: "pending" | "succeeded" | "failed" | "canceled",
): void {
  if (remote.currency !== payment.amount.currency)
    throw refundInvalid("Provider refund currency does not match payment", "refund.decode");
  if (
    compareMoney(remote, moneyZero(payment.amount)) === 0 &&
    (status === "pending" || status === "succeeded")
  )
    throw refundInvalid("Provider returned a zero refund amount", "refund.decode");
  if (compareMoney(remote, remaining) > 0)
    throw refundInvalid("Provider refund exceeds the remaining payment balance", "refund.decode");
  if (requested !== undefined) {
    if (requested.currency !== payment.amount.currency || compareMoney(remote, requested) !== 0)
      throw refundInvalid(
        "Provider refund amount does not match the requested amount",
        "refund.decode",
      );
  }
}

function moneyZero(value: Money): Money {
  return { amount: "0" as Money["amount"], currency: value.currency };
}

function missingPayment(operation: string, paymentId: PaymentId): PolybillError {
  return new PolybillError(`Canonical payment ${paymentId} was not found`, {
    code: "not_found",
    operation,
    retryable: false,
  });
}

function isPendingRefund(status: Refund["status"]): boolean {
  return status === "pending" || status === "requires_action";
}

function invalidRefundRequest(message: string, operation: string): PolybillError {
  return new PolybillError(message, {
    code: "invalid_request",
    operation,
    retryable: false,
  });
}

function refundInvalid(message: string, operation: string): PolybillError {
  return new PolybillError(message, {
    code: "provider_response_invalid",
    operation,
    retryable: false,
  });
}
function decodeRefund(value: unknown): Refund {
  if (typeof value !== "object" || value === null || !("id" in value) || !("amount" in value))
    throw new TypeError("Stored refund replay is invalid");
  return value as Refund;
}
function unsupported() {
  return new PolybillError("Provider refund capability is unavailable", {
    code: "unsupported_capability",
    operation: "refund.create",
    retryable: false,
  });
}
