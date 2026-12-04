// @covers src/server/reconciliation.ts
import type { APIRequestContext } from '@playwright/test';
import { parseCsv } from '../src/shared/csv';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import type { RefundRules } from '../src/shared/schema';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

// Local credit is evidence beside cash: one redemption per paid entry, restorations without the
// caller's request id, and a withdrawal credit on its source order. An unpaid hold is not redeemed.

const EXPIRES_AT = '2030-10-01T00:00:00Z';
const FULL_CASH: RefundRules = {
  tiers: [{ daysBefore: 0, percent: 100 }], returnAs: 'cash', organizerCancellation: 'full_refund',
};

type Config = { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: string } };
type Entry = { id: string; categoryId: string; amountPaidCents: number };
type Order = { id: string; orderNumber: string; totalCents: number; entries: Entry[] };

function rider(config: Config, email: string, requestId: string, codes: string[], creditId?: string) {
  return {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true as const,
    ...(creditId ? { creditId } : {}),
    categoryIds: codes.map((code) => config.categories.find((row) => row.timingCode === code)!.id),
    rider: {
      firstName: 'Evidence', lastName: 'Credit', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0177' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Evidence Credit', signerRole: 'rider' },
  };
}

async function place(request: APIRequestContext, eventId: string, config: Config, email: string, requestId: string, codes: string[], creditId?: string) {
  const headers = { Authorization: `Bearer test:${email}` };
  const response = await request.post(`/api/rider/events/${eventId}/orders`, { headers, data: rider(config, email, requestId, codes, creditId) });
  expect(response.status(), await response.text()).toBe(201);
  const body = await response.json();
  return { headers, order: body as Order & { creditAllocation?: { redeemedCents: number; cashPortionCents: number } } };
}

async function evidence(request: APIRequestContext, eventId: string) {
  const response = await request.get(`/api/events/${eventId}/exports/reconciliation.csv`);
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  const [header, ...rows] = parseCsv(text);
  return {
    text,
    header,
    records(orderId: string, kind: string) {
      return rows
        .filter((row) => row[header.indexOf('order_id')] === orderId && row[header.indexOf('record_kind')] === kind)
        .map((row) => Object.fromEntries(header.map((column, index) => [column, row[index]])));
    },
  };
}

test('reconciliation evidence lists redeemed, restored and issued credit without the request', { tag: '@smoke' }, async ({ page }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.refundRules = REFUND_TEMPLATES.credit_only.rules;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  const email = `recon-credit-${eventId}@example.test`;

  const sourcePlaced = await place(page.request, eventId, config, email, `recon-src-${eventId}`.slice(0, 64), ['RR-M35-34']);
  const sourcePaid = await page.request.post(`/api/orders/${sourcePlaced.order.id}/payment`, {
    headers: sourcePlaced.headers, data: { attemptId: `recon-src-pay-${eventId}`.slice(0, 64), outcome: 'success' },
  });
  expect(sourcePaid.status(), await sourcePaid.text()).toBe(200);
  const source = await sourcePaid.json() as Order;
  const sourceEntryId = source.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${sourceEntryId}/withdraw`, { data: { reason: 'Fictional withdrawal before credit evidence' } })).status()).toBe(200);
  const issued = await page.request.post(`${eventUrl}/demo-withdrawal-credits`, { data: {
    requestId: `recon-issued-${eventId}`, entryId: sourceEntryId, expiresAt: EXPIRES_AT, reason: 'Fictional withdrawal evidence',
  } });
  expect(issued.status(), await issued.text()).toBe(201);
  const withdrawalCreditId = (await issued.json()).id as string;

  const granted = await page.request.post(`${eventUrl}/demo-credits`, { data: {
    requestId: `recon-grant-${eventId}`, recipientOrderId: source.id, cents: 7000, expiresAt: EXPIRES_AT, reason: 'Fictional spending evidence',
  } });
  expect(granted.status(), await granted.text()).toBe(201);
  const spendingCreditId = (await granted.json()).id as string;

  const next = await (await page.request.get(eventUrl)).json();
  next.config.registration.refundRules = FULL_CASH;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: next.config, revision: next.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true, acknowledgeImpact: true })).status()).toBe(200);
  const cashConfig = (await (await page.request.get(eventUrl)).json()).config as Config;

  const held = await place(page.request, eventId, cashConfig, email, `recon-spend-${eventId}`.slice(0, 64), ['RR-M35-34', 'CR-M35-34'], spendingCreditId);
  const beforePay = await evidence(page.request, eventId);
  expect(beforePay.records(held.order.id, 'credit_redemption')).toEqual([]);
  const paid = await page.request.post(`/api/orders/${held.order.id}/payment`, {
    headers: held.headers, data: { attemptId: `recon-spend-pay-${eventId}`.slice(0, 64), outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  const spent = await paid.json() as Order & { creditAllocation: { redeemedCents: number } };
  expect(spent.creditAllocation.redeemedCents).toBe(7000);

  let remaining = 7000;
  const funded = [...spent.entries].sort((a, b) => a.categoryId.localeCompare(b.categoryId)).flatMap((entry) => {
    const amount = Math.min(remaining, entry.amountPaidCents);
    remaining -= amount;
    return amount > 0 ? [{ ...entry, amount }] : [];
  });
  expect(funded.map((entry) => entry.amount).reduce((sum, amount) => sum + amount, 0)).toBe(7000);
  const mixed = funded.find((entry) => entry.amount < entry.amountPaidCents);
  expect(mixed).toBeTruthy();

  const reserved = await place(page.request, eventId, cashConfig, email, `recon-held-${eventId}`.slice(0, 64), ['RR-D23'], withdrawalCreditId);

  const firstDownload = await evidence(page.request, eventId);
  expect(firstDownload.header).toEqual([
    'generated_at', 'basis', 'order_id', 'order_number', 'order_status', 'order_total_cents', 'record_kind', 'record_id',
    'provider', 'provider_reference', 'payment_reference', 'session_reference', 'entry_id', 'amount_cents', 'outcome',
    'result_status', 'recorded_at', 'updated_at',
  ]);
  const redemptions = firstDownload.records(spent.id, 'credit_redemption');
  expect(redemptions.map((row) => [row.entry_id, row.amount_cents]).sort()).toEqual(
    funded.map((entry) => [entry.id, String(entry.amount)]).sort(),
  );
  for (const row of redemptions) {
    expect(row).toMatchObject({
      basis: 'local_record_not_provider_settlement', order_id: spent.id, order_number: spent.orderNumber,
      order_status: 'confirmed', order_total_cents: String(spent.totalCents), provider: 'local_credit',
      provider_reference: '', payment_reference: '', session_reference: '', outcome: '', result_status: 'redeemed', updated_at: '',
    });
    expect(row.record_id).toMatch(/^redeem_[0-9a-f]{16}$/);
    expect(row.record_id).not.toContain(spendingCreditId);
    expect(row.recorded_at).not.toBe('');
  }
  expect(new Set(redemptions.map((row) => row.record_id)).size).toBe(funded.length);
  expect(firstDownload.records(reserved.order.id, 'credit_redemption')).toEqual([]);
  expect(firstDownload.records(source.id, 'payment_attempt').length).toBeGreaterThan(0);
  expect(firstDownload.records(spent.id, 'payment_attempt').length).toBeGreaterThan(0);
  expect(firstDownload.records(source.id, 'credit_issued')).toEqual([expect.objectContaining({
    basis: 'local_record_not_provider_settlement', order_id: source.id, order_number: source.orderNumber,
    order_status: 'confirmed', order_total_cents: String(source.totalCents), record_id: withdrawalCreditId,
    provider: 'local_credit', provider_reference: '', payment_reference: '', session_reference: '',
    entry_id: sourceEntryId, amount_cents: String(source.totalCents), outcome: '', result_status: 'issued', updated_at: '',
  })]);
  expect(firstDownload.records(source.id, 'credit_issued')[0].recorded_at).not.toBe('');
  expect(firstDownload.text).not.toContain(spendingCreditId);
  expect(firstDownload.text).not.toContain('Fictional withdrawal evidence');
  expect(firstDownload.text).not.toContain(`recon-issued-${eventId}`);

  expect((await page.request.post(`/api/order-entries/${mixed!.id}/withdraw`, { data: { reason: 'Fictional mixed return for evidence' } })).status()).toBe(200);
  const returnMixed = (requestId: string, amountCents: number) => page.request.post(`${eventUrl}/demo-mixed-returns`, { data: {
    entryId: mixed!.id, requestId, amountCents, reason: 'Fictional restoration evidence',
  } });
  const firstReturn = await returnMixed(`recon-return-one-${eventId}`, 1000);
  expect(firstReturn.status(), await firstReturn.text()).toBe(201);
  const firstSplit = await firstReturn.json() as { creditCents: number };
  expect(firstSplit.creditCents).toBeGreaterThan(0);
  const secondReturn = await returnMixed(`recon-return-two-${eventId}`, mixed!.amountPaidCents - 1000);
  expect(secondReturn.status(), await secondReturn.text()).toBe(201);
  const secondSplit = await secondReturn.json() as { creditCents: number };
  expect(secondSplit.creditCents).toBeGreaterThan(0);

  const after = await evidence(page.request, eventId);
  expect(after.records(spent.id, 'credit_redemption').map((row) => row.record_id).sort()).toEqual(redemptions.map((row) => row.record_id).sort());
  const restorations = after.records(spent.id, 'credit_restoration');
  expect(restorations.map((row) => row.amount_cents).sort()).toEqual([String(firstSplit.creditCents), String(secondSplit.creditCents)].sort());
  for (const row of restorations) {
    expect(row).toMatchObject({
      basis: 'local_record_not_provider_settlement', order_id: spent.id, order_number: spent.orderNumber,
      entry_id: mixed!.id, provider: 'local_credit', provider_reference: '', payment_reference: '', session_reference: '',
      outcome: '', result_status: 'restored', updated_at: '',
    });
    expect(row.record_id).toMatch(/^restore_[0-9a-f]{16}$/);
    expect(row.recorded_at).not.toBe('');
  }
  expect(new Set(restorations.map((row) => row.record_id)).size).toBe(2);
  expect(after.records(reserved.order.id, 'credit_redemption')).toEqual([]);
  expect(after.records(source.id, 'credit_issued')).toHaveLength(1);
  for (const secret of [email, 'organizer@example.test', 'Fictional withdrawal evidence', 'Fictional spending evidence', 'Fictional restoration evidence', `recon-issued-${eventId}`, `recon-grant-${eventId}`, `recon-return-one-${eventId}`, `recon-return-two-${eventId}`, spendingCreditId]) {
    expect(after.text, secret).not.toContain(secret);
  }
});
