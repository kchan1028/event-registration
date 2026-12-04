import { expect, it } from 'vitest';
import { allocateCredit, proportionalEntryRefund } from '../src/shared/creditAllocation';
import { buildBerkeleyOmniumEvent } from '../src/shared/berkeleyOmnium';
import { quote } from '../src/shared/pricing';

function pricedWeekend() {
  const { config } = buildBerkeleyOmniumEvent();
  const categoryIds = ['RR-M35-34', 'CR-M35-34'].map((code) => config.categories.find((category) => category.timingCode === code)!.id);
  return { categoryIds, weekend: quote(config, categoryIds, '2027-03-15') };
}

it('uses discounted entry amounts without paying fees or changing the quote', () => {
  const { categoryIds, weekend } = pricedWeekend();
  const withFees = { ...weekend, totalCents: weekend.totalCents + 250 };
  const snapshot = structuredClone(withFees);
  const result = allocateCredit(withFees, 20000, new Set(categoryIds));
  expect(result.creditCents).toBe(13000);
  expect(result.cashCents).toBe(250);
  expect(result.lines.map(({ categoryId, creditCents }) => [categoryId, creditCents]).sort())
    .toEqual(weekend.lines.map(({ categoryId, totalCents }) => [categoryId, totalCents]).sort());
  expect(withFees).toEqual(snapshot);
});

it('leaves unavailable categories payable in cash and can use a partial balance', () => {
  const { categoryIds, weekend } = pricedWeekend();
  const [road] = categoryIds;
  expect(allocateCredit(weekend, 3000, new Set([road]))).toEqual({
    lines: [{ categoryId: road, creditCents: 3000 }], creditCents: 3000, cashCents: 10000,
  });
  expect(allocateCredit(weekend, 3000, new Set())).toEqual({ lines: [], creditCents: 0, cashCents: 13000 });
  expect(allocateCredit(weekend, 13000, new Set(categoryIds)).cashCents).toBe(0);
});

it('rounds mixed refunds cumulatively and returns exactly the original sources at the full amount', () => {
  const entryCents = 7;
  const originalCreditCents = 3;
  const funding = { entryCents, originalCreditCents };
  const first = proportionalEntryRefund({ ...funding, priorCashCents: 0, priorCreditCents: 0, amountCents: 1 });
  const second = proportionalEntryRefund({ ...funding, priorCashCents: first.cashCents, priorCreditCents: first.creditCents, amountCents: 1 });
  const returned = { cashCents: first.cashCents + second.cashCents, creditCents: first.creditCents + second.creditCents };
  expect(returned).toEqual(proportionalEntryRefund({ ...funding, priorCashCents: 0, priorCreditCents: 0, amountCents: 2 }));
  const last = proportionalEntryRefund({ ...funding, priorCashCents: returned.cashCents, priorCreditCents: returned.creditCents, amountCents: 5 });
  expect([returned.cashCents + last.cashCents, returned.creditCents + last.creditCents]).toEqual([4, 3]);
});
