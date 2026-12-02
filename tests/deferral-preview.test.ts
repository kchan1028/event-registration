import { expect, it } from 'vitest';
import { addDays } from '../src/shared/factory';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import type { EventConfig } from '../src/shared/schema';
import { openDb } from '../src/server/db';
import { as } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { publishReviewed } from './support/publish';

it('previews a later same-organization destination and leaves the original entry intact', async () => {
  const databaseUrl = await testDatabaseUrl();
  const { app } = await testApp({ databaseUrl, now: () => new Date('2027-03-01T18:00:00Z') });
  const loaded = await app.inject({ method: 'POST', url: '/api/demo' });
  const { eventId } = loaded.json<{ eventId: string }>();
  const eventUrl = `/api/events/${eventId}`;
  const initial = (await app.inject({ url: eventUrl })).json<{ config: EventConfig; revision: number }>();
  initial.config.registration.directDeferralsEnabled = true;
  initial.config.registration.refundRules = REFUND_TEMPLATES.credit_only.rules;
  initial.config.registration.refundPolicy = 'Original fictional purchase terms.';
  const sourceSave = await app.inject({ method: 'PUT', url: `${eventUrl}/config`, payload: initial });
  expect(sourceSave.statusCode, sourceSave.body).toBe(200);
  expect((await publishReviewed(app, eventUrl, { acknowledgeWarnings: true })).statusCode).toBe(200);
  const { config } = (await app.inject({ url: eventUrl })).json<{ config: EventConfig }>();
  const copy = await app.inject({ method: 'POST', url: `${eventUrl}/copy`, payload: { name: 'Fictional Future Event' } });
  expect(copy.statusCode, copy.body).toBe(201);
  const target = copy.json<{ id: string; config: EventConfig; revision: number }>();
  for (const day of target.config.days) day.date = addDays(day.date, 30);
  const category = (source: EventConfig) => source.categories.find((item) => item.timingCode === 'RR-M35-34')!;
  category(target.config).cap = 1;
  target.config.registration.refundRules = REFUND_TEMPLATES.tiered.rules;
  target.config.registration.refundPolicy = 'Destination fictional purchase terms.';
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
    samePrice: true, requiresStaffApproval: true, requiresNewWaiver: true, requiresLicenseReview: true, problems: [],
  });
  expect((await app.inject({ url: `${targetUrl}/orders` })).json()).toEqual([]);
  const requestInput = {
    ...input, expectedEntryCents: 5000,
    waiver: { version: target.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
  };
  const submit = (payload = requestInput, headers = rider) => app.inject({
    method: 'POST', url: `/api/rider/order-entries/${order.entries[0].id}/demo-deferral-requests`, headers, payload,
  });
  expect((await submit(requestInput, other)).statusCode).toBe(404);
  expect((await submit({ ...requestInput, expectedEntryCents: 5100 })).statusCode).toBe(409);
  expect((await submit({ ...requestInput, waiver: { ...requestInput.waiver, version: 'old' } })).statusCode).toBe(409);
  const simultaneous = await Promise.all([submit(), submit()]);
  expect(simultaneous.map((result) => result.statusCode).sort()).toEqual([201, 409]);
  const request = simultaneous.find((result) => result.statusCode === 201)!.json();
  expect(request.status).toBe('requested');
  const queue = `${eventUrl}/demo-deferral-requests`;
  expect((await app.inject({ url: queue, headers: other })).statusCode).toBe(404);
  const queued = (await app.inject({ url: queue })).json();
  expect(queued).toEqual([{ id: request.id, sourceEntryId: order.entries[0].id, destinationEventId: target.id,
    destinationCategoryId: input.categoryId, entryCents: 5000, requestedAt: expect.any(String) }]);
  expect((await app.inject({ url: `${targetUrl}/orders` })).json()).toEqual([]);
  const sourceRevision = (await app.inject({ url: eventUrl })).json<{ config: EventConfig; revision: number }>();
  sourceRevision.config.registration.refundRules = REFUND_TEMPLATES.full_until_deadline.rules;
  sourceRevision.config.registration.refundPolicy = 'Updated fictional terms for future purchases.';
  expect((await app.inject({ method: 'PUT', url: `${eventUrl}/config`, payload: sourceRevision })).statusCode).toBe(200);
  expect((await publishReviewed(app, eventUrl, { acknowledgeWarnings: true })).statusCode).toBe(200);
  const review = `${queue}/${request.id}`;
  expect((await app.inject({ url: review, headers: other })).statusCode).toBe(404);
  expect((await app.inject({ url: `${targetUrl}/demo-deferral-requests/${request.id}` })).statusCode).toBe(404);
  expect((await app.inject({ url: review })).json()).toMatchObject({
    destinationChecksPassed: true,
    sourcePaymentChecksPassed: true,
    problems: [],
    originalPurchaseRefundPolicy: {
      eventId, publishedVersion: 1, rules: REFUND_TEMPLATES.credit_only.rules,
      notes: 'Original fictional purchase terms.',
    },
  });
  const refund = await app.inject({
    method: 'POST', url: `/api/orders/${order.id}/refunds`,
    payload: { entryId: order.entries[0].id, paymentRef: null, amountCents: 100, reason: 'Fictional reconciliation test', clientRequestId: 'deferral-source-return' },
  });
  expect(refund.statusCode, refund.body).toBe(200);
  expect((await app.inject({ url: review })).json()).toMatchObject({
    destinationChecksPassed: true,
    sourcePaymentChecksPassed: false,
  });
  const targetHold = await reserve(target.id, target.config, other, 'deferral-other@example.test');
  expect(targetHold.statusCode, targetHold.body).toBe(201);
  expect((await app.inject({ url: review })).json()).toMatchObject({ destinationChecksPassed: false });
  expect((await preview()).json()).toMatchObject({ destinationAvailable: false });
  const revision = (await app.inject({ url: targetUrl })).json<{ config: EventConfig; revision: number }>();
  revision.config.event.name = 'Fictional Future Event Updated';
  category(revision.config).addendum = { title: 'New terms', text: 'Fictional addendum for a renewed request.' };
  expect((await app.inject({ method: 'PUT', url: `${targetUrl}/config`, payload: revision })).statusCode).toBe(200);
  expect((await publishReviewed(app, targetUrl, { acknowledgeWarnings: true, waiverChangeReason: 'Add current destination terms for the local rehearsal.' })).statusCode).toBe(200);
  expect((await app.inject({ url: review })).json()).toMatchObject({
    destinationChecksPassed: false,
    problems: expect.arrayContaining([
      'The destination was republished after the rider accepted it.',
      'This destination requires additional answers or terms. Direct deferral cannot collect them yet.',
    ]),
  });

  const decline = (reason: string, headers?: Record<string, string>) => app.inject({
    method: 'POST', url: `${review}/decline`, headers, payload: { reason },
  });
  expect((await decline('Destination full', other)).statusCode).toBe(404);
  const db = openDb(databaseUrl);
  try {
    const destination = targetHold.json<{ id: string; entries: { id: string }[] }>();
    await expect(db.run('UPDATE direct_deferral_requests SET approved_at = now() WHERE id = $1', [request.id]))
      .rejects.toMatchObject({ constraint: 'complete_deferral_approval' });
    await db.run(`
      UPDATE direct_deferral_requests SET approved_by = requested_by, approved_at = now(), destination_entry_id = $2
      WHERE id = $1
    `, [request.id, destination.entries[0].id]);
    expect((await decline('Destination full')).statusCode).toBe(409);
    expect((await app.inject({ url: queue })).json()).toEqual([]);
    for (const orderId of [order.id, destination.id]) {
      const blocked = await app.inject({
        method: 'POST', url: `/api/orders/${orderId}/refunds`,
        payload: { entryId: null, paymentRef: null, amountCents: 100, reason: 'Ordinary refund test', clientRequestId: 'ordinary-deferral-refund' },
      });
      expect(blocked.statusCode, blocked.body).toBe(409);
      expect(blocked.json().error).toContain('linked to an approved deferral');
    }
    await db.run(`
      UPDATE direct_deferral_requests SET approved_by = NULL, approved_at = NULL, destination_entry_id = NULL WHERE id = $1
    `, [request.id]);
  } finally {
    await db.close();
  }
  const decisions = await Promise.all([decline('Destination full'), decline('Destination full')]);
  for (const result of decisions) expect(result.json()).toEqual({ id: request.id, status: 'declined' });
  expect((await decline('Different explanation')).statusCode).toBe(409);
  expect((await app.inject({ url: queue })).json()).toEqual([]);
  expect((await app.inject({ url: review })).statusCode).toBe(404);
  const original = await app.inject({ url: `/api/orders/${order.id}`, headers: rider });
  expect(original.json()).toMatchObject({ status: 'confirmed', entries: [{ id: order.entries[0].id, status: 'confirmed' }] });
});
