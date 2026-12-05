// @covers src/server/creditReservations.ts
// @covers src/server/creditRestoration.ts
// @covers src/server/db.ts
import type { APIRequestContext } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { openDb } from '../src/server/db';
import { reserveDemoCredit, settleDemoCredit } from '../src/server/creditReservations';
import { restoreDemoCredit } from '../src/server/creditRestoration';
import { publishReviewed } from './support/publish';

// Settlement and restoration have no HTTP route yet. The browser-test server creates the
// fictional demo order; the rules run against that same database.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';
const EXPIRES_AT = '2030-10-01T00:00:00Z';

type Config = { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: string } };

async function publishedDemo(page: Page) {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId, organizationId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  return { eventId: eventId as string, organizationId: organizationId as string, eventUrl, config };
}

async function heldOrder(request: APIRequestContext, eventId: string, config: Config, email: string, requestId: string, code = 'RR-M35-34') {
  const headers = { Authorization: `Bearer test:${email}` };
  const response = await request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true,
    categoryIds: [config.categories.find((row) => row.timingCode === code)!.id],
    rider: {
      firstName: 'Fictional', lastName: 'Settler', email, team: '', racingAge: 40, licenseCategory: code === 'RR-45' || code === 'CR-45' ? '4' : '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0183' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Settler', signerRole: 'rider' },
  } });
  expect(response.status(), await response.text()).toBe(201);
  const body = await response.json();
  return { id: body.id as string, totalCents: body.quote.totalCents as number, headers };
}

test('redeems confirmed fictional credit and releases it after a final failed payment', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page);
  const riderEmail = `settle-rider-${eventId}@example.test`;
  const source = await heldOrder(page.request, eventId, config, riderEmail, `settle-src-${eventId}`.slice(0, 64), 'RR-D23');
  expect(source.totalCents).toBeGreaterThanOrEqual(5000);
  const paid = await page.request.post(`/api/orders/${source.id}/payment`, {
    headers: source.headers, data: { attemptId: `settle-src-paid-${source.id}`, outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  expect(await paid.json()).toMatchObject({ status: 'confirmed' });

  const financeEmail = `settle-finance-${eventId}@example.test`;
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
  const finance = { Authorization: `Bearer test:${financeEmail}` };
  const issue = (requestId: string, cents: number, expiresAt = EXPIRES_AT) => page.request.post(`${eventUrl}/demo-credits`, {
    headers: finance,
    data: { requestId, recipientOrderId: source.id, cents, expiresAt, reason: 'Fictional settlement credit' },
  });
  const issued = await issue('settle-redeem', 5000);
  expect(issued.status(), await issued.text()).toBe(201);
  const creditId = (await issued.json()).id as string;
  const second = await issue('settle-release', 2000);
  expect(second.status(), await second.text()).toBe(201);
  const secondCreditId = (await second.json()).id as string;

  const db = openDb(DATABASE_URL);
  const now = new Date();
  try {
    await expect(settleDemoCredit(db, eventId, 'order_missing', 'redeem', () => now)).rejects.toMatchObject({ status: 404, message: 'Order not found.' });

    const redeemOrder = await heldOrder(page.request, eventId, config, riderEmail, `settle-redeem-${eventId}`.slice(0, 64));
    const reserved = await reserveDemoCredit(db, eventId, redeemOrder.id, creditId, now);
    expect(reserved).toEqual({ creditCents: 5000, cashCents: redeemOrder.totalCents - 5000 });
    // The hold is not a purchase yet, so the credit stays reserved.
    await expect(settleDemoCredit(db, eventId, redeemOrder.id, 'redeem', () => now)).rejects.toMatchObject({
      status: 409, message: 'This order cannot settle a credit reservation in its current state.',
    });
    const confirmed = await page.request.post(`/api/orders/${redeemOrder.id}/payment`, {
      headers: redeemOrder.headers, data: { attemptId: `settle-redeem-paid-${redeemOrder.id}`, outcome: 'success' },
    });
    expect(confirmed.status(), await confirmed.text()).toBe(200);
    expect(await confirmed.json()).toMatchObject({ status: 'confirmed' });
    await expect(settleDemoCredit(db, eventId, redeemOrder.id, 'release', () => now)).rejects.toMatchObject({ status: 409 });
    expect(await settleDemoCredit(db, eventId, redeemOrder.id, 'redeem', () => now)).toBe(5000);
    expect(await settleDemoCredit(db, eventId, redeemOrder.id, 'redeem', () => now)).toBe(5000);
    const redeemed = await db.get<{ redeemed_at: string; released_at: string | null }>(`
      SELECT r.redeemed_at, r.released_at
      FROM rider_credit_reservations r JOIN order_entries e ON e.id = r.entry_id
      WHERE r.credit_id = $1 AND e.order_id = $2
    `, [creditId, redeemOrder.id]);
    expect(redeemed).toMatchObject({ redeemed_at: expect.any(String), released_at: null });

    const failedOrder = await heldOrder(page.request, eventId, config, riderEmail, `settle-fail-${eventId}`.slice(0, 64), 'CR-M35-34');
    expect(await reserveDemoCredit(db, eventId, failedOrder.id, secondCreditId, now)).toEqual({
      creditCents: 2000, cashCents: failedOrder.totalCents - 2000,
    });
    const declined = await page.request.post(`/api/orders/${failedOrder.id}/payment`, {
      headers: failedOrder.headers, data: { attemptId: `settle-fail-pay-${failedOrder.id}`, outcome: 'failure' },
    });
    expect(declined.status(), await declined.text()).toBe(200);
    expect(await declined.json()).toMatchObject({ status: 'cancelled' });
    // A failed credit payment is final: checkout releases the credit and refuses a later payment on that order.
    const latePayment = await page.request.post(`/api/orders/${failedOrder.id}/payment`, {
      headers: failedOrder.headers, data: { attemptId: `settle-late-pay-${failedOrder.id}`, outcome: 'success' },
    });
    expect(latePayment.status(), await latePayment.text()).toBe(409);
    const reservationOf = (creditId: string, orderId: string) => db.get<{ redeemed_at: string | null; released_at: string | null }>(`
      SELECT r.redeemed_at, r.released_at
      FROM rider_credit_reservations r JOIN order_entries e ON e.id = r.entry_id
      WHERE r.credit_id = $1 AND e.order_id = $2
    `, [creditId, orderId]);
    // The payment endpoint itself must have released the credit, before any direct settlement call.
    expect(await reservationOf(secondCreditId, failedOrder.id)).toMatchObject({ redeemed_at: null, released_at: expect.any(String) });
    await expect(settleDemoCredit(db, eventId, failedOrder.id, 'redeem', () => now)).rejects.toMatchObject({ status: 409 });
    expect(await settleDemoCredit(db, eventId, failedOrder.id, 'release', () => now)).toBe(2000);
    // The rider can still cancel the declined order; it moves to cancelled and its credit stays released.
    const cancelledFailed = await page.request.post(`/api/orders/${failedOrder.id}/cancel`, { headers: failedOrder.headers });
    expect(cancelledFailed.status(), await cancelledFailed.text()).toBe(200);
    expect(await cancelledFailed.json()).toMatchObject({ status: 'cancelled' });
    expect(await reservationOf(secondCreditId, failedOrder.id)).toMatchObject({ redeemed_at: null, released_at: expect.any(String) });
    expect(await settleDemoCredit(db, eventId, failedOrder.id, 'release', () => now)).toBe(2000);

    // Cancelling a held credit order also releases its credit.
    const cancelledOrder = await heldOrder(page.request, eventId, config, riderEmail, `settle-cancel-${eventId}`.slice(0, 64), 'CR-M35-34');
    expect(await reserveDemoCredit(db, eventId, cancelledOrder.id, secondCreditId, now)).toMatchObject({ creditCents: 2000 });
    const cancelled = await page.request.post(`/api/orders/${cancelledOrder.id}/cancel`, { headers: cancelledOrder.headers });
    expect(cancelled.status(), await cancelled.text()).toBe(200);
    expect(await cancelled.json()).toMatchObject({ status: 'cancelled' });
    expect(await reservationOf(secondCreditId, cancelledOrder.id)).toMatchObject({ redeemed_at: null, released_at: expect.any(String) });
    await expect(settleDemoCredit(db, eventId, cancelledOrder.id, 'redeem', () => now)).rejects.toMatchObject({ status: 409 });
    const retry = await heldOrder(page.request, eventId, config, riderEmail, `settle-after-release-${eventId}`.slice(0, 64), 'CR-M35-34');
    expect(await reserveDemoCredit(db, eventId, retry.id, secondCreditId, now)).toEqual({
      creditCents: 2000, cashCents: retry.totalCents - 2000,
    });
  } finally {
    await db.close();
  }
});

test('restores redeemed fictional credit once and leaves an expired credit unavailable', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page);
  const riderEmail = `restore-rider-${eventId}@example.test`;
  const source = await heldOrder(page.request, eventId, config, riderEmail, `restore-src-${eventId}`.slice(0, 64), 'RR-D23');
  expect(source.totalCents).toBeGreaterThanOrEqual(5000);
  const paid = await page.request.post(`/api/orders/${source.id}/payment`, {
    headers: source.headers, data: { attemptId: `restore-src-paid-${source.id}`, outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);

  const financeEmail = `restore-finance-${eventId}@example.test`;
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
  const finance = { Authorization: `Bearer test:${financeEmail}` };
  const issued = await page.request.post(`${eventUrl}/demo-credits`, {
    headers: finance,
    data: { requestId: 'restore-long', recipientOrderId: source.id, cents: 5000, expiresAt: EXPIRES_AT, reason: 'Fictional restoration credit' },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const issuedBody = await issued.json();
  const creditId = issuedBody.id as string;

  const db = openDb(DATABASE_URL);
  let now = new Date();
  try {
    const order = await heldOrder(page.request, eventId, config, riderEmail, `restore-redeem-${eventId}`.slice(0, 64));
    expect(await reserveDemoCredit(db, eventId, order.id, creditId, now)).toMatchObject({ creditCents: 5000 });
    const entry = await db.get<{ entry_id: string }>(`
      SELECT r.entry_id FROM rider_credit_reservations r JOIN order_entries e ON e.id = r.entry_id
      WHERE r.credit_id = $1 AND e.order_id = $2
    `, [creditId, order.id]);
    expect(entry?.entry_id).toEqual(expect.any(String));
    const confirmed = await page.request.post(`/api/orders/${order.id}/payment`, {
      headers: order.headers, data: { attemptId: `restore-redeem-paid-${order.id}`, outcome: 'success' },
    });
    expect(confirmed.status(), await confirmed.text()).toBe(200);
    expect(await settleDemoCredit(db, eventId, order.id, 'redeem', () => now)).toBe(5000);
    // Checkout redeems with the live clock, so restore at a time after that redemption.
    now = new Date();

    const financeAccount = await db.get<{ id: string }>('SELECT id FROM accounts WHERE lower(email) = lower($1)', [financeEmail]);
    expect(financeAccount?.id).toEqual(expect.any(String));
    const restoration = { creditId, entryId: entry!.entry_id, requestId: 'restore-e2e', cents: 2000, actorAccountId: financeAccount!.id };
    const restored = await Promise.all([
      restoreDemoCredit(db, restoration, now),
      restoreDemoCredit(db, restoration, now),
    ]);
    expect(restored.map((row) => row.reused).sort()).toEqual([false, true]);
    expect(restored.every((row) => row.restoredCents === 2000)).toBe(true);
    await expect(restoreDemoCredit(db, { ...restoration, cents: 1000 }, now)).rejects.toMatchObject({
      status: 409, message: 'This restoration request ID was used with different details.',
    });
    await expect(restoreDemoCredit(db, { ...restoration, entryId: 'entry_other' }, now)).rejects.toMatchObject({ status: 409 });
    await expect(restoreDemoCredit(db, { ...restoration, requestId: 'restore-zero', cents: 0 }, now)).rejects.toMatchObject({
      status: 422, message: 'Enter a positive credit amount in cents.',
    });
    await expect(restoreDemoCredit(db, { ...restoration, requestId: 'restore-too-much', cents: 3001 }, now)).rejects.toMatchObject({
      status: 422, message: 'The restoration exceeds the credit redeemed for this entry.',
    });
    expect(await db.all('SELECT entry_id, request_id, restored_cents FROM rider_credit_restorations WHERE credit_id = $1', [creditId]))
      .toEqual([{ entry_id: entry!.entry_id, request_id: 'restore-e2e', restored_cents: 2000 }]);
    expect(await db.get('SELECT expires_at FROM rider_credits WHERE id = $1', [creditId]))
      .toEqual({ expires_at: issuedBody.expiresAt });

    // The returned 2000 can fund one later hold. The redeemed remainder still counts.
    const funded = await heldOrder(page.request, eventId, config, riderEmail, `restore-funded-${eventId}`.slice(0, 64), 'CR-M35-34');
    expect(await reserveDemoCredit(db, eventId, funded.id, creditId, now)).toEqual({
      creditCents: 2000, cashCents: funded.totalCents - 2000,
    });
    const spent = await heldOrder(page.request, eventId, config, riderEmail, `restore-spent-${eventId}`.slice(0, 64), 'RR-45');
    await expect(reserveDemoCredit(db, eventId, spent.id, creditId, now)).rejects.toMatchObject({
      status: 422, message: 'There is no eligible credit to reserve.',
    });

    expect((await page.request.post(`/api/orders/${spent.id}/cancel`, { headers: spent.headers })).status()).toBe(200);

    const shortExpiry = new Date(Date.now() + 5 * 60_000).toISOString();
    const short = await page.request.post(`${eventUrl}/demo-credits`, {
      headers: finance,
      data: { requestId: 'restore-short', recipientOrderId: source.id, cents: 1500, expiresAt: shortExpiry, reason: 'Fictional expiring credit' },
    });
    expect(short.status(), await short.text()).toBe(201);
    const shortBody = await short.json();
    const shortOrder = await heldOrder(page.request, eventId, config, riderEmail, `restore-short-${eventId}`.slice(0, 64), 'RR-45');
    expect(await reserveDemoCredit(db, eventId, shortOrder.id, shortBody.id, now)).toMatchObject({ creditCents: 1500 });
    const shortPaid = await page.request.post(`/api/orders/${shortOrder.id}/payment`, {
      headers: shortOrder.headers, data: { attemptId: `restore-short-paid-${shortOrder.id}`, outcome: 'success' },
    });
    expect(shortPaid.status(), await shortPaid.text()).toBe(200);
    expect(await settleDemoCredit(db, eventId, shortOrder.id, 'redeem', () => now)).toBe(1500);
    const shortEntry = await db.get<{ entry_id: string }>(`
      SELECT r.entry_id FROM rider_credit_reservations r JOIN order_entries e ON e.id = r.entry_id
      WHERE r.credit_id = $1 AND e.order_id = $2
    `, [shortBody.id, shortOrder.id]);
    const times = await db.get<{ credit_expires: string; hold_expires: string }>(`
      SELECT c.expires_at AS credit_expires, o.hold_expires_at AS hold_expires
      FROM rider_credits c, orders o WHERE c.id = $1 AND o.id = $2
    `, [shortBody.id, shortOrder.id]);
    const afterExpiry = new Date(new Date(times!.credit_expires).getTime() + 1000);
    expect(afterExpiry.toISOString() < times!.hold_expires).toBe(true);
    const returned = await restoreDemoCredit(db, {
      creditId: shortBody.id, entryId: shortEntry!.entry_id, requestId: 'restore-after-expiry', cents: 1500, actorAccountId: financeAccount!.id,
    }, afterExpiry);
    expect(returned).toEqual({ restoredCents: 1500, reused: false });
    expect(await db.get('SELECT expires_at FROM rider_credits WHERE id = $1', [shortBody.id]))
      .toEqual({ expires_at: shortBody.expiresAt });
    const late = await heldOrder(page.request, eventId, config, riderEmail, `restore-late-${eventId}`.slice(0, 64), 'CR-45');
    await expect(reserveDemoCredit(db, eventId, late.id, shortBody.id, afterExpiry)).rejects.toMatchObject({
      status: 422, message: 'This credit has expired.',
    });
    expect(await db.all(`
      SELECT 1 FROM rider_credit_reservations r JOIN order_entries e ON e.id = r.entry_id WHERE e.order_id = $1
    `, [late.id])).toEqual([]);
  } finally {
    await db.close();
  }
});
