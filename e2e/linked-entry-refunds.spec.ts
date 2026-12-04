// @covers src/server/orders.ts
// @covers src/shared/reports.ts
// @covers src/server/app.ts
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { expect, test } from '@playwright/test';
import { parseCsv } from '../src/shared/csv';
import { buildApp } from '../src/server/app';
import { localEmail } from '../src/server/email';
import type { PaymentProvider, ProviderEvent, ProviderRefund } from '../src/server/payments';
import { HttpError } from '../src/server/repo';
import { as, fakeAuth } from '../tests/support/auth';
import { adminUrl, TEST_SERVER_URL } from '../tests/support/server';
import { publishReviewed } from '../tests/support/publish';
import { E2E_ORGANIZER } from './fixtures';

interface Scope {
  categoryId: string;
  raceId: string;
  dayId: string;
}

interface QuotedOrder {
  id: string;
  status: string;
  totalCents: number;
  quote: { lines: { categoryId: string; dayId: string; raceId: string; totalCents: number }[] };
  entries: { id: string; categoryId: string; dayId: string; raceId: string; purchaseCategoryId?: string; amountPaidCents: number; status: string }[];
  refunds: { entryId: string | null; amountCents: number; status: string; duplicateCharge: boolean }[];
}

interface InjectResult {
  statusCode: number;
  body: string;
  json: () => unknown;
}

type Call = (method: 'GET' | 'POST', path: string, payload?: object) => Promise<InjectResult>;

function scopeOf(config: { categories: { id: string; timingCode: string; raceId: string }[]; races: { id: string; dayId: string }[] }, timingCode: string): Scope {
  const category = config.categories.find((row) => row.timingCode === timingCode);
  expect(category, timingCode).toBeTruthy();
  const race = config.races.find((row) => row.id === category!.raceId);
  expect(race?.dayId, timingCode).toBeTruthy();
  return { categoryId: category!.id, raceId: race!.id, dayId: race!.dayId };
}

function csvRows(csv: string): string[][] {
  const [header, ...rows] = parseCsv(csv);
  expect(header).toEqual(['generated_at', 'event_id', 'scope', 'scope_id', 'scope_name', 'metric', 'value', 'unit']);
  return rows;
}

function metric(rows: string[][], scope: string, name: string, scopeId: string): string {
  const found = rows.filter((row) => row[2] === scope && row[5] === name && row[3] === scopeId);
  expect(found, `${scope} ${scopeId} ${name}`).toHaveLength(1);
  return found[0][6];
}

function pairs(rows: string[][], scope: string, name: string): string[][] {
  return rows.filter((row) => row[2] === scope && row[5] === name).map((row) => [row[3], row[6]]).sort();
}

function rider(firstName: string, email: string) {
  return {
    firstName, lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3',
    licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
    emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
  };
}

const simulated: PaymentProvider = {
  mode: 'simulated',
  createCheckout() { throw new HttpError(409, 'Payments are simulated for this build. Use the simulated payment.'); },
  parseWebhook() { throw new HttpError(404, 'No payment provider is connected.'); },
  refund() { throw new HttpError(409, 'Stripe is not connected, so a Stripe payment cannot be refunded from this build.'); },
};

/** Runs one case on a database whose clock is inside the demo registration window. */
async function withApp(payments: PaymentProvider, body: (app: FastifyInstance, call: Call) => Promise<void>) {
  const database = `cyclereg_linked_refund_${process.pid}_${Date.now()}`;
  const url = new URL(process.env.E2E_DATABASE_URL ?? TEST_SERVER_URL);
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(url.hostname);
  const admin = new pg.Client({ connectionString: adminUrl(url.toString()) });
  await admin.connect();
  let created = false;
  let app: FastifyInstance | undefined;
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    url.pathname = `/${database}`;
    app = buildApp({
      databaseUrl: url.toString(), auth: fakeAuth(), payments, email: localEmail(),
      appUrl: 'http://127.0.0.1', now: () => new Date('2027-03-01T18:00:00Z'),
    }).app;
    await app.ready();
    const ready = app;
    const call: Call = async (method, path, payload) => {
      const result = await ready.inject({ method, url: path, headers: as(E2E_ORGANIZER), payload });
      return { statusCode: result.statusCode, body: result.body, json: () => result.json() };
    };
    await body(ready, call);
  } finally {
    try { await app?.close(); }
    finally { try { if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`); } finally { await admin.end(); } }
  }
}

async function place(call: Call, eventId: string, waiverVersion: string, key: string, categoryId: string): Promise<QuotedOrder> {
  const created = await call('POST', `/api/rider/events/${eventId}/orders`, {
    clientRequestId: `linked-refund-${key}`,
    categoryIds: [categoryId],
    rider: rider(key, `${key}@example.test`),
    waiver: { version: waiverVersion, read: true, agreed: true, signatureName: `${key} Fictional`, signerRole: 'rider' },
  });
  expect(created.statusCode, created.body).toBe(201);
  return created.json() as QuotedOrder;
}

test('entry-linked refunds follow the purchase day and race after a transfer', { tag: '@smoke' }, async () => {
  await withApp(simulated, async (app, call) => {
    const { eventId } = (await call('POST', '/api/demo')).json() as { eventId: string };
    const eventUrl = `/api/events/${eventId}`;
    expect((await publishReviewed(app, eventUrl, { acknowledgeWarnings: true }, as(E2E_ORGANIZER))).statusCode).toBe(200);
    const { config } = (await call('GET', eventUrl)).json() as { config: Parameters<typeof scopeOf>[0] & { registration: { waiverVersion: string } } };
    const bought = scopeOf(config, 'RR-M35-34');
    const movedTo = scopeOf(config, 'CR-M35-34');
    expect(bought.dayId).not.toBe(movedTo.dayId);
    expect(bought.raceId).not.toBe(movedTo.raceId);

    async function pay(order: QuotedOrder): Promise<QuotedOrder> {
      const paid = await call('POST', `/api/orders/${order.id}/payment`, { attemptId: `linked-refund-pay-${order.id}`, outcome: 'success' });
      const body = paid.json() as QuotedOrder;
      expect(paid.statusCode, paid.body).toBe(200);
      expect(body.status).toBe('confirmed');
      return body;
    }

    const moving = await pay(await place(call, eventId, config.registration.waiverVersion, 'Moving', bought.categoryId));
    const staying = await pay(await place(call, eventId, config.registration.waiverVersion, 'Staying', movedTo.categoryId));
    const entry = moving.entries[0];
    expect(entry.amountPaidCents).toBeGreaterThan(1000);
    expect(entry).toMatchObject({ categoryId: bought.categoryId, dayId: bought.dayId, purchaseCategoryId: bought.categoryId });

    const transferred = await call('POST', `/api/order-entries/${entry.id}/transfer`, {
      toCategoryId: movedTo.categoryId, reason: 'Fictional rider moved to the other day',
    });
    const moved = transferred.json() as QuotedOrder;
    expect(transferred.statusCode, transferred.body).toBe(200);
    expect(moved.entries.find((row) => row.id === entry.id)).toMatchObject({
      categoryId: movedTo.categoryId, dayId: movedTo.dayId, raceId: movedTo.raceId, purchaseCategoryId: bought.categoryId, status: 'confirmed',
    });
    expect(moved.quote.lines.map((line) => [line.dayId, line.raceId])).toEqual([[bought.dayId, bought.raceId]]);

    const entryRefund = await call('POST', `/api/orders/${moving.id}/refunds`, {
      clientRequestId: 'linked-refund-entry-ok', entryId: entry.id, amountCents: 1000, reason: 'Fictional partial refund of the purchased entry',
    });
    expect(entryRefund.statusCode, entryRefund.body).toBe(200);
    const orderRefund = await call('POST', `/api/orders/${staying.id}/refunds`, {
      clientRequestId: 'linked-refund-order-ok', amountCents: 400, reason: 'Fictional refund with no entry',
    });
    expect(orderRefund.statusCode, orderRefund.body).toBe(200);
    expect((orderRefund.json() as QuotedOrder).refunds).toEqual([
      expect.objectContaining({ entryId: null, amountCents: 400, status: 'succeeded', duplicateCharge: false }),
    ]);

    const report = await call('GET', `${eventUrl}/exports/finance-summary.csv`);
    expect(report.statusCode, report.body).toBe(200);
    const rows = csvRows(report.body);
    expect(pairs(rows, 'purchase_day', 'linked_entry_refunds')).toEqual([[bought.dayId, '1000'], [movedTo.dayId, '0']].sort());
    expect(pairs(rows, 'purchase_race', 'linked_entry_refunds')).toEqual([[bought.raceId, '1000'], [movedTo.raceId, '0']].sort());
    expect(metric(rows, 'purchase_day', 'confirmed_entry_charges', bought.dayId)).toBe(String(moving.quote.lines[0].totalCents));
    expect(metric(rows, 'purchase_day', 'confirmed_entry_charges', movedTo.dayId)).toBe(String(staying.quote.lines[0].totalCents));
    // The order-level refund stays in the event total. The entry balance stays on the original purchase day and race.
    expect(metric(rows, 'purchase_day', 'entry_charges_less_linked_refunds', bought.dayId)).toBe(String(moving.quote.lines[0].totalCents - 1000));
    expect(metric(rows, 'purchase_day', 'entry_charges_less_linked_refunds', movedTo.dayId)).toBe(String(staying.quote.lines[0].totalCents));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_linked_refunds', bought.raceId)).toBe(String(moving.quote.lines[0].totalCents - 1000));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_linked_refunds', movedTo.raceId)).toBe(String(staying.quote.lines[0].totalCents));
    expect(rows.filter((row) => row[2] === 'day' && row[5] === 'entries' && row[3] === bought.dayId)).toEqual([]);
    expect(metric(rows, 'day', 'entries', movedTo.dayId)).toBe('2');
    expect(metric(rows, 'event', 'refunded', eventId)).toBe('1400');
    expect(metric(rows, 'event', 'duplicate_charge_refunded', eventId)).toBe('0');
    // The single-entry order refund lands entirely on that purchase day and race. Nothing is left unallocated.
    expect(pairs(rows, 'purchase_day', 'allocated_order_refunds')).toEqual([[bought.dayId, '0'], [movedTo.dayId, '400']].sort());
    expect(pairs(rows, 'purchase_race', 'allocated_order_refunds')).toEqual([[bought.raceId, '0'], [movedTo.raceId, '400']].sort());
    expect(metric(rows, 'purchase_day', 'entry_charges_less_all_refunds', bought.dayId)).toBe(String(moving.quote.lines[0].totalCents - 1000));
    expect(metric(rows, 'purchase_day', 'entry_charges_less_all_refunds', movedTo.dayId)).toBe(String(staying.quote.lines[0].totalCents - 400));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_all_refunds', bought.raceId)).toBe(String(moving.quote.lines[0].totalCents - 1000));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_all_refunds', movedTo.raceId)).toBe(String(staying.quote.lines[0].totalCents - 400));
    expect(rows.filter((row) => row[5] === 'unallocated_order_refunds')).toEqual([]);
  });
});

test('failed and duplicate-charge refunds stay off the purchase day and race', async () => {
  const sessions: string[] = [];
  const provider: PaymentProvider = {
    mode: 'stripe_test',
    async createCheckout(req) {
      const id = `cs_linked_${sessions.length + 1}`;
      sessions.push(id);
      return { id, url: `https://checkout.fictional.test/${id}`, expiresAt: new Date(req.expiresAt * 1000).toISOString() };
    },
    async refund(req): Promise<ProviderRefund> {
      const status: ProviderRefund['status'] = req.paymentRef === 'pi_duplicate' ? 'succeeded' : req.amountCents === 500 ? 'failed' : req.amountCents === 250 ? 'pending' : 'succeeded';
      return {
        providerId: `re_${status}_${req.amountCents}`, refundId: req.refundId, status,
        failureReason: status === 'failed' ? 'Fictional provider rejection' : null,
      };
    },
    parseWebhook(raw, signature) {
      if (signature !== 'fictional-test-notification') throw new HttpError(400, 'Fictional signature refused.');
      return JSON.parse(raw) as ProviderEvent;
    },
  };

  await withApp(provider, async (app, call) => {
    const notify = (event: ProviderEvent) => app.inject({
      method: 'POST', url: '/api/payments/stripe/webhook',
      headers: { 'content-type': 'application/json', 'stripe-signature': 'fictional-test-notification' },
      payload: JSON.stringify(event),
    });
    const { eventId } = (await call('POST', '/api/demo')).json() as { eventId: string };
    const eventUrl = `/api/events/${eventId}`;
    expect((await publishReviewed(app, eventUrl, { acknowledgeWarnings: true }, as(E2E_ORGANIZER))).statusCode).toBe(200);
    const { config } = (await call('GET', eventUrl)).json() as { config: Parameters<typeof scopeOf>[0] & { registration: { waiverVersion: string } } };
    const bought = scopeOf(config, 'RR-M35-34');
    const movedTo = scopeOf(config, 'CR-M35-34');

    async function pay(order: QuotedOrder, paymentRef: string) {
      const before = sessions.length;
      expect((await call('POST', `/api/orders/${order.id}/checkout-session`)).statusCode).toBe(200);
      const sessionId = sessions[before];
      // A second page can open only after the first session expires. Its later payment is a duplicate charge.
      if (paymentRef === 'pi_order') {
        const expired = await notify({
          id: `evt_expire_${sessionId}`, type: 'checkout.session.expired', outcome: 'expired', sessionId,
          orderId: order.id, amountCents: null, currency: null, paymentRef: null,
        });
        expect(expired.statusCode, expired.body).toBe(200);
        expect(expired.json()).toMatchObject({ result: 'session_expired' });
        expect((await call('POST', `/api/orders/${order.id}/checkout-session`)).statusCode).toBe(200);
      }
      const paid = await notify({
        id: `evt_paid_${sessionId}`, type: 'checkout.session.completed', outcome: 'paid', sessionId,
        orderId: order.id, amountCents: order.totalCents, currency: 'usd', paymentRef,
      });
      expect(paid.statusCode, paid.body).toBe(200);
      return paid.json() as { result: string };
    }

    const moving = await place(call, eventId, config.registration.waiverVersion, 'StripeMoving', bought.categoryId);
    expect(await pay(moving, 'pi_order')).toMatchObject({ result: 'confirmed' });
    const duplicate = await notify({
      id: 'evt_paid_duplicate', type: 'checkout.session.completed', outcome: 'paid', sessionId: sessions.at(-1)!,
      orderId: moving.id, amountCents: moving.totalCents, currency: 'usd', paymentRef: 'pi_duplicate',
    });
    expect(duplicate.statusCode, duplicate.body).toBe(200);
    expect(duplicate.json()).toMatchObject({ result: 'duplicate_charge' });
    const staying = await place(call, eventId, config.registration.waiverVersion, 'StripeStaying', movedTo.categoryId);
    expect(await pay(staying, 'pi_staying')).toMatchObject({ result: 'confirmed' });

    const entryId = moving.entries[0].id;
    expect(moving.entries[0].amountPaidCents).toBeGreaterThan(1750);
    const transferred = await call('POST', `/api/order-entries/${entryId}/transfer`, {
      toCategoryId: movedTo.categoryId, reason: 'Fictional rider moved to the other day',
    });
    expect(transferred.statusCode, transferred.body).toBe(200);
    expect((transferred.json() as QuotedOrder).entries.find((row) => row.id === entryId)?.purchaseCategoryId).toBe(bought.categoryId);

    async function refund(orderId: string, data: object): Promise<QuotedOrder> {
      const result = await call('POST', `/api/orders/${orderId}/refunds`, data);
      expect(result.statusCode, result.body).toBe(200);
      return result.json() as QuotedOrder;
    }

    await refund(moving.id, { clientRequestId: 'linked-stripe-failed-entry', entryId, amountCents: 500, reason: 'Fictional provider rejection of an entry refund' });
    const succeeded = await refund(moving.id, { clientRequestId: 'linked-stripe-succeeded-entry', entryId, amountCents: 1000, reason: 'Fictional entry refund that settles' });
    const pending = await refund(moving.id, { clientRequestId: 'linked-stripe-pending-entry', entryId, amountCents: 250, reason: 'Fictional entry refund still on its way' });
    const duplicateRefund = await refund(moving.id, { clientRequestId: 'linked-stripe-duplicate-charge', paymentRef: 'pi_duplicate', amountCents: moving.totalCents, reason: 'Fictional refund of the second charge' });
    await refund(staying.id, { clientRequestId: 'linked-stripe-order-level', amountCents: 400, reason: 'Fictional refund with no entry' });

    expect(succeeded.refunds).toEqual(expect.arrayContaining([
      expect.objectContaining({ entryId, amountCents: 500, status: 'failed', duplicateCharge: false }),
      expect.objectContaining({ entryId, amountCents: 1000, status: 'succeeded', duplicateCharge: false }),
    ]));
    expect(pending.refunds).toEqual(expect.arrayContaining([
      expect.objectContaining({ entryId, amountCents: 250, status: 'pending', duplicateCharge: false }),
    ]));
    expect(duplicateRefund.refunds).toEqual(expect.arrayContaining([
      expect.objectContaining({ entryId: null, amountCents: moving.totalCents, status: 'succeeded', duplicateCharge: true }),
    ]));

    const report = await call('GET', `${eventUrl}/exports/finance-summary.csv`);
    expect(report.statusCode, report.body).toBe(200);
    const rows = csvRows(report.body);
    expect(pairs(rows, 'purchase_day', 'linked_entry_refunds')).toEqual([[bought.dayId, '1250'], [movedTo.dayId, '0']].sort());
    expect(pairs(rows, 'purchase_race', 'linked_entry_refunds')).toEqual([[bought.raceId, '1250'], [movedTo.raceId, '0']].sort());
    // Failed, duplicate-charge, and order-level refunds stay out of the entry balance.
    expect(metric(rows, 'purchase_day', 'entry_charges_less_linked_refunds', bought.dayId)).toBe(String(moving.quote.lines[0].totalCents - 1250));
    expect(metric(rows, 'purchase_day', 'entry_charges_less_linked_refunds', movedTo.dayId)).toBe(String(staying.quote.lines[0].totalCents));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_linked_refunds', bought.raceId)).toBe(String(moving.quote.lines[0].totalCents - 1250));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_linked_refunds', movedTo.raceId)).toBe(String(staying.quote.lines[0].totalCents));
    expect(rows.filter((row) => row[2] === 'day' && row[5] === 'entries' && row[3] === bought.dayId)).toEqual([]);
    expect(metric(rows, 'day', 'entries', movedTo.dayId)).toBe('2');
    expect(metric(rows, 'event', 'refunded', eventId)).toBe('1650');
    expect(metric(rows, 'event', 'duplicate_charge_refunded', eventId)).toBe(String(moving.totalCents));
    expect(metric(rows, 'event', 'net', eventId)).toBe(String(moving.totalCents + staying.totalCents - 1650));
    // The duplicate-charge refund is whole-order money and is not allocated onto the purchase day or race.
    expect(pairs(rows, 'purchase_day', 'allocated_order_refunds')).toEqual([[bought.dayId, '0'], [movedTo.dayId, '400']].sort());
    expect(pairs(rows, 'purchase_race', 'allocated_order_refunds')).toEqual([[bought.raceId, '0'], [movedTo.raceId, '400']].sort());
    expect(metric(rows, 'purchase_day', 'entry_charges_less_all_refunds', bought.dayId)).toBe(String(moving.quote.lines[0].totalCents - 1250));
    expect(metric(rows, 'purchase_day', 'entry_charges_less_all_refunds', movedTo.dayId)).toBe(String(staying.quote.lines[0].totalCents - 400));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_all_refunds', bought.raceId)).toBe(String(moving.quote.lines[0].totalCents - 1250));
    expect(metric(rows, 'purchase_race', 'entry_charges_less_all_refunds', movedTo.raceId)).toBe(String(staying.quote.lines[0].totalCents - 400));
    expect(rows.filter((row) => row[5] === 'unallocated_order_refunds')).toEqual([]);
  });
});
