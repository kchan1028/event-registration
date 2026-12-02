import { expect, it } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

it('issues one fictional credit to a confirmed self-registering rider and refuses other callers', async () => {
  const { app } = await testApp({ now: () => new Date('2027-03-01T18:00:00Z') });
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
  const order = await app.inject({
    method: 'POST', url: `/api/rider/events/${eventId}/orders`, headers,
    payload: {
      clientRequestId: 'fictional-credit-order', selfRegistrationConfirmed: true,
      categoryIds: [config.categories.find((category) => category.timingCode === 'RR-M35-34')!.id], rider: person,
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  expect(order.statusCode, order.body).toBe(201);
  const orderId = order.json().id;
  const payload = { requestId: 'issue-demo-a', recipientOrderId: orderId, cents: 5000, expiresAt: '2027-10-01T00:00:00Z', reason: 'Fictional club credit' };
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
  expect(concurrent[0].json()).toMatchObject({ issuedCents: 5000, expiresAt: '2027-10-01T00:00:00.000Z' });
  expect(concurrent[0].json()).not.toHaveProperty('riderAccountId');
  expect((await issue({ ...payload, cents: 6000 }, finance)).statusCode).toBe(409);
  const visible = await app.inject({ url: '/api/rider/demo-credits', headers });
  expect(visible.statusCode).toBe(200);
  expect(visible.headers['cache-control']).toBe('no-store');
  expect(visible.json()).toEqual([expect.objectContaining({ id: concurrent[0].json().id, issuedCents: 5000, expired: false })]);
  expect(visible.json()[0]).not.toHaveProperty('reason');
  expect((await app.inject({ url: '/api/rider/demo-credits', headers: finance })).json()).toEqual([]);
});
