import { expect, it } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { openDb } from '../src/server/db';
import { reserveDemoCredit, settleDemoCredit } from '../src/server/creditReservations';
import { restoreDemoCredit } from '../src/server/creditRestoration';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import { publishReviewed } from './support/publish';

it('issues one fictional credit to a confirmed self-registering rider and refuses other callers', async () => {
  let now = new Date('2027-03-01T18:00:00Z');
  const databaseUrl = await testDatabaseUrl();
  const { app } = await testApp({ databaseUrl, now: () => now });
  const demo = await app.inject({ method: 'POST', url: '/api/demo' });
  const { eventId, organizationId } = demo.json<{ eventId: string; organizationId: string }>();
  const event = `/api/events/${eventId}`;
  const { config, revision } = (await app.inject({ url: event })).json<{ config: EventConfig; revision: number }>();
  config.registration.refundRules = REFUND_TEMPLATES.credit_only.rules;
  config.categories.find((category) => category.timingCode === 'CR-M35-34')!.pricing.baseCents = 5000;
  const configured = await app.inject({ method: 'PUT', url: `${event}/config`, payload: { config, revision } });
  expect(configured.statusCode, configured.body).toBe(200);
  expect((await publishReviewed(app, event, { acknowledgeWarnings: true })).statusCode).toBe(200);
  const headers = as('credit-recipient@example.test');
  const person = {
    firstName: 'Fictional', lastName: 'Rider', email: 'credit-recipient@example.test',
    team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
    collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0180' },
  };
  const hold = (clientRequestId: string, targetEventId = eventId, target = config, creditId?: string, code = creditId ? 'RR-D23' : 'RR-M35-34') => app.inject({
    method: 'POST', url: `/api/rider/events/${targetEventId}/orders`, headers,
    payload: {
      clientRequestId, selfRegistrationConfirmed: true, creditId,
      categoryIds: [target.categories.find((category) => category.timingCode === code)!.id], rider: person,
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
  const creditId = concurrent[0].json().id as string;
  const pending = await Promise.all([
    hold('credit-hold-one', eventId, config, creditId),
    hold('credit-hold-two', otherEvent.id, otherEvent.config, creditId),
  ]);
  expect(pending.map((response) => response.statusCode).sort()).toEqual([201, 422]);
  const winner = pending.findIndex((response) => response.statusCode === 201);
  const confirmedOrderId = pending[winner].json().id as string;
  const db = openDb(databaseUrl);
  try {
    expect(await db.get("SELECT COUNT(*)::int AS count FROM orders WHERE client_request_id IN ('credit-hold-one', 'credit-hold-two')"))
      .toEqual({ count: 1 });
    expect(await reserveDemoCredit(db, eventIds[winner], confirmedOrderId, creditId, now)).toMatchObject({ creditCents: 5000 });
    const heldView = await app.inject({ url: `/api/orders/${confirmedOrderId}`, headers });
    expect(heldView.json().creditAllocation).toEqual({ reservedCents: 5000, redeemedCents: 0, cashPortionCents: 0, reservedUntil: heldView.json().holdExpiresAt });
    const rows = await db.all<{ reserved_cents: number; entry_id: string }>(
      'SELECT reserved_cents, entry_id FROM rider_credit_reservations WHERE credit_id = $1', [creditId],
    );
    expect(rows).toEqual([expect.objectContaining({ reserved_cents: 5000 })]);
    const entryId = rows[0].entry_id;
    await expect(settleDemoCredit(db, eventIds[winner], confirmedOrderId, 'redeem', () => now))
      .rejects.toMatchObject({ status: 409 });
    const simulated = await app.inject({
      method: 'POST', url: `/api/orders/${confirmedOrderId}/payment`, headers,
      payload: { attemptId: 'settle-demo-credit-test', outcome: 'success' },
    });
    expect(simulated.statusCode, simulated.body).toBe(200);
    expect(await settleDemoCredit(db, eventIds[winner], confirmedOrderId, 'redeem', () => now)).toBe(5000);
    expect(await settleDemoCredit(db, eventIds[winner], confirmedOrderId, 'redeem', () => now)).toBe(5000);
    const paidView = await app.inject({ url: `/api/orders/${confirmedOrderId}`, headers });
    expect(paidView.json().creditAllocation).toEqual({ reservedCents: 0, redeemedCents: 5000, cashPortionCents: 0 });
    // A fully credit-funded order recorded zero cash, so the refund panel shows no cash payment to refund.
    const funds = await app.inject({ url: `/api/orders/${confirmedOrderId}/refunds` });
    expect(funds.json().payments).toEqual([]);
    expect(await db.get('SELECT amount_cents, provider_ref FROM payment_attempts WHERE id = $1', ['settle-demo-credit-test']))
      .toEqual({ amount_cents: 0, provider_ref: null });
    const refunded = await app.inject({
      method: 'POST', url: `/api/orders/${confirmedOrderId}/refunds`, headers: finance,
      payload: { clientRequestId: 'cash-refund-guard', entryId, amountCents: 500, reason: 'Fictional cash refusal' },
    });
    expect(refunded.statusCode, refunded.body).toBe(409);
    expect(refunded.json().error).toContain('This order used credit');

    const later = (await app.inject({ url: event })).json<{ config: EventConfig; revision: number }>();
    later.config.registration.refundRules = REFUND_TEMPLATES.full_until_deadline.rules;
    const newPolicy = await app.inject({ method: 'PUT', url: `${event}/config`, payload: later });
    expect(newPolicy.statusCode, newPolicy.body).toBe(200);
    expect((await publishReviewed(app, event, { acknowledgeWarnings: true, acknowledgeImpact: true })).statusCode).toBe(200);
    const secondIssue = await issue({ ...payload, requestId: 'second-demo-credit', cents: 2000 }, finance);
    expect(secondIssue.statusCode).toBe(201);
    const secondCreditId = secondIssue.json().id as string;
    const mixed = await hold('credit-mixed-decline', eventId, config, secondCreditId, 'CR-M35-34');
    expect(mixed.statusCode, mixed.body).toBe(201);
    expect(mixed.json().creditAllocation).toMatchObject({ reservedCents: 2000, cashPortionCents: 3000 });
    const mixedOrderId = mixed.json().id as string;
    const declined = await app.inject({
      method: 'POST', url: `/api/orders/${mixedOrderId}/payment`, headers,
      payload: { attemptId: 'decline-demo-credit-test', outcome: 'failure' },
    });
    expect(declined.json()).toMatchObject({ status: 'cancelled' });
    expect(declined.json().entries.every((entry: { status: string }) => entry.status === 'released')).toBe(true);
    expect(declined.json()).not.toHaveProperty('creditAllocation');
    expect(declined.json()).toMatchObject({ creditCheckoutEnded: true });
    // Releasing on failure is safe only because a failed credit order can never be paid again.
    const latePayment = await app.inject({
      method: 'POST', url: `/api/orders/${mixedOrderId}/payment`, headers,
      payload: { attemptId: 'retry-after-credit-release', outcome: 'success' },
    });
    expect(latePayment.statusCode).toBe(409);
    expect(latePayment.json().error).toContain('Start checkout again');
    const retry = await hold('credit-after-release', eventId, config, secondCreditId, 'CR-M35-34');
    expect(retry.statusCode, retry.body).toBe(201);
    const mixedPaid = await app.inject({
      method: 'POST', url: `/api/orders/${retry.json().id}/payment`, headers,
      payload: { attemptId: 'confirm-demo-mixed-credit', outcome: 'success' },
    });
    expect(mixedPaid.statusCode, mixedPaid.body).toBe(200);
    expect(mixedPaid.json()).toMatchObject({ status: 'confirmed', creditAllocation: { redeemedCents: 2000, cashPortionCents: 3000 } });
    expect(await db.get('SELECT amount_cents FROM payment_attempts WHERE id = $1', ['confirm-demo-mixed-credit']))
      .toEqual({ amount_cents: 3000 });

    const mixedEntryId = mixedPaid.json().entries[0].id as string;
    const withdrawMixed = await app.inject({
      method: 'POST', url: `/api/order-entries/${mixedEntryId}/withdraw`, payload: { reason: 'Fictional mixed return' },
    });
    expect(withdrawMixed.statusCode, withdrawMixed.body).toBe(200);
    const returnMixed = (requestId: string, amountCents: number) => app.inject({
      method: 'POST', url: `${event}/demo-mixed-returns`, headers: finance,
      payload: { requestId, amountCents, entryId: mixedEntryId, reason: 'Fictional proportional return' },
    });
    const firstReturns = await Promise.all([returnMixed('partial-return-one', 1250), returnMixed('partial-return-one', 1250)]);
    expect(firstReturns.map((row) => row.statusCode).sort()).toEqual([200, 201]);
    for (const row of firstReturns) expect(row.json()).toMatchObject({ cashCents: 750, creditCents: 500 });
    expect((await returnMixed('partial-return-one', 1000)).statusCode).toBe(409);
    const finalReturn = await returnMixed('partial-return-two', 3750);
    expect(finalReturn.statusCode, finalReturn.body).toBe(201);
    expect(finalReturn.json()).toMatchObject({ cashCents: 2250, creditCents: 1500 });
    const returnedOrder = await app.inject({ url: `/api/orders/${mixedPaid.json().id}`, headers });
    expect(returnedOrder.json().creditAllocation).toMatchObject({ restoredCents: 2000 });
    const evidence = (await app.inject({ url: `${event}/exports/reconciliation.csv`, headers: finance })).body.split('\n');
    const evidenceRows = (kind: string) => evidence.filter((line) => line.includes(mixedPaid.json().id) && line.includes(`,${kind},`));
    expect(evidenceRows('credit_redemption')).toHaveLength(1);
    expect(evidenceRows('credit_restoration')).toHaveLength(2);
    expect(evidenceRows('credit_restoration').join('\n')).not.toContain('partial-return-one');
    expect(returnedOrder.json().refunds.reduce((sum: number, refund: { amountCents: number }) => sum + refund.amountCents, 0)).toBe(3000);
    expect((await returnMixed('partial-return-three', 1)).statusCode).toBe(422);
    expect(await db.get("SELECT SUM(amount_cents)::int AS total FROM refunds WHERE entry_id = $1 AND status = 'succeeded'", [mixedEntryId]))
      .toEqual({ total: 3000 });
    const fundedBalance = await app.inject({ url: '/api/rider/demo-credits', headers });
    expect(fundedBalance.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: secondCreditId, availableCents: 2000 })]));

    // A failed credit order saved before declines cancelled it still holds its credit; it must read as closed.
    const legacyIssue = await issue({ ...payload, requestId: 'legacy-failed-credit', cents: 700 }, finance);
    expect(legacyIssue.statusCode, legacyIssue.body).toBe(201);
    const legacy = await hold('credit-legacy-failed', eventId, config, legacyIssue.json().id, 'CR-M35-34');
    expect(legacy.statusCode, legacy.body).toBe(201);
    await db.run(`UPDATE orders SET status = 'payment_failed' WHERE id = $1`, [legacy.json().id]);
    expect((await app.inject({ url: `/api/orders/${legacy.json().id}`, headers })).json()).toMatchObject({ creditCheckoutEnded: true });
    expect((await app.inject({ method: 'POST', url: `/api/orders/${legacy.json().id}/cancel`, headers })).statusCode).toBe(200);

    // When the hold (and so the credit reservation) runs out, the order reads as ended and cannot be paid.
    const thirdIssue = await issue({ ...payload, requestId: 'third-demo-credit', cents: 1000 }, finance);
    expect(thirdIssue.statusCode, thirdIssue.body).toBe(201);
    // Checkout lists only credits it can reserve; a restricted credit stays in the rider's general list.
    const restricted = await issue({ ...payload, requestId: 'restricted-demo-credit', cents: 500 }, finance);
    expect(restricted.statusCode, restricted.body).toBe(201);
    await db.run(`UPDATE rider_credits SET restrictions_json = '{"categoryIds":["fictional"]}'::jsonb WHERE id = $1`, [restricted.json().id]);
    const checkoutList = (await app.inject({ url: `/api/rider/events/${eventId}/demo-credits`, headers })).json() as { id: string }[];
    expect(checkoutList.map((c) => c.id)).toContain(thirdIssue.json().id);
    expect(checkoutList.map((c) => c.id)).not.toContain(restricted.json().id);
    expect(((await app.inject({ url: '/api/rider/demo-credits', headers })).json() as { id: string }[]).map((c) => c.id)).toContain(restricted.json().id);
    const lapsing = await hold('credit-hold-lapses', eventId, config, thirdIssue.json().id, 'CR-M35-34');
    expect(lapsing.statusCode, lapsing.body).toBe(201);
    expect(lapsing.json().creditAllocation).toMatchObject({ reservedCents: 1000, reservedUntil: lapsing.json().holdExpiresAt });
    now = new Date(now.getTime() + 11 * 60_000);
    const lapsed = await app.inject({ url: `/api/orders/${lapsing.json().id}`, headers });
    expect(lapsed.json()).toMatchObject({ creditCheckoutEnded: true });
    expect(lapsed.json()).not.toHaveProperty('creditAllocation');
    const lapsedPayment = await app.inject({
      method: 'POST', url: `/api/orders/${lapsing.json().id}/payment`, headers,
      payload: { attemptId: 'pay-after-credit-lapse', outcome: 'success' },
    });
    expect(lapsedPayment.statusCode).toBe(409);

    now = new Date('2027-03-01T20:00:00Z');
    const returnCredit = (requestId: string, caller = finance) => app.inject({
      method: 'POST', url: `/api/events/${eventIds[winner]}/demo-credit-returns`, headers: caller,
      payload: { entryId, requestId },
    });
    expect((await returnCredit('restore-one')).statusCode).toBe(404);
    const withdrawn = await app.inject({
      method: 'POST', url: `/api/order-entries/${entryId}/withdraw`, payload: { reason: 'Fictional credit withdrawal' },
    });
    expect(withdrawn.statusCode, withdrawn.body).toBe(200);
    expect((await returnCredit('restore-one', headers)).statusCode).toBe(404);
    // An earlier partial restoration leaves the rest for the full return to recover.
    const financeAccount = await db.get<{ id: string }>("SELECT id FROM accounts WHERE lower(email) = 'fictional-finance@example.test'");
    await restoreDemoCredit(db, { creditId, entryId, requestId: 'restore-partial', cents: 2000, actorAccountId: financeAccount!.id }, now);
    const restored = await Promise.all([returnCredit('restore-one'), returnCredit('restore-one')]);
    expect(restored.map((row) => row.statusCode).sort()).toEqual([200, 201]);
    for (const row of restored) expect(row.json()).toMatchObject({ restoredCents: 3000 });
    expect((await returnCredit('restore-too-much')).statusCode).toBe(409);
    // The storage helper itself still refuses any amount above what remains redeemed.
    await expect(restoreDemoCredit(db, { creditId, entryId, requestId: 'restore-over-cap', cents: 1, actorAccountId: financeAccount!.id }, now))
      .rejects.toMatchObject({ status: 422 });
    expect(await db.get('SELECT expires_at FROM rider_credits WHERE id = $1', [creditId]))
      .toEqual({ expires_at: '2027-03-01T19:00:00.000Z' });
    const afterExpiry = await hold('after-original-credit-expiry', eventId, config, creditId, 'CR-M35-34');
    expect(afterExpiry.statusCode, afterExpiry.body).toBe(422);
    expect(afterExpiry.json().error).toBe('This credit has expired.');
    const balance = await app.inject({ url: '/api/rider/demo-credits', headers });
    expect(balance.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: creditId, issuedCents: 5000, availableCents: 0, expired: true })]));
  } finally {
    await db.close();
  }
});
