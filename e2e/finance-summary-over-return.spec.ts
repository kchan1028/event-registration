// @covers src/shared/reports.ts
// @covers src/server/app.ts
import type { APIRequestContext } from '@playwright/test';
import { parseCsv } from '../src/shared/csv';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import { openDb } from '../src/server/db';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// An order returned for more than it was accepted for shows up on the finance summary. Checkout
// refuses that combination, so the extra cash refund is written as a record that slipped past the guard.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';
const EXPIRES_AT = '2030-10-01T00:00:00Z';
const SLIPPED_CASH_CENTS = 500;
const DUPLICATE_CENTS = 900;
const FAILED_CENTS = 2000;

type Config = { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: string } };

function metricRows(csv: string, scope: string, name: string) {
  const [header, ...rows] = parseCsv(csv);
  expect(header).toEqual(['generated_at', 'event_id', 'scope', 'scope_id', 'scope_name', 'metric', 'value', 'unit']);
  return rows.filter((row) => row[2] === scope && row[5] === name);
}

async function publishedDemo(page: Page) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await page.request.delete(`${eventUrl}/test-entries`)).status()).toBe(200);
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.refundRules = REFUND_TEMPLATES.credit_only.rules;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  return { eventId: eventId as string, eventUrl, config };
}

function riderBody(config: Config, email: string, requestId: string, creditId?: string) {
  return {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true as const,
    ...(creditId ? { creditId } : {}),
    categoryIds: [config.categories.find((row) => row.timingCode === (creditId ? 'RR-M35-34' : 'RR-D23'))!.id],
    rider: {
      firstName: 'Fictional', lastName: 'OverReturn', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0198' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional OverReturn', signerRole: 'rider' },
  };
}

async function placePaid(request: APIRequestContext, eventId: string, config: Config, email: string, key: string, creditId?: string) {
  const headers = { Authorization: `Bearer test:${email}` };
  const created = await request.post(`/api/rider/events/${eventId}/orders`, {
    headers, data: riderBody(config, email, `${key}-${eventId}`.slice(0, 64), creditId),
  });
  const order = await created.json();
  expect(created.status(), JSON.stringify(order)).toBe(201);
  const paid = await request.post(`/api/orders/${order.id}/payment`, {
    headers, data: { attemptId: `${key}-pay-${order.id}`.slice(0, 64), outcome: 'success' },
  });
  const body = await paid.json();
  expect(paid.status(), JSON.stringify(body)).toBe(200);
  expect(body.status).toBe('confirmed');
  return body as { id: string; totalCents: number; entries: { id: string }[]; creditAllocation?: { redeemedCents: number; restoredCents?: number; cashPortionCents: number } };
}

test('flags an order whose cash refunds and restored credit exceed its accepted total', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page);
  const riderEmail = `over-return-${eventId}@example.test`;
  const source = await placePaid(page.request, eventId, config, riderEmail, 'over-return-src');
  const issued = await page.request.post(`${eventUrl}/demo-credits`, {
    data: { requestId: 'over-return-credit', recipientOrderId: source.id, cents: source.totalCents, expiresAt: EXPIRES_AT, reason: 'Fictional credit for an over-return check' },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const creditId = (await issued.json()).id as string;

  const over = await placePaid(page.request, eventId, config, riderEmail, 'over-return-over', creditId);
  expect(over.totalCents).toBe(source.totalCents);
  expect(over.creditAllocation).toMatchObject({ redeemedCents: over.totalCents, cashPortionCents: 0 });
  const entryId = over.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional withdrawal before a credit return' } })).status()).toBe(200);
  const restored = await page.request.post(`${eventUrl}/demo-credit-returns`, { data: { entryId, requestId: 'over-return-restore' } });
  expect(restored.status(), await restored.text()).toBe(201);
  const viewed = await (await page.request.get(`/api/orders/${over.id}`, { headers: { Authorization: `Bearer test:${riderEmail}` } })).json();
  expect(viewed.creditAllocation.restoredCents).toBe(over.totalCents);

  const fine = await placePaid(page.request, eventId, config, `over-return-fine-${eventId}@example.test`, 'over-return-fine');
  expect(fine.totalCents).toBe(over.totalCents);
  const matched = await page.request.post(`/api/orders/${fine.id}/refunds`, {
    data: { clientRequestId: `over-return-fine-${eventId}`.slice(0, 64), amountCents: fine.totalCents, reason: 'Fictional refund of the accepted total' },
  });
  expect(matched.status(), await matched.text()).toBe(200);

  const db = openDb(DATABASE_URL);
  try {
    // Duplicate-charge and failed refunds are other money. Neither may push an order over its accepted total.
    for (const orderId of [over.id, fine.id]) {
      const ref = `pi_dup_${orderId}`.slice(0, 120);
      await db.run(`
        INSERT INTO provider_events (id, provider, type, outcome, result, order_id, payment_ref, amount_cents, received_at)
        VALUES ($1, 'stripe_test', 'checkout.session.completed', 'paid', 'duplicate_charge', $2, $3, $4, now())
      `, [`evt_dup_${orderId}`.slice(0, 64), orderId, ref, DUPLICATE_CENTS]);
      await db.run(`
        INSERT INTO refunds (id, order_id, provider, payment_ref, amount_cents, reason, status, created_at, updated_at)
        VALUES ($1, $2, 'stripe_test', $3, $4, 'Fictional duplicate charge return', 'succeeded', now(), now())
      `, [`ref_dup_${orderId}`.slice(0, 64), orderId, ref, DUPLICATE_CENTS]);
      await db.run(`
        INSERT INTO refunds (id, order_id, provider, amount_cents, reason, status, created_at, updated_at)
        VALUES ($1, $2, 'simulated', $3, 'Fictional failed refund', 'failed', now(), now())
      `, [`ref_fail_${orderId}`.slice(0, 64), orderId, FAILED_CENTS]);
    }
  } finally {
    await db.close();
  }

  const reportUrl = `${eventUrl}/exports/finance-summary.csv`;
  const before = await page.request.get(reportUrl);
  expect(before.ok(), await before.text()).toBe(true);
  const beforeCsv = await before.text();
  expect(metricRows(beforeCsv, 'event', 'orders_returned_over_accepted').map((row) => row.slice(2))).toEqual([
    ['event', eventId, '', 'orders_returned_over_accepted', '0', 'count'],
  ]);
  expect(metricRows(beforeCsv, 'order_exception', 'returned_over_accepted')).toEqual([]);
  expect(metricRows(beforeCsv, 'event', 'duplicate_charge_refunded')[0][6]).toBe(String(DUPLICATE_CENTS * 2));

  const slip = openDb(DATABASE_URL);
  try {
    await slip.run(`
      INSERT INTO refunds (id, order_id, provider, amount_cents, reason, status, created_at, updated_at)
      VALUES ($1, $2, 'simulated', $3, 'Fictional cash refund recorded past the guard', 'succeeded', now(), now())
    `, [`ref_slip_${over.id}`.slice(0, 64), over.id, SLIPPED_CASH_CENTS]);
  } finally {
    await slip.close();
  }

  const after = await page.request.get(reportUrl);
  expect(after.ok(), await after.text()).toBe(true);
  const csv = await after.text();
  expect(metricRows(csv, 'event', 'orders_returned_over_accepted').map((row) => row.slice(2))).toEqual([
    ['event', eventId, '', 'orders_returned_over_accepted', '1', 'count'],
  ]);
  // Restored credit already equals the accepted total, so the excess is only the slipped cash. The duplicate and failed refunds stay out.
  expect(metricRows(csv, 'order_exception', 'returned_over_accepted').map((row) => row.slice(2))).toEqual([
    ['order_exception', over.id, '', 'returned_over_accepted', String(SLIPPED_CASH_CENTS), 'usd_cents'],
  ]);
  expect(metricRows(csv, 'event', 'duplicate_charge_refunded')[0][6]).toBe(String(DUPLICATE_CENTS * 2));
  expect(Number(metricRows(csv, 'event', 'refunded')[0][6])).toBe(fine.totalCents + SLIPPED_CASH_CENTS);
});
