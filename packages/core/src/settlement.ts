import type { SettlementQuoteId } from "./ids.js";
import { money, type AssetAmount, type Money } from "./money.js";
import { parseIsoDateTime, type IsoDateTime } from "./time.js";

export interface SettlementQuote {
  readonly id: SettlementQuoteId;
  readonly pricingAmount: Money;
  readonly settlementAmount: AssetAmount;
  readonly source: "merchant_fixed" | "quote_provider";
  readonly quotedAt: IsoDateTime;
  readonly expiresAt: IsoDateTime;
}

export function assertSettlementQuoteValid(
  quote: SettlementQuote,
  expected: Money,
  now: IsoDateTime,
): void {
  const quoted = money(quote.pricingAmount.amount, quote.pricingAmount.currency);
  const target = money(expected.amount, expected.currency);
  if (quoted.amount !== target.amount || quoted.currency !== target.currency) {
    throw new TypeError("Settlement quote pricing amount does not match the order");
  }
  const expiresAt = parseIsoDateTime(quote.expiresAt);
  const current = parseIsoDateTime(now);
  if (Date.parse(expiresAt) <= Date.parse(current)) {
    throw new RangeError("Settlement quote has expired");
  }
}
