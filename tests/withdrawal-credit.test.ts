import { expect, it } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import { publishReviewed } from './support/publish';
import { openDb } from '../src/server/db';

it('returns a withdrawn cash-paid entry as credit once and never also as cash', async () => {
  const now = new Date('2027-03-01T18:00:00Z');
  const databaseUrl = await testDatabaseUrl();
  const { app } = await testApp({ databaseUrl, now: () => now });
  const demo = await app.inject({ method: 'POST', url: '/api/demo' });
  const { eventId, organizationId } = demo.json<{ eventId: string; organizationId: string }>();
  const event = `/api/events/${eventId}`;
  const { config, revision } = (await app.inject({ url: event })).json<{ config: EventConfig; revision: number }>();
  config.registration.refundRules = REFUND_TEMPLATES.credit_only.rules;
  const configured = await app.inject({ method: 'PUT', url: `${event}/config`, payload: { config, revision } });
  expect(configured.statusCode, configured.body).toBe(200);
  expect((await publishReviewed(app, event, { acknowledgeWarnings: true })).statusCode).toBe(200);
  const headers = as('withdrawal-credit-rider@example.test');
  const rider = {
    firstName: 'Fictional', lastName: 'Rider', email: 'withdrawal-credit-rider@example.test',
    team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
    collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0181' },
  };
  const buy = async (clientRequestId: string, timingCode: string) => {
    const held = await app.inject({
      method: 'POST', url: `/api/rider/events/${eventId}/orders`, headers,
      payload: {
        clientRequestId, selfRegistrationConfirmed: true, rider,
        categoryIds: [config.categories.find((category) => category.timingCode === timingCode)!.id],
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
      },
    });
    expect(held.statusCode, held.body).toBe(201);
    const paid = await app.inject({ method: 'POST', url: `/api/orders/${held.json().id}/payment`, headers, payload: { attemptId: `pay-${clientRequestId}`, outcome: 'success' } });
    expect(paid.statusCode, paid.body).toBe(200);
    return paid.json() as { id: string; totalCents: number; entries: { id: string }[] };
  };
  const order = await buy('withdrawal-credit-order', 'RR-M35-34');
  const entryId = order.entries[0].id;
  const grant = await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: 'withdrawal-finance@example.test', role: 'finance' } });
  expect(grant.statusCode).toBeLessThan(300);
  const finance = as('withdrawal-finance@example.test');
  const payload = { requestId: 'withdrawal-credit-a', entryId, expiresAt: '2028-03-01T00:00:00Z', reason: 'Fictional withdrawal credit' };
  const issue = (body: object = payload, caller: Record<string, string> = finance) => app.inject({
    method: 'POST', url: `${event}/demo-withdrawal-credits`, headers: caller, payload: body,
  });

  // The entry must be withdrawn first, and only refund staff can issue.
  expect((await issue()).statusCode).toBe(404);
  const withdrawn = await app.inject({ method: 'POST', url: `/api/order-entries/${entryId}/withdraw`, payload: { reason: 'Fictional withdrawal' } });
  expect(withdrawn.statusCode, withdrawn.body).toBe(200);
  expect((await issue(payload, headers)).statusCode).toBe(404);
  expect((await issue({ ...payload, expiresAt: '2027-02-01T00:00:00Z' })).statusCode).toBe(422);

  const concurrent = await Promise.all([issue(), issue()]);
  expect(concurrent.map((response) => response.statusCode).sort()).toEqual([200, 201]);
  expect(concurrent[0].json().id).toBe(concurrent[1].json().id);
  expect(concurrent[0].json()).toMatchObject({ issuedCents: order.totalCents, reused: expect.any(Boolean) });
  expect((await issue({ ...payload, reason: 'Different reason' })).statusCode).toBe(409);
  expect((await issue({ ...payload, requestId: 'withdrawal-credit-b' })).statusCode).toBe(409);
  // The reconciliation evidence lists the issued credit against its source order and entry.
  const evidence = await app.inject({ url: `${event}/exports/reconciliation.csv`, headers: finance });
  expect(evidence.statusCode, evidence.body).toBe(200);
  const creditRow = evidence.body.split('\n').find((line) => line.includes(',credit_issued,'));
  expect(creditRow).toContain(order.id);
  expect(creditRow).toContain(entryId);
  expect(creditRow).toContain(`,${order.totalCents},`);
  const listed = (await app.inject({ url: '/api/rider/demo-credits', headers })).json() as { id: string; availableCents: number }[];
  expect(listed).toEqual([expect.objectContaining({ id: concurrent[0].json().id, availableCents: order.totalCents })]);

  // The refund panel shows nothing left to refund in cash, and a standalone request cannot reuse the withdrawal credit's ID.
  const funds = (await app.inject({ url: `/api/orders/${order.id}/refunds` })).json() as { payments: { remainingCents: number }[] };
  expect(funds.payments.map((p) => p.remainingCents)).toEqual([0]);
  const standaloneReuse = await app.inject({ method: 'POST', url: `${event}/demo-credits`, headers: finance, payload: {
    requestId: 'withdrawal-credit-a', recipientOrderId: order.id, cents: order.totalCents, expiresAt: '2028-03-01T00:00:00Z', reason: 'Fictional withdrawal credit',
  } });
  expect(standaloneReuse.statusCode).toBe(409);

  // The same value is never returned as cash too, by entry or for the whole order.
  for (const refundEntryId of [entryId, null]) {
    const cash = await app.inject({
      method: 'POST', url: `/api/orders/${order.id}/refunds`,
      payload: { entryId: refundEntryId, paymentRef: null, amountCents: 100, reason: 'Fictional cash attempt', clientRequestId: `cash-after-credit-${refundEntryId ?? 'order'}` },
    });
    expect(cash.statusCode, cash.body).toBe(409);
    expect(cash.json().error).toContain('already returned as credit');
  }

  // An entry already refunded in cash cannot also be returned as credit.
  const second = await buy('withdrawal-cash-first', 'CR-M35-34');
  const secondEntryId = second.entries[0].id;
  expect((await app.inject({ method: 'POST', url: `/api/order-entries/${secondEntryId}/withdraw`, payload: { reason: 'Fictional withdrawal' } })).statusCode).toBe(200);
  // Credit replaces only a recorded simulated cash payment, never one with provider evidence.
  const db = openDb(databaseUrl);
  try {
    await db.run(`UPDATE payment_attempts SET provider_ref = 'fictional-provider-ref' WHERE order_id = $1`, [second.id]);
    const providerPaid = await issue({ ...payload, requestId: 'withdrawal-credit-d', entryId: secondEntryId });
    expect(providerPaid.statusCode).toBe(409);
    expect(providerPaid.json().error).toContain('Reconcile the original payment');
    await db.run(`UPDATE payment_attempts SET provider_ref = NULL WHERE order_id = $1`, [second.id]);
  } finally {
    await db.close();
  }
  const cashFirst = await app.inject({
    method: 'POST', url: `/api/orders/${second.id}/refunds`,
    payload: { entryId: secondEntryId, paymentRef: null, amountCents: 500, reason: 'Fictional cash return', clientRequestId: 'cash-before-credit' },
  });
  expect(cashFirst.statusCode, cashFirst.body).toBe(200);
  const refused = await issue({ ...payload, requestId: 'withdrawal-credit-c', entryId: secondEntryId });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toContain('already returned');
});
