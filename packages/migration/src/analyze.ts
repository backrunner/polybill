import type { MigrationPage, ProviderSourceScanner } from "./ports.js";
import type { MigrationEntityType } from "./types.js";

export interface AnalyzeResult {
  readonly counts: Readonly<Partial<Record<MigrationEntityType, number>>>;
  readonly samples: Readonly<
    Partial<Record<MigrationEntityType, readonly Readonly<Record<string, unknown>>[]>>
  >;
}

export async function analyzeSource(
  scanner: ProviderSourceScanner,
  entityTypes: readonly MigrationEntityType[],
  sampleLimit = 10,
  maxPagesPerType = 10_000,
): Promise<AnalyzeResult> {
  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 1_000)
    throw new RangeError("sampleLimit must be an integer between 0 and 1000");
  if (!Number.isSafeInteger(maxPagesPerType) || maxPagesPerType < 1)
    throw new RangeError("maxPagesPerType must be a positive safe integer");
  const counts: Partial<Record<MigrationEntityType, number>> = {};
  const samples: Partial<
    Record<MigrationEntityType, readonly Readonly<Record<string, unknown>>[]>
  > = {};
  for (const type of entityTypes) {
    let cursor: string | undefined;
    let count = 0;
    let pages = 0;
    const seenCursors = new Set<string>();
    const selected: Readonly<Record<string, unknown>>[] = [];
    do {
      pages += 1;
      if (pages > maxPagesPerType)
        throw new RangeError(`Source scan exceeded ${maxPagesPerType} pages for ${type}`);
      const page: MigrationPage = await scanner.scan(type, cursor);
      count += page.items.length;
      selected.push(...page.items.slice(0, Math.max(0, sampleLimit - selected.length)).map(redact));
      if (page.nextCursor !== undefined) {
        if (page.nextCursor === cursor || seenCursors.has(page.nextCursor))
          throw new RangeError(`Source scan returned a repeated cursor for ${type}`);
        seenCursors.add(page.nextCursor);
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    counts[type] = count;
    samples[type] = selected;
  }
  return { counts, samples };
}

const sensitivePattern =
  /(?:^|[_-])(?:email|name|address|phone|token|secret|password|passwd|private[_-]?key|pan|cvc|cvv|iban|card[_-]?number|account[_-]?number|routing[_-]?number|bank[_-]?account|license[_-]?key|api[_-]?key|signature)(?:$|[_-])/i;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return sensitivePattern.test(normalized);
}

function redact(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveKey(key) ? "[REDACTED]" : redactValue(item),
    ]),
  );
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object")
    return redact(value as Readonly<Record<string, unknown>>);
  return value;
}
