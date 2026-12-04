import { expect, it } from 'vitest';
import { addDays } from '../src/shared/factory';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import type { EventConfig } from '../src/shared/schema';
import { openDb } from '../src/server/db';
import { as } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { publishReviewed } from './support/publish';

async function preparedDeferral(refundRules = REFUND_TEMPLATES.credit_only.rules) {
  let current = new Date('2027-03-01T18:00:00Z');
  const databaseUrl = await testDatabaseUrl();
  const { app } = await testApp({ databaseUrl, now: () => current });
  const loaded = await app.inject({ method: 'POST', url: '/api/demo' });
  const { eventId } = loaded.json<{ eventId: string }>();
  const eventUrl = `/api/events/${eventId}`;
  const initial = (await app.inject({ url: eventUrl })).json<{ config: EventConfig; revision: number }>();
  initial.config.registration.directDeferralsEnabled = true;
  initial.config.registration.refundRules = refundRules;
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
  const raceId = category(config).raceId;
  const dayId = config.races.find((race) => race.id === raceId)!.dayId;
  const originalDate = config.days.find((day) => day.id === dayId)!.date;
  const setDate = (date: string) => { current = new Date(`${date}T18:00:00Z`); };
  return { originalDate, setDate, app, databaseUrl, eventId, eventUrl, target, targetUrl, category, reserve, rider, other, order, input, preview };
}

it('previews a later same-organization destination and leaves the original entry intact', async () => {
  const { app, databaseUrl, eventId, eventUrl, target, targetUrl, category, reserve, rider, other, order, input, preview } = await preparedDeferral();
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
  const riderStatus = `/api/rider/order-entries/${order.entries[0].id}/demo-deferral-requests`;
  expect((await app.inject({ url: riderStatus, headers: other })).statusCode).toBe(404);
  const pending = await app.inject({ url: riderStatus, headers: rider });
  expect(pending.headers['cache-control']).toBe('no-store');
  expect(pending.json()).toEqual({
    id: request.id, status: 'requested', requestedAt: '2027-03-01T18:00:00.000Z', decisionAt: null,
    destinationEventId: target.id, destinationCategoryId: input.categoryId, destinationOrderId: null,
  });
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
    approvalRestrictions: ['This local approval needs an original cash refund policy.'],
    originalPurchaseRefundPolicy: {
      eventId, publishedVersion: 1, rules: REFUND_TEMPLATES.credit_only.rules,
      notes: 'Original fictional purchase terms.',
    },
  });
  const needsCreditSupport = await app.inject({ method: 'POST', url: `${review}/approve` });
  expect(needsCreditSupport.statusCode).toBe(409);
  expect(needsCreditSupport.json().error).toContain('original cash refund policy');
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
  expect((await app.inject({ url: riderStatus, headers: rider })).json()).toEqual({
    ...pending.json(), status: 'declined', decisionAt: '2027-03-01T18:00:00.000Z',
  });
  const original = await app.inject({ url: `/api/orders/${order.id}`, headers: rider });
  expect(original.json()).toMatchObject({ status: 'confirmed', entries: [{ id: order.entries[0].id, status: 'confirmed' }] });
});

it('moves a confirmed entry atomically when staff approve and records the original purchase only once', async () => {
  const { app, databaseUrl, eventUrl, target, targetUrl, rider, other, order, input } = await preparedDeferral(REFUND_TEMPLATES.tiered.rules);
  const submitted = await app.inject({
    method: 'POST', url: `/api/rider/order-entries/${order.entries[0].id}/demo-deferral-requests`, headers: rider,
    payload: { ...input, expectedEntryCents: 5000, waiver: {
      version: target.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider',
    } },
  });
  expect(submitted.statusCode, submitted.body).toBe(201);
  const request = submitted.json();
  const path = `${eventUrl}/demo-deferral-requests/${request.id}`;
  const approve = (headers?: Record<string, string>) => app.inject({ method: 'POST', url: `${path}/approve`, headers });
  expect((await approve(other)).statusCode).toBe(404);
  const transactionCheck = openDb(databaseUrl);
  try {
    await transactionCheck.run(`
      CREATE FUNCTION reject_test_deferral() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Simulated audit write failure';
      END;
      $$;
      CREATE TRIGGER reject_test_deferral BEFORE UPDATE ON direct_deferral_requests
        FOR EACH ROW EXECUTE FUNCTION reject_test_deferral();
    `);
    expect((await approve()).statusCode).toBe(500);
    expect((await app.inject({ url: `${targetUrl}/orders` })).json()).toEqual([]);
    expect((await app.inject({ url: `/api/orders/${order.id}`, headers: rider })).json()).toMatchObject({
      entries: [{ status: 'confirmed' }],
    });
    await transactionCheck.run('DROP TRIGGER reject_test_deferral ON direct_deferral_requests');
  } finally {
    await transactionCheck.close();
  }
  const approvals = await Promise.all([approve(), approve()]);
  for (const result of approvals) expect(result.statusCode, result.body).toBe(200);
  const approved = approvals[0].json();
  expect(approved).toMatchObject({ id: request.id, status: 'approved' });
  expect(approvals[1].json()).toEqual(approved);
  expect((await app.inject({ url: `/api/orders/${order.id}`, headers: rider })).json()).toMatchObject({
    totalCents: 5000, entries: [{ status: 'withdrawn' }],
  });
  const destination = (await app.inject({ url: `${targetUrl}/orders` })).json();
  expect(destination).toHaveLength(1);
  expect(destination[0]).toMatchObject({
    status: 'confirmed', totalCents: 0, checkInCode: expect.any(String),
    waiverEvidence: { acceptedAt: '2027-03-01T18:00:00.000Z' },
    entries: [{ id: approved.destinationEntryId, status: 'confirmed', licenseReviewed: false }],
  });
  expect((await app.inject({ url: `${eventUrl}/demo-deferral-requests` })).json()).toEqual([]);
  const riderStatus = await app.inject({ url: `/api/rider/order-entries/${order.entries[0].id}/demo-deferral-requests`, headers: rider });
  expect(riderStatus.json()).toEqual({
    id: request.id, status: 'approved', requestedAt: '2027-03-01T18:00:00.000Z', decisionAt: '2027-03-01T18:00:00.000Z',
    destinationEventId: target.id, destinationCategoryId: input.categoryId, destinationOrderId: destination[0].id,
  });
  expect((await app.inject({ url: `${eventUrl}/summary` })).json()).toMatchObject({ money: { receivedCents: 5000 } });
  expect((await app.inject({ url: `${targetUrl}/summary` })).json()).toMatchObject({ money: { receivedCents: 0 } });
  // A deferred place is settled through its linked orders, so it cannot be handed to another rider.
  const targetNow = (await app.inject({ url: targetUrl })).json<{ config: EventConfig; revision: number }>();
  targetNow.config.registration.riderTransfersEnabled = true;
  expect((await app.inject({ method: 'PUT', url: `${targetUrl}/config`, payload: { config: targetNow.config, revision: targetNow.revision } })).statusCode).toBe(200);
  expect((await publishReviewed(app, targetUrl, { acknowledgeWarnings: true, acknowledgeImpact: true })).statusCode).toBe(200);
  const transfer = await app.inject({ method: 'POST', url: `/api/rider/orders/${destination[0].id}/transfer`, headers: rider, payload: { recipientEmail: 'next.rider@example.test', acknowledgeHandover: true } });
  expect(transfer.statusCode).toBe(409);
  expect(transfer.json().error).toContain('part of a deferral');
  const latePayment = await app.inject({
    method: 'POST', url: `/api/orders/${destination[0].id}/payment`, headers: rider,
    payload: { attemptId: 'fictional-destination-payment', outcome: 'success' },
  });
  expect(latePayment.statusCode).toBe(409);
  const sourcePayment = await app.inject({
    method: 'POST', url: `/api/orders/${order.id}/payment`, headers: rider,
    payload: { attemptId: 'fictional-second-source-payment', outcome: 'success' },
  });
  expect(sourcePayment.statusCode).toBe(409);
  const riderWithdrawal = await app.inject({ url: `/api/rider/order-entries/${approved.destinationEntryId}/withdrawal`, headers: rider });
  expect(riderWithdrawal.statusCode).toBe(409);
  expect(riderWithdrawal.json().error).toContain('original refund terms');
  const otherCategory = target.config.categories.find((c: { id: string }) => c.id !== input.categoryId)!;
  const staffTransfer = await app.inject({ method: 'POST', url: `/api/order-entries/${approved.destinationEntryId}/transfer`,
    payload: { toCategoryId: otherCategory.id, reason: 'Fictional staff category change' } });
  expect(staffTransfer.statusCode).toBe(409);
  expect(staffTransfer.json().error).toContain('linked deferral');
  const db = openDb(databaseUrl);
  try {
    expect(await db.get('SELECT 1 FROM payment_attempts WHERE order_id = $1', [destination[0].id])).toBeUndefined();
    expect(await db.all('SELECT kind FROM email_messages WHERE order_id = $1', [destination[0].id])).toEqual([{ kind: 'registration_confirmation' }]);
  } finally {
    await db.close();
  }
});

it.each([[-10, 2500], [-3, 0]])('uses the original refund deadline for withdrawal %i days from the original race', async (offset, amountCents) => {
  const { app, eventUrl, originalDate, setDate, target, rider, other, order, input } = await preparedDeferral(REFUND_TEMPLATES.tiered.rules);
  const submitted = await app.inject({
    method: 'POST', url: `/api/rider/order-entries/${order.entries[0].id}/demo-deferral-requests`, headers: rider,
    payload: { ...input, expectedEntryCents: 5000, waiver: {
      version: target.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider',
    } },
  });
  expect(submitted.statusCode, submitted.body).toBe(201);
  const path = `${eventUrl}/demo-deferral-requests/${submitted.json().id}`;
  const approval = await app.inject({ method: 'POST', url: `${path}/approve` });
  expect(approval.statusCode, approval.body).toBe(200);
  const refund = (headers?: Record<string, string>) => app.inject({ method: 'POST', url: `${path}/refund`, headers });
  expect((await refund(other)).statusCode).toBe(404);
  expect((await refund()).statusCode).toBe(409);
  setDate(addDays(originalDate, offset));
  const withdrawal = await app.inject({ method: 'POST', url: `/api/order-entries/${approval.json().destinationEntryId}/withdraw`,
    payload: { reason: 'Fictional destination withdrawal' } });
  expect(withdrawal.statusCode, withdrawal.body).toBe(200);
  // Processing after the cutoff must still honor the withdrawal timestamp.
  setDate(addDays(originalDate, 1));
  const results = await Promise.all([refund(), refund()]);
  for (const result of results) expect(result.statusCode, result.body).toBe(200);
  expect(results[1].json()).toEqual(results[0].json());
  const recorded = (await app.inject({ url: `/api/orders/${order.id}/refunds` })).json().refunds;
  if (amountCents === 0) {
    expect(results[0].json()).toEqual({ refundId: null });
    expect(recorded).toEqual([]);
  } else {
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ id: results[0].json().refundId, entryId: order.entries[0].id, amountCents, status: 'succeeded' });
  }
});

async function approvedAfterCutoff() {
  const prepared = await preparedDeferral(REFUND_TEMPLATES.tiered.rules);
  const { app, eventUrl, originalDate, setDate, target, rider, order, input } = prepared;
  const submitted = await app.inject({
    method: 'POST', url: `/api/rider/order-entries/${order.entries[0].id}/demo-deferral-requests`, headers: rider,
    payload: { ...input, expectedEntryCents: 5000, waiver: {
      version: target.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider',
    } },
  });
  expect(submitted.statusCode, submitted.body).toBe(201);
  const path = `${eventUrl}/demo-deferral-requests/${submitted.json().id}`;
  const approval = await app.inject({ method: 'POST', url: `${path}/approve` });
  expect(approval.statusCode, approval.body).toBe(200);
  setDate(addDays(originalDate, -3));
  const withdrawal = await app.inject({ method: 'POST', url: `/api/order-entries/${approval.json().destinationEntryId}/withdraw`,
    payload: { reason: 'Fictional destination withdrawal' } });
  expect(withdrawal.statusCode, withdrawal.body).toBe(200);
  const refund = (reason: string) => app.inject({ method: 'POST', url: `${path}/refund`, payload: { reason } });
  const cancelDestination = async () => {
    const preview = await app.inject({ method: 'POST', url: `${prepared.targetUrl}/cancellation-confirmation-preview`, payload: { scope: 'event' } });
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = await app.inject({ method: 'POST', url: `${prepared.targetUrl}/cancellation-confirmations`, payload: {
      clientRequestId: 'fictional-destination-cancellation', selection: preview.json().preview.selection,
      previewFingerprint: preview.json().fingerprint, reason: 'Fictional destination cancelled', acknowledgePlanOnly: true,
    } });
    expect(plan.statusCode, plan.body).toBe(200);
    const executed = await app.inject({ method: 'POST', url: `${prepared.targetUrl}/cancellation-executions`, payload: {
      confirmationId: plan.json().id, clientRequestId: 'fictional-destination-execution', acknowledgeSimulatedCancellation: true,
    } });
    expect(executed.statusCode, executed.body).toBe(200);
  };
  return { ...prepared, path, refund, cancelDestination };
}

it('applies the original organizer-cancellation terms only after a recorded destination cancellation', async () => {
  const { app, order, path, refund, cancelDestination } = await approvedAfterCutoff();
  expect((await refund('goodwill')).statusCode).toBe(400);
  const uncancelled = await refund('organizer_cancellation');
  expect(uncancelled.statusCode).toBe(409);
  expect(uncancelled.json().error).toContain('recorded cancellation');
  await cancelDestination();
  const unspecified = await app.inject({ method: 'POST', url: `${path}/refund` });
  expect(unspecified.statusCode).toBe(409);
  expect(unspecified.json().error).toContain('Choose withdrawal or organizer-cancellation terms');
  const cancelled = await refund('organizer_cancellation');
  expect(cancelled.statusCode, cancelled.body).toBe(200);
  expect((await refund('organizer_cancellation')).json()).toEqual(cancelled.json());
  expect((await refund('withdrawal')).statusCode).toBe(409);
  const recorded = (await app.inject({ url: `/api/orders/${order.id}/refunds` })).json().refunds;
  expect(recorded).toEqual([expect.objectContaining({ id: cancelled.json().refundId, entryId: order.entries[0].id, amountCents: 5000, status: 'succeeded' })]);
});

it('keeps a zero-dollar withdrawal settlement when cancellation terms are requested later', async () => {
  const { app, order, path, refund, cancelDestination } = await approvedAfterCutoff();
  const settled = await refund('withdrawal');
  expect(settled.statusCode, settled.body).toBe(200);
  expect(settled.json()).toEqual({ refundId: null });
  await cancelDestination();
  expect((await refund('organizer_cancellation')).statusCode).toBe(409);
  expect((await app.inject({ method: 'POST', url: `${path}/refund` })).statusCode).toBe(409);
  expect((await refund('withdrawal')).json()).toEqual({ refundId: null });
  expect((await app.inject({ url: `/api/orders/${order.id}/refunds` })).json().refunds).toEqual([]);
});

it('refuses approval while the rider has an open withdrawal request for the original entry', async () => {
  const { app, eventUrl, target, rider, order, input } = await preparedDeferral(REFUND_TEMPLATES.tiered.rules);
  const entryId = order.entries[0].id;
  const submitted = await app.inject({
    method: 'POST', url: `/api/rider/order-entries/${entryId}/demo-deferral-requests`, headers: rider,
    payload: { ...input, expectedEntryCents: 5000, waiver: {
      version: target.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider',
    } },
  });
  expect(submitted.statusCode, submitted.body).toBe(201);
  const shown = (await app.inject({ url: `/api/rider/order-entries/${entryId}/withdrawal`, headers: rider })).json().preview;
  const withdrawal = await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, headers: rider, payload: {
    clientRequestId: 'fictional-open-withdrawal', reason: 'Fictional change of plans', expectedCategoryId: shown.categoryId,
    expectedReturnAs: shown.entitlement?.returnAs ?? null, expectedAmountCents: shown.entitlement?.amountCents ?? null,
  } });
  expect(withdrawal.statusCode, withdrawal.body).toBe(201);
  const path = `${eventUrl}/demo-deferral-requests/${submitted.json().id}`;
  const restriction = 'The rider has an open withdrawal or transfer request for the original entry. Resolve it first.';
  expect((await app.inject({ url: path })).json()).toMatchObject({ approvalRestrictions: [restriction] });
  const approval = await app.inject({ method: 'POST', url: `${path}/approve` });
  expect(approval.statusCode).toBe(409);
  expect(approval.json().error).toBe(restriction);
});
