import { expect, it } from 'vitest';
import { withdrawalPolicySentence } from '../src/web/WithdrawalRequest';

it('never denies a written refund policy when only the automatic amount is missing', () => {
  // The preview knows the refund rules, not the policy text the receipt shows.
  const sentence = withdrawalPolicySentence({ entryId: 'e', categoryId: 'c', categoryName: 'Cat 4', amountPaidCents: 3500, onDate: '2027-04-01', entitlement: null });
  expect(sentence).toBe('You paid $35 for this entry. This event sets no automatic refund amount, so the organizer decides what, if anything, comes back. Your receipt shows any refund policy you accepted.');
});
