import { expect, it } from 'vitest';
import { addDays } from '../src/shared/factory';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

it('previews a later same-organization destination and leaves the original entry intact', async () => {
  const { app } = await testApp({ now: () => new Date('2027-03-01T18:00:00Z') });
  const loaded = await app.inject({ method: 'POST', url: '/api/demo' });
  const { eventId } = loaded.json<{ eventId: string }>();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(app, eventUrl, { acknowledgeWarnings: true })).statusCode).toBe(200);
  const { config } = (await app.inject({ url: eventUrl })).json<{ config: EventConfig }>();
  const copy = await app.inject({ method: 'POST', url: `${eventUrl}/copy`, payload: { name: 'Fictional Future Event' } });
  expect(copy.statusCode, copy.body).toBe(201);
  const target = copy.json<{ id: string; config: EventConfig; revision: number }>();
  for (const day of target.config.days) day.date = addDays(day.date, 30);
  const category = (source: EventConfig) => source.categories.find((item) => item.timingCode === 'RR-M35-34')!;
  category(target.config).cap = 1;
  const targetUrl = `/api/events/${target.id}`;
  const saved = await app.inject({ method: 'PUT', url: `${targetUrl}/config`, payload: { config: target.config, revision: target.revision } });
  expect(saved.statusCode, saved.body).toBe(200);
  expect((await publishReviewed(app, targetUrl, { acknowledgeWarnings: true, acknowledgeCopiedReview: true })).statusCode).toBe(200);

  const rider = as('deferral-rider@example.test');
  const other = as('deferral-other@example.test');
  const reserve = (id: string, draft: EventConfig, headers: Record<string, string>, email: string) => app.inject({
    method: 'POST', url: `/api/rider/events/${id}/orders`, headers,
    payload: {
      clientRequestId: `deferral-example-${id}`, selfRegistrationConfirmed: true, categoryIds: [category(draft).id],
      rider: {
        firstName: 'Fictional', lastName: 'Rider', email, team: '', racingAge: 40,
        licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
        collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0180' },
      },
      waiver: { version: draft.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  const held = await reserve(eventId, config, rider, 'deferral-rider@example.test');
  expect(held.statusCode, held.body).toBe(201);
  const order = held.json<{ id: string; entries: { id: string }[] }>();
  const paid = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/payment`, headers: rider, payload: { attemptId: 'deferral-source-payment', outcome: 'success' } });
  expect(paid.statusCode, paid.body).toBe(200);
  const input = { eventId: target.id, categoryId: category(target.config).id, racingAge: 40 };
  const preview = (payload = input, headers = rider) => app.inject({
    method: 'POST', url: `/api/rider/order-entries/${order.entries[0].id}/demo-deferral-preview`, headers, payload,
  });
  expect((await preview(input, other)).statusCode).toBe(404);
  expect((await preview({ ...input, eventId })).statusCode).toBe(422);
  const outside = await app.inject({ method: 'POST', url: '/api/organizations', payload: { name: 'Fictional Outside Club' } });
  expect(outside.statusCode).toBe(201);
  const outsideEvent = await app.inject({
    method: 'POST', url: `/api/organizations/${outside.json().id}/events`,
    payload: { name: 'Fictional Outside Event', template: 'road_race', startDate: '2027-06-01', timeZone: 'America/Los_Angeles' },
  });
  expect(outsideEvent.statusCode).toBe(201);
  expect((await preview({ ...input, eventId: outsideEvent.json().id })).statusCode).toBe(404);
  expect((await preview({ ...input, racingAge: 25 })).json()).toMatchObject({ destinationAvailable: false });
  const available = await preview(input);
  expect(available.statusCode, available.body).toBe(200);
  expect(available.json()).toMatchObject({
    sourceEntryCents: 5000, destinationQuoteCents: 5000, destinationAvailable: true,
    requiresNewWaiver: true, requiresLicenseReview: true, problems: [],
  });
  expect((await app.inject({ url: `${targetUrl}/orders` })).json()).toEqual([]);
  const targetHold = await reserve(target.id, target.config, other, 'deferral-other@example.test');
  expect(targetHold.statusCode, targetHold.body).toBe(201);
  expect((await preview()).json()).toMatchObject({ destinationAvailable: false });
  const original = await app.inject({ url: `/api/orders/${order.id}`, headers: rider });
  expect(original.json()).toMatchObject({ status: 'confirmed', entries: [{ id: order.entries[0].id, status: 'confirmed' }] });
});
