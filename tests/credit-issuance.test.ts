import { expect, it } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { openDb } from '../src/server/db';
import { reserveDemoCredit, settleDemoCredit } from '../src/server/creditReservations';
import { restoreDemoCredit } from '../src/server/creditRestoration';
import { publishReviewed } from './support/publish';

it('issues one fictional credit to a confirmed self-registering rider and refuses other callers', async () => {
  let now = new Date('2027-03-01T18:00:00Z');
  const databaseUrl = await testDatabaseUrl();
  const { app } = await testApp({ databaseUrl, now: () => now });
  const demo = await app.inject({ method: 'POST', url: '/api/demo' });
  const { eventId, organizationId } = demo.json<{ eventId: string; organizationId: string }>();
  const event = `/api/events/${eventId}`;
  const { config } = (await app.inject({ url: event })).json<{ config: EventConfig }>();
  expect((await publishReviewed(app, event, { acknowledgeWarnings: true })).statusCode).toBe(200);
  const headers = as('credit-recipient@example.test');
  const person = {
    firstName: 'Fictional', lastName: 'Rider', email: 'credit-recipient@example.test',
    team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
    collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0180' },
  };
  const hold = (clientRequestId: string, targetEventId = eventId, target = config) => app.inject({
    method: 'POST', url: `/api/rider/events/${targetEventId}/orders`, headers,
    payload: {
      clientRequestId, selfRegistrationConfirmed: true,
      categoryIds: [target.categories.find((category) => category.timingCode === 'RR-M35-34')!.id], rider: person,
      waiver: { version: target.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  const order = await hold('fictional-credit-order');
  expect(order.statusCode, order.body).toBe(201);
  const orderId = order.json().id;
  const payload = { requestId: 'issue-demo-a', recipientOrderId: orderId, cents: 5000, expiresAt: '2027-03-01T19:00:00Z', reason: 'Fictional club credit' };
  const issue = (body = payload, caller?: Record<string, string>) => app.inject({ method: 'POST', url: `${event}/demo-credits`, headers: caller, payload: body });
  expect((await issue()).statusCode).toBe(404);
  const paid = await app.inject({ method: 'POST', url: `/api/orders/${orderId}/payment`, headers, payload: { attemptId: 'pay-fictional-credit', outcome: 'success' } });
  expect(paid.statusCode, paid.body).toBe(200);
  expect((await issue(payload, headers)).statusCode).toBe(404);
  const grant = await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: 'fictional-finance@example.test', role: 'finance' } });
  expect(grant.statusCode).toBeLessThan(300);
  const finance = as('fictional-finance@example.test');
  expect((await issue({ ...payload, expiresAt: '2027-02-01T00:00:00Z' }, finance)).statusCode).toBe(422);

  const concurrent = await Promise.all([issue(payload, finance), issue(payload, finance)]);
  expect(concurrent.map((response) => response.statusCode).sort()).toEqual([200, 201]);
  expect(concurrent[0].json().id).toBe(concurrent[1].json().id);
  expect(concurrent[0].json()).toMatchObject({ issuedCents: 5000, expiresAt: '2027-03-01T19:00:00.000Z' });
  expect(concurrent[0].json()).not.toHaveProperty('riderAccountId');
  expect((await issue({ ...payload, cents: 6000 }, finance)).statusCode).toBe(409);
  const visible = await app.inject({ url: '/api/rider/demo-credits', headers });
  expect(visible.statusCode).toBe(200);
  expect(visible.headers['cache-control']).toBe('no-store');
  expect(visible.json()).toEqual([expect.objectContaining({ id: concurrent[0].json().id, issuedCents: 5000, availableCents: 5000, expired: false })]);
  expect(visible.json()[0]).not.toHaveProperty('reason');
  expect((await app.inject({ url: '/api/rider/demo-credits', headers: finance })).json()).toEqual([]);

  const copied = await app.inject({ method: 'POST', url: `${event}/copy`, payload: { name: 'Second Fictional Credit Event' } });
  expect(copied.statusCode, copied.body).toBe(201);
  const otherEvent = copied.json<{ id: string; config: EventConfig }>();
  expect((await publishReviewed(app, `/api/events/${otherEvent.id}`, { acknowledgeWarnings: true, acknowledgeCopiedReview: true })).statusCode).toBe(200);
  const eventIds = [eventId, otherEvent.id];
  const pending = await Promise.all([hold('credit-hold-one'), hold('credit-hold-two', otherEvent.id, otherEvent.config)]);
  for (const response of pending) expect(response.statusCode, response.body).toBe(201);
  const creditId = concurrent[0].json().id as string;
  const orderIds = pending.map((response) => response.json().id as string);
  const db = openDb(databaseUrl);
  try {
    const outcomes = await Promise.allSettled(orderIds.map((id, index) => reserveDemoCredit(db, eventIds[index], id, creditId, now)));
    expect(outcomes.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = outcomes.findIndex((result) => result.status === 'fulfilled');
    expect(await reserveDemoCredit(db, eventIds[winner], orderIds[winner], creditId, now)).toMatchObject({ creditCents: 5000 });
    const heldView = await app.inject({ url: `/api/orders/${orderIds[winner]}`, headers });
    expect(heldView.json().creditAllocation).toEqual({ reservedCents: 5000, redeemedCents: 0, cashPortionCents: 0 });
    const rows = await db.all<{ reserved_cents: number; entry_id: string }>(
      'SELECT reserved_cents, entry_id FROM rider_credit_reservations WHERE credit_id = $1', [creditId],
    );
    expect(rows).toEqual([expect.objectContaining({ reserved_cents: 5000 })]);
    const entryId = rows[0].entry_id;
    await expect(settleDemoCredit(db, eventIds[winner], orderIds[winner], 'redeem', () => now))
      .rejects.toMatchObject({ status: 409 });
    const simulated = await app.inject({
      method: 'POST', url: `/api/orders/${orderIds[winner]}/payment`, headers,
      payload: { attemptId: 'settle-demo-credit-test', outcome: 'success' },
    });
    expect(simulated.statusCode, simulated.body).toBe(200);
    expect(await settleDemoCredit(db, eventIds[winner], orderIds[winner], 'redeem', () => now)).toBe(5000);
    expect(await settleDemoCredit(db, eventIds[winner], orderIds[winner], 'redeem', () => now)).toBe(5000);
    const paidView = await app.inject({ url: `/api/orders/${orderIds[winner]}`, headers });
    expect(paidView.json().creditAllocation).toEqual({ reservedCents: 0, redeemedCents: 5000, cashPortionCents: 0 });
    const refunded = await app.inject({
      method: 'POST', url: `/api/orders/${orderIds[winner]}/refunds`, headers: finance,
      payload: { clientRequestId: 'cash-refund-guard', entryId, amountCents: 500, reason: 'Fictional cash refusal' },
    });
    expect(refunded.statusCode, refunded.body).toBe(409);
    expect(refunded.json().error).toContain('This order used credit');

    const failure = 1 - winner;
    const secondIssue = await issue({ ...payload, requestId: 'second-demo-credit', cents: 2000 }, finance);
    expect(secondIssue.statusCode).toBe(201);
    const secondCreditId = secondIssue.json().id as string;
    expect(await reserveDemoCredit(db, eventIds[failure], orderIds[failure], secondCreditId, now))
      .toMatchObject({ creditCents: 2000 });
    const declined = await app.inject({
      method: 'POST', url: `/api/orders/${orderIds[failure]}/payment`, headers,
      payload: { attemptId: 'decline-demo-credit-test', outcome: 'failure' },
    });
    expect(declined.json()).toMatchObject({ status: 'payment_failed' });
    // A failed payment can still be retried, so its credit stays reserved until the order is cancelled.
    await expect(settleDemoCredit(db, eventIds[failure], orderIds[failure], 'release', () => now)).rejects.toMatchObject({ status: 409 });
    const blocked = await hold('credit-before-release');
    expect(blocked.statusCode, blocked.body).toBe(201);
    await expect(reserveDemoCredit(db, eventId, blocked.json().id, secondCreditId, now)).rejects.toThrow('There is no eligible credit');
    const cancelled = await app.inject({ method: 'POST', url: `/api/orders/${orderIds[failure]}/cancel`, headers });
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' });
    expect(await settleDemoCredit(db, eventIds[failure], orderIds[failure], 'release', () => now)).toBe(2000);
    expect(await settleDemoCredit(db, eventIds[failure], orderIds[failure], 'release', () => now)).toBe(2000);
    const retry = await hold('credit-after-release');
    expect(retry.statusCode, retry.body).toBe(201);
    expect(await reserveDemoCredit(db, eventId, retry.json().id, secondCreditId, now)).toMatchObject({ creditCents: 2000 });

    now = new Date('2027-03-01T20:00:00Z');
    const restoration = { creditId, entryId, requestId: 'restore-one', cents: 3000 };
    const restored = await Promise.all([restoreDemoCredit(db, restoration, now), restoreDemoCredit(db, restoration, now)]);
    expect(restored.map((row) => row.reused).sort()).toEqual([false, true]);
    await expect(restoreDemoCredit(db, { ...restoration, requestId: 'restore-too-much' }, now))
      .rejects.toMatchObject({ status: 422 });
    expect(await db.get('SELECT expires_at FROM rider_credits WHERE id = $1', [creditId]))
      .toEqual({ expires_at: '2027-03-01T19:00:00.000Z' });
    const afterExpiry = await hold('after-original-credit-expiry');
    expect(afterExpiry.statusCode, afterExpiry.body).toBe(201);
    await expect(reserveDemoCredit(db, eventId, afterExpiry.json().id, creditId, now))
      .rejects.toThrow('This credit has expired.');
    const balance = await app.inject({ url: '/api/rider/demo-credits', headers });
    expect(balance.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: creditId, issuedCents: 5000, availableCents: 0, expired: true })]));
  } finally {
    await db.close();
  }
});
