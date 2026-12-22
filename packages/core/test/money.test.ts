import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addMoney,
  assertSettlementQuoteValid,
  checkCommercialPolicy,
  compareMoney,
  money,
  multiplyMoney,
  parseId,
  parseIsoDateTime,
  percentageOf,
  subtractMoney,
  type CommercialTermsSnapshot,
  type Money,
} from "../src/index.js";

describe("money", () => {
  it("never loses integer precision", () => {
    const left = money("900719925474099312345", "USD");
    const right = money("2", "USD");
    expect(addMoney(left, right).amount).toBe("900719925474099312347");
  });

  it("rejects currency mixing and negative results", () => {
    expect(() => addMoney(money("1", "USD"), money("1", "EUR"))).toThrow(/currencies/);
    expect(() => subtractMoney(money("1", "USD"), money("2", "USD"))).toThrow(/negative/);
  });

  it("rounds basis points deterministically", () => {
    expect(percentageOf(money("101", "USD"), 5000, "half_up").amount).toBe("51");
    expect(percentageOf(money("101", "USD"), 5000, "down").amount).toBe("50");
  });

  it("preserves addition/subtraction for arbitrary non-negative amounts", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n }), fc.bigInt({ min: 0n }), (a, b) => {
        const sum = addMoney(money(a.toString(), "USD"), money(b.toString(), "USD"));
        expect(subtractMoney(sum, money(b.toString(), "USD")).amount).toBe(a.toString());
      }),
    );
  });

  it("re-validates malformed or negative Money inputs in every arithmetic operation", () => {
    const forgedNegative = { amount: "-500", currency: "USD" } as unknown as Money;
    const forgedDecimal = { amount: "10.50", currency: "USD" } as unknown as Money;
    const valid = money("1000", "USD");
    expect(() => addMoney(valid, forgedNegative)).toThrow();
    expect(() => subtractMoney(valid, forgedNegative)).toThrow();
    expect(() => multiplyMoney(forgedNegative, 2)).toThrow();
    expect(() => percentageOf(forgedDecimal, 1000, "half_up")).toThrow();
    expect(() => compareMoney(valid, forgedNegative)).toThrow();
  });

  it("rejects malformed settlement expiry and unknown commercial policy values", () => {
    const now = parseIsoDateTime("2026-08-25T00:00:00.000Z");
    expect(() =>
      assertSettlementQuoteValid(
        {
          id: parseId<"SettlementQuoteId">("quote_malformed", "quote"),
          pricingAmount: money("1000", "USD"),
          settlementAmount: {
            amount: "10000000" as never,
            asset: {
              network: "eip155:8453",
              assetId: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              symbol: "USDC",
              decimals: 6,
            },
          },
          source: "merchant_fixed",
          quotedAt: now,
          expiresAt: "not-a-timestamp" as never,
        },
        money("1000", "USD"),
        now,
      ),
    ).toThrow();
    const terms: CommercialTermsSnapshot = {
      model: "payment_processor",
      sellerOfRecord: "merchant",
      taxCalculation: "merchant",
      taxInvoiceIssuer: "merchant",
      disputeResponsibility: "merchant",
      observedAt: now,
      evidenceRef: parseId<"EvidenceId">("evi_commpolicy", "evi"),
    };
    expect(() => checkCommercialPolicy({ sellerOfRecord: "unrecognized" as never }, terms)).toThrow(
      /sellerOfRecord/,
    );
  });
});
