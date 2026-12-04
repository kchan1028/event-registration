import type { Quote } from './pricing';

export interface CreditAllocation {
  lines: { categoryId: string; creditCents: number }[];
  creditCents: number;
  cashCents: number;
}

/** Apply available credit to accepted entry amounts after discounts. Quote fees still require cash. */
export function allocateCredit(
  quote: Pick<Quote, 'lines' | 'totalCents'>,
  availableCents: number,
  eligibleCategoryIds: ReadonlySet<string>,
): CreditAllocation {
  let remaining = availableCents;
  const lines: CreditAllocation['lines'] = [];
  const eligible = quote.lines
    .filter((line) => eligibleCategoryIds.has(line.categoryId))
    .sort((a, b) => a.categoryId.localeCompare(b.categoryId));
  for (const line of eligible) {
    const creditCents = Math.min(remaining, line.totalCents);
    if (creditCents <= 0) continue;
    lines.push({ categoryId: line.categoryId, creditCents });
    remaining -= creditCents;
  }
  const creditCents = availableCents - remaining;
  return { lines, creditCents, cashCents: quote.totalCents - creditCents };
}

/** Split a return by original entry funding. Round the cumulative credit total for repeat-safe partial returns. */
export function proportionalEntryRefund(input: {
  entryCents: number;
  originalCreditCents: number;
  priorCashCents: number;
  priorCreditCents: number;
  amountCents: number;
}): { cashCents: number; creditCents: number } {
  const totalReturned = input.priorCashCents + input.priorCreditCents + input.amountCents;
  const creditTarget = Math.round(totalReturned * input.originalCreditCents / input.entryCents);
  const creditCents = creditTarget - input.priorCreditCents;
  return { cashCents: input.amountCents - creditCents, creditCents };
}
