// @covers src/server/creditReservations.ts
// @covers src/shared/creditAllocation.ts
// @covers src/server/db.ts
import type { APIRequestContext } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { openDb } from '../src/server/db';
import { reserveDemoCredit } from '../src/server/creditReservations';
import { publishReviewed } from './support/publish';

// Fictional credit holds against held demo orders in the browser-test database (simulated payments only).
// Reservation has no HTTP route yet, so setup goes through the running server and the hold is placed directly.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';
const EXPIRES_AT = '2030-10-01T00:00:00Z';

type Config = { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: string } };

async function publish(page: Page, eventUrl: string, data: object) {
  expect((await publishReviewed(page.request, eventUrl, data)).status()).toBe(200);
  return (await (await page.request.get(eventUrl)).json()).config as Config;
}

async function order(request: APIRequestContext, eventId: string, config: Config, email: string, requestId: string) {
  const headers = { Authorization: `Bearer test:${email}` };
  const response = await request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true,
    categoryIds: [config.categories.find((row) => row.timingCode === 'RR-M35-34')!.id],
    rider: {
      firstName: 'Fictional', lastName: 'Holder', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0182' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Holder', signerRole: 'rider' },
  } });
  expect(response.status(), await response.text()).toBe(201);
  return { id: (await response.json()).id as string, headers };
}

test('reserves one fictional credit balance once across two held demo events', { tag: '@smoke' }, async ({ page }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId, organizationId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  const sourceConfig = await publish(page, eventUrl, { acknowledgeWarnings: true });
  const riderEmail = `credit-hold-${eventId}@example.test`;
  const source = await order(page.request, eventId, sourceConfig, riderEmail, `hold-src-${eventId}`.slice(0, 64));
  const paid = await page.request.post(`/api/orders/${source.id}/payment`, { headers: source.headers, data: { attemptId: `hold-paid-${source.id}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);

  const financeEmail = `credit-hold-finance-${eventId}@example.test`;
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
  const issued = await page.request.post(`${eventUrl}/demo-credits`, {
    headers: { Authorization: `Bearer test:${financeEmail}` },
    data: { requestId: 'hold-e2e-a', recipientOrderId: source.id, cents: 1000, expiresAt: EXPIRES_AT, reason: 'Fictional hold credit' },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const creditId = (await issued.json()).id as string;

  // Two more events in the same organization, each with a held (unpaid) entry for the same rider.
  const held = [];
  for (const name of ['Fictional Hold Event One', 'Fictional Hold Event Two']) {
    const copied = await page.request.post(`${eventUrl}/copy`, { data: { name } });
    expect(copied.status(), await copied.text()).toBe(201);
    const copyId = (await copied.json()).id as string;
    const config = await publish(page, `/api/events/${copyId}`, { acknowledgeWarnings: true, acknowledgeCopiedReview: true });
    held.push({ eventId: copyId, order: await order(page.request, copyId, config, riderEmail, `hold-${copyId}`.slice(0, 64)) });
  }

  const db = openDb(DATABASE_URL);
  try {
    const now = new Date();
    const [first, second] = held;
    const quote = await db.get<{ total: number }>(`SELECT (quote_json ->> 'totalCents')::int AS total FROM orders WHERE id = $1`, [first.order.id]);
    expect(quote!.total).toBeGreaterThan(1000);

    const reserved = await reserveDemoCredit(db, first.eventId, first.order.id, creditId, now);
    expect(reserved).toEqual({ creditCents: 1000, cashCents: quote!.total - 1000 });
    // Asking again for the same order returns the existing hold without reserving more.
    expect(await reserveDemoCredit(db, first.eventId, first.order.id, creditId, now)).toEqual(reserved);

    // The balance is spent, so the other event's held order cannot use it.
    await expect(reserveDemoCredit(db, second.eventId, second.order.id, creditId, now)).rejects.toMatchObject({ status: 422 });
    // A confirmed (paid) order has no active hold.
    await expect(reserveDemoCredit(db, eventId, source.id, creditId, now)).rejects.toMatchObject({ status: 409 });
    // An order on the wrong event is refused.
    await expect(reserveDemoCredit(db, eventId, second.order.id, creditId, now)).rejects.toMatchObject({ status: 409 });

    const rows = await db.all<{ entry_order: string; reserved_cents: number; released_at: string | null; redeemed_at: string | null; expires_at: string }>(`
      SELECT e.order_id AS entry_order, r.reserved_cents, r.released_at, r.redeemed_at, r.expires_at
      FROM rider_credit_reservations r JOIN order_entries e ON e.id = r.entry_id WHERE r.credit_id = $1
    `, [creditId]);
    expect(rows).toEqual([{ entry_order: first.order.id, reserved_cents: 1000, released_at: null, redeemed_at: null, expires_at: expect.any(String) }]);
    // The hold ends with the order hold, well before the credit expiry.
    expect(rows[0].expires_at < EXPIRES_AT).toBe(true);
  } finally {
    await db.close();
  }
});

test('refuses a credit hold for another rider’s held order', async ({ page }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId, organizationId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  const config = await publish(page, eventUrl, { acknowledgeWarnings: true });
  const owner = await order(page.request, eventId, config, `credit-owner-${eventId}@example.test`, `own-${eventId}`.slice(0, 64));
  expect((await page.request.post(`/api/orders/${owner.id}/payment`, { headers: owner.headers, data: { attemptId: `own-paid-${owner.id}`, outcome: 'success' } })).status()).toBe(200);
  const financeEmail = `credit-owner-finance-${eventId}@example.test`;
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
  const issued = await page.request.post(`${eventUrl}/demo-credits`, {
    headers: { Authorization: `Bearer test:${financeEmail}` },
    data: { requestId: 'hold-e2e-owner', recipientOrderId: owner.id, cents: 2500, expiresAt: EXPIRES_AT, reason: 'Fictional owner credit' },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const creditId = (await issued.json()).id as string;
  const stranger = await order(page.request, eventId, config, `credit-stranger-${eventId}@example.test`, `str-${eventId}`.slice(0, 64));

  const db = openDb(DATABASE_URL);
  try {
    await expect(reserveDemoCredit(db, eventId, stranger.id, creditId, new Date())).rejects.toMatchObject({ status: 404 });
    expect(await db.all('SELECT 1 FROM rider_credit_reservations WHERE credit_id = $1', [creditId])).toEqual([]);
  } finally {
    await db.close();
  }
});
