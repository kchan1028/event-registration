// @covers src/server/app.ts
// @covers src/server/orders.ts
// @covers src/server/refunds.ts
// @covers src/server/creditBalance.ts
// @covers src/server/creditIssuance.ts
// @covers src/server/creditReservations.ts
// @covers src/server/cancellationFinancialPreflight.ts
// @covers src/shared/exports.ts
// @covers src/shared/reports.ts
import type { APIRequestContext } from '@playwright/test';
import { parseCsv } from '../src/shared/csv';
import type { EventConfig } from '../src/shared/schema';
import { openDb } from '../src/server/db';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// Simulated checkout spends fictional credit, records only the cash remainder, and keeps that split in the finance files.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';
const EXPIRES_AT = '2030-10-01T00:00:00Z';

type Config = { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: string }; event: { isDemo: boolean } };

async function publishedDemo(page: Page, isDemo = true) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId, organizationId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await page.request.delete(`${eventUrl}/test-entries`)).status()).toBe(200);
  const draft = await (await page.request.get(eventUrl)).json() as { config: EventConfig; revision: number };
  draft.config.event.isDemo = isDemo;
  draft.config.categories.find((row) => row.timingCode === 'CR-M35-34')!.pricing.baseCents = 5000;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  return { eventId: eventId as string, organizationId: organizationId as string, eventUrl, config };
}

function riderBody(config: Config, email: string, requestId: string, creditId?: string, categoryCode = 'RR-M35-34') {
  return {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true as const,
    ...(creditId ? { creditId } : {}),
    categoryIds: [config.categories.find((row) => row.timingCode === categoryCode)!.id],
    rider: {
      firstName: 'Fictional', lastName: 'Spender', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0184' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Spender', signerRole: 'rider' },
  };
}

async function placeOrder(request: APIRequestContext, eventId: string, config: Config, email: string, requestId: string, creditId?: string, categoryCode = 'RR-M35-34') {
  const headers = { Authorization: `Bearer test:${email}` };
  const response = await request.post(`/api/rider/events/${eventId}/orders`, { headers, data: riderBody(config, email, requestId, creditId, categoryCode) });
  return { response, headers };
}

function ledgerAmounts(csv: string, orderNumber: string) {
  const [header, ...rows] = parseCsv(csv);
  const kind = header.indexOf('kind');
  const amount = header.indexOf('amount');
  const number = header.indexOf('order_number');
  return Object.fromEntries(rows.filter((row) => row[number] === orderNumber && ['order_total', 'cash_portion', 'credit_redeemed'].includes(row[kind])).map((row) => [row[kind], row[amount]]));
}

test('records the cash remainder of fictional credit and keeps it out of cash refunds and unconfirmed totals', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page);
  const riderEmail = `credit-pay-${eventId}@example.test`;
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const source = await placeOrder(page.request, eventId, config, riderEmail, `credit-src-${eventId}`.slice(0, 64), undefined, 'RR-D23');
  expect(source.response.status(), await source.response.text()).toBe(201);
  const sourceBody = await source.response.json();
  expect(sourceBody.totalCents).toBe(5000);
  expect((await page.request.post(`/api/orders/${sourceBody.id}/payment`, {
    headers: rider, data: { attemptId: `credit-src-pay-${sourceBody.id}`.slice(0, 64), outcome: 'success' },
  })).status()).toBe(200);

  const issue = (requestId: string, cents: number) => page.request.post(`${eventUrl}/demo-credits`, {
    data: { requestId, recipientOrderId: sourceBody.id, cents, expiresAt: EXPIRES_AT, reason: 'Fictional checkout credit' },
  });
  const full = await issue(`credit-full-${eventId}`.slice(0, 120), 5000);
  expect(full.status(), await full.text()).toBe(201);
  const fullCreditId = (await full.json()).id as string;
  const partial = await issue(`credit-part-${eventId}`.slice(0, 120), 2000);
  expect(partial.status(), await partial.text()).toBe(201);
  const partialCreditId = (await partial.json()).id as string;

  const held = await placeOrder(page.request, eventId, config, riderEmail, `credit-full-order-${eventId}`.slice(0, 64), fullCreditId);
  expect(held.response.status(), await held.response.text()).toBe(201);
  const heldBody = await held.response.json();
  expect(heldBody.creditAllocation).toEqual({ reservedCents: 5000, redeemedCents: 0, cashPortionCents: 0, reservedUntil: heldBody.holdExpiresAt });
  const whileHeld = await page.request.get('/api/rider/demo-credits', { headers: rider });
  expect(await whileHeld.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: fullCreditId, availableCents: 0 }),
    expect.objectContaining({ id: partialCreditId, availableCents: 2000 }),
  ]));
  const beforePay = await (await page.request.get(`/api/events/${eventId}/summary`)).json();
  // A held credit reservation is not settled funding, so it stays out of the cash and credit totals.
  expect(beforePay.money).toMatchObject({ cashPortionCents: 5000, creditRedeemedCents: 0, receivedCents: 5000 });

  const paid = await page.request.post(`/api/orders/${heldBody.id}/payment`, {
    headers: rider, data: { attemptId: `credit-full-pay-${heldBody.id}`.slice(0, 64), outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  expect(await paid.json()).toMatchObject({ status: 'confirmed', creditAllocation: { reservedCents: 0, redeemedCents: 5000, cashPortionCents: 0 } });
  expect((await paid.json()).creditAllocation).not.toHaveProperty('reservedUntil');
  const funds = await page.request.get(`/api/orders/${heldBody.id}/refunds`);
  expect(funds.status(), await funds.text()).toBe(200);
  expect(await funds.json()).toEqual({ payments: [], refunds: [] });
  const refund = await page.request.post(`/api/orders/${heldBody.id}/refunds`, {
    data: { clientRequestId: 'credit-cash-refund', amountCents: 500, reason: 'Fictional cash refusal' },
  });
  expect(refund.status(), await refund.text()).toBe(409);
  expect((await refund.json()).error).toContain('This order used credit');
  const preview = await page.request.get(`/api/orders/${heldBody.id}/refund-policy-preview?reason=withdrawal`);
  expect(preview.status(), await preview.text()).toBe(200);
  expect((await preview.json()).reviewReasons).toContain('This order used credit. Cash and credit must be reconciled before a return.');

  const ledger = await page.request.get(`/api/events/${eventId}/exports/ledger.csv`);
  expect(ledger.status(), await ledger.text()).toBe(200);
  expect(ledgerAmounts(await ledger.text(), heldBody.orderNumber)).toEqual({ order_total: '50', cash_portion: '0', credit_redeemed: '50' });
  const summary = await (await page.request.get(`/api/events/${eventId}/summary`)).json();
  expect(summary.money).toMatchObject({ cashPortionCents: 5000, creditRedeemedCents: 5000, receivedCents: 10_000 });
  const finance = await page.request.get(`/api/events/${eventId}/exports/finance-summary.csv`);
  expect(finance.status(), await finance.text()).toBe(200);
  const financeRows = parseCsv(await finance.text());
  const metric = (name: string) => financeRows.find((row) => row[2] === 'event' && row[5] === name);
  expect(metric('cash_portion')?.[6]).toBe('5000');
  expect(metric('credit_redeemed')?.[6]).toBe('5000');
  expect(metric('received')?.[6]).toBe('10000');

  const planPreview = await page.request.post(`/api/events/${eventId}/cancellation-confirmation-preview`, { data: { scope: 'event' } });
  expect(planPreview.status(), await planPreview.text()).toBe(200);
  const previewBody = await planPreview.json();
  const plan = await page.request.post(`/api/events/${eventId}/cancellation-confirmations`, { data: {
    clientRequestId: `credit-plan-${eventId}`.slice(0, 64), selection: { scope: 'event' }, previewFingerprint: previewBody.fingerprint,
    reason: 'Fictional credit reconciliation', acknowledgePlanOnly: true,
  } });
  expect(plan.status(), await plan.text()).toBe(200);
  const preflight = await page.request.get(`/api/events/${eventId}/cancellation-confirmations/${(await plan.json()).id}/financial-preflight`);
  expect(preflight.status(), await preflight.text()).toBe(200);
  const blockers = (await preflight.json()).blockers as { code: string; orderId?: string }[];
  expect(blockers).toContainEqual(expect.objectContaining({ code: 'payment_reconciliation', orderId: heldBody.id }));
  expect(blockers.filter((blocker) => blocker.orderId === sourceBody.id).map((blocker) => blocker.code)).not.toContain('payment_reconciliation');

  const mixed = await placeOrder(page.request, eventId, config, riderEmail, `credit-mixed-${eventId}`.slice(0, 64), partialCreditId, 'CR-M35-34');
  expect(mixed.response.status(), await mixed.response.text()).toBe(201);
  const mixedBody = await mixed.response.json();
  expect(mixedBody.creditAllocation).toMatchObject({ reservedCents: 2000, redeemedCents: 0, cashPortionCents: 3000 });
  const mixedPaid = await page.request.post(`/api/orders/${mixedBody.id}/payment`, {
    headers: rider, data: { attemptId: `credit-mixed-pay-${mixedBody.id}`.slice(0, 64), outcome: 'success' },
  });
  expect(mixedPaid.status(), await mixedPaid.text()).toBe(200);
  expect(await mixedPaid.json()).toMatchObject({ status: 'confirmed', creditAllocation: { redeemedCents: 2000, cashPortionCents: 3000 } });
  const mixedFunds = await (await page.request.get(`/api/orders/${mixedBody.id}/refunds`)).json();
  expect(mixedFunds.payments).toEqual([expect.objectContaining({ provider: 'simulated', kind: 'order', amountCents: 3000 })]);
  const mixedRefund = await page.request.post(`/api/orders/${mixedBody.id}/refunds`, {
    data: { clientRequestId: 'credit-mixed-refund', entryId: mixedBody.entries[0].id, amountCents: 500, reason: 'Fictional mixed refusal' },
  });
  expect(mixedRefund.status(), await mixedRefund.text()).toBe(409);
  expect((await mixedRefund.json()).error).toContain('This order used credit');
  const mixedLedger = ledgerAmounts(await (await page.request.get(`/api/events/${eventId}/exports/ledger.csv`)).text(), mixedBody.orderNumber);
  expect(mixedLedger).toEqual({ order_total: '50', cash_portion: '30', credit_redeemed: '20' });
  const afterMixed = await (await page.request.get(`/api/events/${eventId}/summary`)).json();
  expect(afterMixed.money).toMatchObject({ cashPortionCents: 8000, creditRedeemedCents: 7000, receivedCents: 15_000 });
});

test('checkout lists only reservable credit and an expired credit cannot be spent', async ({ page }) => {
  const demo = await publishedDemo(page);
  const riderEmail = `credit-list-${demo.eventId}@example.test`;
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const source = await placeOrder(page.request, demo.eventId, demo.config, riderEmail, `credit-list-src-${demo.eventId}`.slice(0, 64), undefined, 'RR-D23');
  expect(source.response.status(), await source.response.text()).toBe(201);
  const sourceId = (await source.response.json()).id as string;
  expect((await page.request.post(`/api/orders/${sourceId}/payment`, {
    headers: rider, data: { attemptId: `credit-list-pay-${sourceId}`.slice(0, 64), outcome: 'success' },
  })).status()).toBe(200);
  const issue = (requestId: string, cents: number) => page.request.post(`${demo.eventUrl}/demo-credits`, {
    data: { requestId, recipientOrderId: sourceId, cents, expiresAt: EXPIRES_AT, reason: 'Fictional list credit' },
  });
  const open = await issue('list-open-credit', 4000);
  const restricted = await issue('list-restricted-credit', 500);
  const expiring = await issue('list-expiring-credit', 700);
  expect(open.status(), await open.text()).toBe(201);
  expect(restricted.status()).toBe(201);
  expect(expiring.status()).toBe(201);
  const openId = (await open.json()).id as string;
  const restrictedId = (await restricted.json()).id as string;
  const expiringId = (await expiring.json()).id as string;

  const db = openDb(DATABASE_URL);
  try {
    await db.run(`UPDATE rider_credits SET restrictions_json = '{"categoryIds":["fictional"]}'::jsonb WHERE id = $1`, [restrictedId]);
    await db.run(`UPDATE rider_credits SET expires_at = issued_at + interval '1 millisecond' WHERE id = $1`, [expiringId]);
  } finally {
    await db.close();
  }

  const checkout = await page.request.get(`/api/rider/events/${demo.eventId}/demo-credits`, { headers: rider });
  expect(checkout.status(), await checkout.text()).toBe(200);
  expect(checkout.headers()['cache-control']).toBe('no-store');
  const checkoutCredits = (await checkout.json()) as { id: string; availableCents: number }[];
  const checkoutIds = checkoutCredits.map((credit) => credit.id);
  expect(checkoutIds).toContain(openId);
  expect(checkoutIds).not.toContain(restrictedId);
  expect(checkoutCredits.find((credit) => credit.id === expiringId)).toMatchObject({ availableCents: 0 });
  const general = (await (await page.request.get('/api/rider/demo-credits', { headers: rider })).json()) as { id: string; availableCents: number; expired: boolean }[];
  expect(general).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: openId, availableCents: 4000, expired: false }),
    expect.objectContaining({ id: restrictedId, availableCents: 500, expired: false }),
    expect.objectContaining({ id: expiringId, issuedCents: 700, availableCents: 0, expired: true }),
  ]));

  const other = await publishedDemo(page);
  const otherIds = ((await (await page.request.get(`/api/rider/events/${other.eventId}/demo-credits`, { headers: rider })).json()) as { id: string }[]).map((credit) => credit.id);
  expect(otherIds).not.toContain(openId);
  expect(otherIds).not.toContain(restrictedId);
  expect(otherIds).not.toContain(expiringId);
  const real = await publishedDemo(page, false);
  const hidden = await page.request.get(`/api/rider/events/${real.eventId}/demo-credits`, { headers: rider });
  expect(hidden.status(), await hidden.text()).toBe(404);

  const stranger = await page.request.post(`/api/rider/events/${demo.eventId}/orders`, {
    data: riderBody(demo.config, 'organizer@example.test', `credit-stranger-${demo.eventId}`.slice(0, 64), openId),
  });
  expect(stranger.status(), await stranger.text()).toBe(404);
  expect((await stranger.json()).error).toBe('Credit is unavailable for this order.');
  const spent = await placeOrder(page.request, demo.eventId, demo.config, riderEmail, `credit-expired-${demo.eventId}`.slice(0, 64), expiringId);
  expect(spent.response.status(), await spent.response.text()).toBe(422);
  expect((await spent.response.json()).error).toBe('This credit has expired.');
});
