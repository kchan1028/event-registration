// @covers src/server/app.ts
// @covers src/server/creditIssuance.ts
// @covers src/server/refunds.ts
// @covers src/server/db.ts
// @covers src/server/simulatedPaymentEvidence.ts
// @covers src/web/registrations/RefundPanel.tsx
import type { APIRequestContext } from '@playwright/test';
import { openDb } from '../src/server/db';
import { formatCents } from '../src/shared/format';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import type { RefundRules } from '../src/shared/schema';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// A withdrawn cash-paid fictional entry can come back as credit. That credit is not also cash,
// except a separate duplicate charge, which is other money.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';
const EXPIRES_AT = '2030-10-01T00:00:00Z';
const HALF_CREDIT: RefundRules = {
  tiers: [{ daysBefore: 0, percent: 50 }], returnAs: 'credit', organizerCancellation: 'credit',
};

type Config = { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: string } };
type PaidOrder = {
  id: string;
  totalCents: number;
  entries: { id: string; code: string; amountPaidCents: number }[];
  headers: Record<string, string>;
};

async function publishedDemo(page: Page, rules: RefundRules, isDemo = true) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.refundRules = rules;
  if (!isDemo) draft.config.event.isDemo = false;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  return { eventId: eventId as string, eventUrl, config };
}

async function payFor(request: APIRequestContext, eventId: string, config: Config, email: string, requestId: string, creditId?: string, timingCodes = ['RR-M35-34']): Promise<PaidOrder> {
  const headers = { Authorization: `Bearer test:${email}` };
  const ordered = await request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true,
    ...(creditId ? { creditId } : {}),
    categoryIds: timingCodes.map((code) => config.categories.find((row) => row.timingCode === code)!.id),
    rider: {
      firstName: 'Withdrawal', lastName: 'Credit', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0188' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Withdrawal Credit', signerRole: 'rider' },
  } });
  expect(ordered.status(), await ordered.text()).toBe(201);
  const held = await ordered.json();
  const paid = await request.post(`/api/orders/${held.id}/payment`, { headers, data: { attemptId: `pay-${requestId}`.slice(0, 64), outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  const body = await paid.json();
  return { id: body.id as string, totalCents: body.totalCents as number, entries: body.entries as PaidOrder['entries'], headers };
}

function issue(request: APIRequestContext, eventUrl: string, entryId: string, requestId: string, headers?: Record<string, string>, expiresAt = EXPIRES_AT) {
  return request.post(`${eventUrl}/demo-withdrawal-credits`, {
    ...(headers ? { headers } : {}),
    data: { requestId, entryId, expiresAt, reason: 'Fictional withdrawal credit' },
  });
}

test('returns one withdrawn cash payment as credit and shows nothing left to refund', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page, REFUND_TEMPLATES.credit_only.rules);
  const email = `withdrawal-credit-${eventId}@example.test`;
  const order = await payFor(page.request, eventId, config, email, `withdrawal-credit-${eventId}`.slice(0, 64));
  const entryId = order.entries[0].id;
  const payload = () => issue(page.request, eventUrl, entryId, 'withdrawal-credit-once');

  const early = await payload();
  expect(early.status(), await early.text()).toBe(404);
  expect((await early.json()).error).toBe('No withdrawn fictional self-registration entry was found for this event.');
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional withdrawal' } })).status()).toBe(200);
  const rider = await issue(page.request, eventUrl, entryId, 'withdrawal-credit-rider', order.headers);
  expect(rider.status(), await rider.text()).toBe(404);
  expect((await rider.json()).error).toBe('Event not found.');
  const expired = await issue(page.request, eventUrl, entryId, 'withdrawal-credit-once', undefined, '2020-01-01T00:00:00Z');
  expect(expired.status(), await expired.text()).toBe(422);

  const concurrent = await Promise.all([payload(), payload()]);
  expect(concurrent.map((row) => row.status()).sort()).toEqual([200, 201]);
  const issued = await concurrent[0].json();
  expect(issued).toMatchObject({ id: expect.any(String), issuedCents: order.totalCents, expiresAt: '2030-10-01T00:00:00.000Z' });
  expect(await concurrent[1].json()).toMatchObject({ id: issued.id, issuedCents: order.totalCents });
  const changed = await issue(page.request, eventUrl, entryId, 'withdrawal-credit-once', undefined, '2031-01-01T00:00:00Z');
  expect(changed.status(), await changed.text()).toBe(409);
  expect((await changed.json()).error).toBe('This credit request ID was already used with different details.');
  const second = await issue(page.request, eventUrl, entryId, 'withdrawal-credit-again');
  expect(second.status(), await second.text()).toBe(409);
  expect((await second.json()).error).toBe('Credit was already issued for this entry.');

  const listed = await (await page.request.get('/api/rider/demo-credits', { headers: order.headers })).json();
  expect(listed).toEqual([expect.objectContaining({ id: issued.id, issuedCents: order.totalCents, availableCents: order.totalCents, expired: false })]);
  expect(listed[0]).not.toHaveProperty('reason');
  // Another account never sees this rider's credit (the shared test account may hold credits from other specs).
  const others = await (await page.request.get('/api/rider/demo-credits')).json() as { id: string }[];
  expect(others.map((credit) => credit.id)).not.toContain(issued.id);

  const funds = await (await page.request.get(`/api/orders/${order.id}/refunds`)).json();
  expect(funds.payments).toEqual([expect.objectContaining({ kind: 'order', remainingCents: 0 })]);
  for (const [entry, key] of [[entryId, 'entry'], [null, 'order']] as const) {
    const cash = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
      clientRequestId: `cash-after-credit-${key}`, entryId: entry, paymentRef: null, amountCents: 100, reason: 'Fictional cash after credit',
    } });
    expect(cash.status(), await cash.text()).toBe(409);
    expect((await cash.json()).error).toBe('This purchase was already returned as credit. It cannot also be refunded in cash.');
  }
  const standalone = await page.request.post(`${eventUrl}/demo-credits`, { data: {
    requestId: 'withdrawal-credit-once', recipientOrderId: order.id, cents: order.totalCents, expiresAt: EXPIRES_AT, reason: 'Fictional withdrawal credit',
  } });
  expect(standalone.status(), await standalone.text()).toBe(409);
  expect((await standalone.json()).error).toBe('This credit request ID was already used with different details.');

  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByRole('button', { name: 'Refund Withdrawal Credit', exact: true }).click();
  const form = page.getByRole('form', { name: 'Refund Withdrawal Credit' });
  await expect(form.getByText('Up to Free')).toBeVisible();
  await expect(form.getByRole('button', { name: 'Refund', exact: true })).toBeDisabled();
});

test('keeps a duplicate charge refundable and counts only the original cash refund', async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page, HALF_CREDIT);
  const email = `withdrawal-half-${eventId}@example.test`;
  const order = await payFor(page.request, eventId, config, email, `withdrawal-half-${eventId}`.slice(0, 64));
  const entryId = order.entries[0].id;
  const db = openDb(DATABASE_URL);
  try {
    // A duplicate-charge refund is not a return of the original simulated payment.
    await db.run(`
      INSERT INTO refunds (id, order_id, provider, payment_ref, amount_cents, reason, status, created_at, updated_at)
      VALUES ($1, $2, 'stripe_test', 'pi_fictional_duplicate', 100, 'Fictional duplicate charge return', 'succeeded', now(), now())
    `, [`ref_dup_${eventId}`.slice(0, 64), order.id]);
  } finally {
    await db.close();
  }
  const shared = await page.request.post(`${eventUrl}/demo-credits`, { data: {
    requestId: 'shared-withdrawal-id', recipientOrderId: order.id, cents: 500, expiresAt: EXPIRES_AT, reason: 'Fictional standalone grant',
  } });
  const sharedBody = await shared.text();
  expect(shared.status(), sharedBody).toBe(201);
  const standaloneCreditId = (JSON.parse(sharedBody) as { id: string }).id;
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional half withdrawal' } })).status()).toBe(200);
  const collided = await issue(page.request, eventUrl, entryId, 'shared-withdrawal-id');
  expect(collided.status(), await collided.text()).toBe(409);
  expect((await collided.json()).error).toBe('This credit request ID was already used with different details.');

  const issuedResponse = await issue(page.request, eventUrl, entryId, 'withdrawal-half-once');
  expect(issuedResponse.status(), await issuedResponse.text()).toBe(201);
  const issued = await issuedResponse.json();
  expect(issued.issuedCents).toBeGreaterThan(0);
  expect(issued.issuedCents).toBeLessThan(order.totalCents);

  const dbAfter = openDb(DATABASE_URL);
  try {
    await dbAfter.run(`
      INSERT INTO provider_events (id, provider, type, outcome, result, order_id, payment_ref, amount_cents, received_at)
      VALUES ($1, 'stripe_test', 'checkout.session.completed', 'paid', 'duplicate_charge', $2, 'pi_fictional_duplicate', 1500, now())
    `, [`evt_dup_${eventId}`.slice(0, 64), order.id]);
  } finally {
    await dbAfter.close();
  }
  const funds = await (await page.request.get(`/api/orders/${order.id}/refunds`)).json() as {
    payments: { kind: string; ref: string | null; amountCents: number; remainingCents: number }[];
  };
  const orderPay = funds.payments.find((row) => row.kind === 'order');
  const duplicate = funds.payments.find((row) => row.kind === 'duplicate');
  expect(orderPay, JSON.stringify(funds.payments)).toBeTruthy();
  // The credited entry is settled in full, so this single-entry order has no cash left to refund.
  expect(orderPay!.remainingCents).toBe(0);
  expect(duplicate).toMatchObject({ ref: 'pi_fictional_duplicate', amountCents: 1500, remainingCents: 1400 });

  const duplicateRefund = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
    clientRequestId: 'refund-duplicate-after-credit', paymentRef: 'pi_fictional_duplicate', entryId: null, amountCents: 100, reason: 'Fictional duplicate still open',
  } });
  expect(duplicateRefund.status(), await duplicateRefund.text()).toBe(409);
  expect((await duplicateRefund.json()).error).toBe('This payment was taken through Stripe, which is not connected to this build.');
  const cash = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
    clientRequestId: 'refund-original-after-credit', paymentRef: null, entryId: null, amountCents: 100, reason: 'Fictional original after credit',
  } });
  expect(cash.status(), await cash.text()).toBe(409);
  expect((await cash.json()).error).toBe('This purchase was already returned as credit. It cannot also be refunded in cash.');

  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByRole('button', { name: 'Refund Withdrawal Credit', exact: true }).click();
  const form = page.getByRole('form', { name: 'Refund Withdrawal Credit' });
  const payment = form.getByLabel('Payment');
  await expect(payment).toContainText(`Order payment · ${formatCents(orderPay!.amountCents)} · ${formatCents(orderPay!.remainingCents)} left`);
  await expect(payment).toContainText(`Duplicate charge · ${formatCents(1500)} · ${formatCents(1400)} left`);
  await form.getByLabel('Amount (USD)').fill('1.00');
  await form.getByLabel('Reason for the refund (required)').fill('Fictional cash after credit');
  // Nothing is left on the order payment, so the form does not offer a cash refund.
  await expect(form.getByRole('button', { name: 'Refund', exact: true })).toBeDisabled();

  const funded = await payFor(page.request, eventId, config, email, `withdrawal-funded-${eventId}`.slice(0, 64), standaloneCreditId);
  const fundedEntry = funded.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${fundedEntry}/withdraw`, { data: { reason: 'Fictional credit-funded withdrawal' } })).status()).toBe(200);
  const mixed = await issue(page.request, eventUrl, fundedEntry, 'withdrawal-funded-once');
  expect(mixed.status(), await mixed.text()).toBe(409);
  expect((await mixed.json()).error).toBe('This purchase used credit or a deferral. Settle it through that workflow instead.');

  const cashed = await payFor(page.request, eventId, config, `withdrawal-cash-${eventId}@example.test`, `withdrawal-cash-${eventId}`.slice(0, 64));
  const cashedEntry = cashed.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${cashedEntry}/withdraw`, { data: { reason: 'Fictional cash first' } })).status()).toBe(200);
  const cashFirst = await page.request.post(`/api/orders/${cashed.id}/refunds`, { data: {
    clientRequestId: 'cash-before-withdrawal-credit', paymentRef: null, entryId: cashedEntry, amountCents: 500, reason: 'Fictional cash return',
  } });
  expect(cashFirst.status(), await cashFirst.text()).toBe(200);
  const afterCash = await issue(page.request, eventUrl, cashedEntry, 'withdrawal-after-cash');
  expect(afterCash.status(), await afterCash.text()).toBe(409);
  expect((await afterCash.json()).error).toBe('Cash was already returned for this entry. It cannot also be returned as credit.');

  const providerPaid = await payFor(page.request, eventId, config, `withdrawal-provider-${eventId}@example.test`, `withdrawal-provider-${eventId}`.slice(0, 64));
  const providerEntry = providerPaid.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${providerEntry}/withdraw`, { data: { reason: 'Fictional provider evidence' } })).status()).toBe(200);
  const evidence = openDb(DATABASE_URL);
  try {
    await evidence.run(`UPDATE payment_attempts SET provider_ref = 'fictional-provider-ref' WHERE order_id = $1`, [providerPaid.id]);
  } finally {
    await evidence.close();
  }
  const blocked = await issue(page.request, eventUrl, providerEntry, 'withdrawal-provider-once');
  expect(blocked.status(), await blocked.text()).toBe(409);
  expect((await blocked.json()).error).toBe('Reconcile the original payment before returning it as credit.');

  const cashEvent = await publishedDemo(page, REFUND_TEMPLATES.full_until_deadline.rules);
  const cashPolicy = await payFor(page.request, cashEvent.eventId, cashEvent.config, `withdrawal-policy-${cashEvent.eventId}@example.test`, `withdrawal-policy-${cashEvent.eventId}`.slice(0, 64));
  expect((await page.request.post(`/api/order-entries/${cashPolicy.entries[0].id}/withdraw`, { data: { reason: 'Fictional cash policy' } })).status()).toBe(200);
  const policy = await issue(page.request, cashEvent.eventUrl, cashPolicy.entries[0].id, 'withdrawal-cash-policy');
  expect(policy.status(), await policy.text()).toBe(422);
  expect((await policy.json()).error).toBe('The accepted withdrawal policy does not return this entry as credit.');

  const real = await publishedDemo(page, REFUND_TEMPLATES.credit_only.rules, false);
  const hidden = await issue(page.request, real.eventUrl, 'entry_missing', 'withdrawal-real-event');
  expect(hidden.status(), await hidden.text()).toBe(409);
  expect((await hidden.json()).error).toBe('Credit issuance is available only for published fictional events using simulated payments.');
});

test('keeps the other entry refundable after one entry is settled in full', async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page, HALF_CREDIT);
  const email = `withdrawal-split-${eventId}@example.test`;
  const order = await payFor(page.request, eventId, config, email, `withdrawal-split-${eventId}`.slice(0, 64), undefined, ['RR-M35-34', 'CR-M35-34']);
  expect(order.entries.map((entry) => entry.code).sort()).toEqual(['CR-M35-34', 'RR-M35-34']);
  const creditedEntry = order.entries.find((entry) => entry.code === 'RR-M35-34')!;
  const otherEntry = order.entries.find((entry) => entry.code === 'CR-M35-34')!;
  expect(creditedEntry.amountPaidCents).toBeGreaterThan(otherEntry.amountPaidCents);
  expect(otherEntry.amountPaidCents).toBeGreaterThan(0);
  expect(creditedEntry.amountPaidCents + otherEntry.amountPaidCents).toBe(order.totalCents);
  expect((await page.request.post(`/api/order-entries/${creditedEntry.id}/withdraw`, { data: { reason: 'Fictional split withdrawal' } })).status()).toBe(200);

  const issuedResponse = await issue(page.request, eventUrl, creditedEntry.id, 'withdrawal-split-once');
  expect(issuedResponse.status(), await issuedResponse.text()).toBe(201);
  const issued = await issuedResponse.json();
  expect(issued.issuedCents).toBe(Math.round(creditedEntry.amountPaidCents / 2));
  expect(issued.issuedCents).toBeLessThan(creditedEntry.amountPaidCents);

  const fundsOf = async () => (await (await page.request.get(`/api/orders/${order.id}/refunds`)).json()) as {
    payments: { kind: string; remainingCents: number; amountCents: number }[];
  };
  const before = await fundsOf();
  const orderPay = before.payments.find((row) => row.kind === 'order');
  expect(orderPay).toMatchObject({ amountCents: order.totalCents, remainingCents: otherEntry.amountPaidCents });
  // The balance drops by the entry's paid amount. A partial credit would have left more cash.
  expect(orderPay!.remainingCents).toBeLessThan(order.totalCents - issued.issuedCents);

  const creditedCash = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
    clientRequestId: 'cash-credited-entry', entryId: creditedEntry.id, paymentRef: null, amountCents: 100, reason: 'Fictional cash on the credited entry',
  } });
  expect(creditedCash.status(), await creditedCash.text()).toBe(409);
  expect((await creditedCash.json()).error).toBe('This purchase was already returned as credit. It cannot also be refunded in cash.');
  const over = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
    clientRequestId: 'cash-over-remainder', entryId: null, paymentRef: null, amountCents: otherEntry.amountPaidCents + 1, reason: 'Fictional cash beyond the remainder',
  } });
  expect(over.status(), await over.text()).toBe(409);
  expect((await over.json()).error).toBe('This purchase was already returned as credit. It cannot also be refunded in cash.');

  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByRole('button', { name: 'Refund Withdrawal Credit', exact: true }).click();
  const form = page.getByRole('form', { name: 'Refund Withdrawal Credit' });
  await expect(form.getByText(`Up to ${formatCents(otherEntry.amountPaidCents)}`)).toBeVisible();
  await expect(form.getByRole('button', { name: 'Refund', exact: true })).toBeEnabled();
  await form.getByLabel('For', { exact: true }).selectOption(creditedEntry.id);
  await expect(form.getByLabel('Amount (USD)')).toHaveValue(formatCents(otherEntry.amountPaidCents).replace('$', ''));
  await form.getByLabel('Reason for the refund (required)').fill('Fictional cash on the credited entry');
  await form.getByRole('button', { name: 'Refund', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('This purchase was already returned as credit. It cannot also be refunded in cash.');

  const within = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
    clientRequestId: 'cash-within-remainder', entryId: null, paymentRef: null, amountCents: 100, reason: 'Fictional cash within the remainder',
  } });
  expect(within.status(), await within.text()).toBe(200);
  const sibling = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
    clientRequestId: 'cash-other-entry', entryId: otherEntry.id, paymentRef: null, amountCents: otherEntry.amountPaidCents - 100, reason: 'Fictional cash for the other entry',
  } });
  expect(sibling.status(), await sibling.text()).toBe(200);
  const after = await fundsOf();
  expect(after.payments.find((row) => row.kind === 'order')!.remainingCents).toBe(0);
});
