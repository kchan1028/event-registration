import { expect, it } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import { publishReviewed } from './support/publish';
import { creditDeferralExpiry } from '../src/server/creditDeferral';

it('defers a cash-paid entry as 12-month credit after the rider acknowledges it and staff approve once', async () => {
  const now = new Date('2027-03-01T18:00:00Z');
  const databaseUrl = await testDatabaseUrl();
  const { app } = await testApp({ databaseUrl, now: () => now });
  const demo = await app.inject({ method: 'POST', url: '/api/demo' });
  const { eventId } = demo.json<{ eventId: string }>();
  const event = `/api/events/${eventId}`;
  const { config, revision } = (await app.inject({ url: event })).json<{ config: EventConfig; revision: number }>();
  config.registration.directDeferralsEnabled = true;
  config.registration.refundRules = REFUND_TEMPLATES.tiered.rules;
  expect((await app.inject({ method: 'PUT', url: `${event}/config`, payload: { config, revision } })).statusCode).toBe(200);
  expect((await publishReviewed(app, event, { acknowledgeWarnings: true })).statusCode).toBe(200);
  const headers = as('credit-deferral-rider@example.test');
  const other = as('credit-deferral-other@example.test');
  const rider = {
    firstName: 'Fictional', lastName: 'Rider', email: 'credit-deferral-rider@example.test', team: '', racingAge: 40,
    licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
    emergencyContact: { name: 'Fictional Contact', phone: '555-555-0182' },
  };
  const buy = async (key: string, timingCode: string) => {
    const held = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, headers, payload: {
      clientRequestId: key, selfRegistrationConfirmed: true, rider,
      categoryIds: [config.categories.find((category) => category.timingCode === timingCode)!.id],
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    } });
    expect(held.statusCode, held.body).toBe(201);
    const paid = await app.inject({ method: 'POST', url: `/api/orders/${held.json().id}/payment`, headers, payload: { attemptId: `pay-${key}`, outcome: 'success' } });
    expect(paid.statusCode, paid.body).toBe(200);
    return paid.json() as { id: string; totalCents: number; entries: { id: string }[] };
  };
  const order = await buy('credit-deferral-order', 'RR-M35-34');
  const entryId = order.entries[0].id;
  const requestUrl = `/api/rider/order-entries/${entryId}/demo-credit-deferral-requests`;
  const ask = (payload: object, caller = headers) => app.inject({ method: 'POST', url: requestUrl, headers: caller, payload });

  // The rider must tick the credit-only acknowledgement, and the amount must match.
  expect((await ask({ expectedEntryCents: order.totalCents })).statusCode).toBe(400);
  expect((await ask({ expectedEntryCents: order.totalCents, acknowledgeCreditOnly: false })).statusCode).toBe(400);
  expect((await ask({ expectedEntryCents: order.totalCents + 1, acknowledgeCreditOnly: true })).statusCode).toBe(409);
  expect((await ask({ expectedEntryCents: order.totalCents, acknowledgeCreditOnly: true }, other)).statusCode).toBe(404);
  const requested = await ask({ expectedEntryCents: order.totalCents, acknowledgeCreditOnly: true });
  expect(requested.statusCode, requested.body).toBe(201);
  expect((await ask({ expectedEntryCents: order.totalCents, acknowledgeCreditOnly: true })).statusCode).toBe(409);
  const requestId = requested.json().id as string;
  expect((await app.inject({ url: requestUrl, headers })).json()).toMatchObject({ status: 'requested', entryCents: order.totalCents, creditId: null });
  expect((await app.inject({ url: `${event}/demo-credit-deferral-requests` })).json()).toEqual([expect.objectContaining({ id: requestId, sourceEntryId: entryId })]);

  // Staff approval issues one credit for the full entry charge, expiring 12 months later, and withdraws the entry.
  const approve = (caller?: Record<string, string>) => app.inject({ method: 'POST', url: `${event}/demo-credit-deferral-requests/${requestId}/approve`, headers: caller, payload: { confirmNoSuitablePlace: true } });
  // Staff must confirm no suitable later place exists before credit is issued.
  expect((await app.inject({ method: 'POST', url: `${event}/demo-credit-deferral-requests/${requestId}/approve` })).statusCode).toBe(400);
  expect((await approve(headers)).statusCode).toBe(404);
  const approvals = await Promise.all([approve(), approve()]);
  for (const result of approvals) expect(result.statusCode, result.body).toBe(200);
  expect(approvals[1].json()).toEqual(approvals[0].json());
  expect(approvals[0].json()).toMatchObject({ status: 'approved', issuedCents: order.totalCents, expiresAt: '2028-03-01T18:00:00.000Z' });
  const creditId = approvals[0].json().creditId as string;
  expect((await app.inject({ url: `/api/orders/${order.id}`, headers })).json().entries[0].status).toBe('withdrawn');
  expect((await app.inject({ url: '/api/rider/demo-credits', headers })).json())
    .toEqual([expect.objectContaining({ id: creditId, availableCents: order.totalCents, expiresAt: '2028-03-01T18:00:00.000Z' })]);
  expect((await app.inject({ url: requestUrl, headers })).json()).toMatchObject({ status: 'approved', creditId, creditExpiresAt: '2028-03-01T18:00:00.000Z' });
  expect((await app.inject({ url: `${event}/demo-credit-deferral-requests` })).json()).toEqual([]);

  // The deferred value is never refunded in cash too.
  const cash = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/refunds`, payload: {
    entryId, paymentRef: null, amountCents: 100, reason: 'Fictional cash attempt', clientRequestId: 'cash-after-credit-deferral',
  } });
  expect(cash.statusCode).toBe(409);

  // A declined request records the reason and cannot be approved afterwards.
  const second = await buy('credit-deferral-declined', 'CR-M35-34');
  const secondUrl = `/api/rider/order-entries/${second.entries[0].id}/demo-credit-deferral-requests`;
  const secondRequest = await app.inject({ method: 'POST', url: secondUrl, headers, payload: { expectedEntryCents: second.totalCents, acknowledgeCreditOnly: true } });
  expect(secondRequest.statusCode, secondRequest.body).toBe(201);
  const secondPath = `${event}/demo-credit-deferral-requests/${secondRequest.json().id}`;
  expect((await app.inject({ method: 'POST', url: `${secondPath}/decline`, payload: { reason: '\u{1F6B2}\u{1F6B2}' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: `${secondPath}/decline`, payload: { reason: 'Fictional\u0000reason' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: `${secondPath}/decline`, payload: { reason: 'Fictional later event is available' } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: `${secondPath}/approve`, payload: { confirmNoSuitablePlace: true } })).statusCode).toBe(409);
  expect((await app.inject({ url: secondUrl, headers })).json()).toMatchObject({ status: 'declined', creditId: null });
  expect((await app.inject({ url: `/api/orders/${second.id}`, headers })).json().entries[0].status).toBe('confirmed');
});

it('expires credit-based deferral credit twelve calendar months later, clamping February 29', () => {
  expect(creditDeferralExpiry(new Date('2028-02-29T18:00:00Z')).toISOString()).toBe('2029-02-28T18:00:00.000Z');
  expect(creditDeferralExpiry(new Date('2027-01-31T09:30:00Z')).toISOString()).toBe('2028-01-31T09:30:00.000Z');
  expect(creditDeferralExpiry(new Date('2027-03-01T18:00:00Z')).toISOString()).toBe('2028-03-01T18:00:00.000Z');
});
