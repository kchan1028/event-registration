// @covers src/server/deferralPreview.ts
// @covers src/server/orders.ts
// @covers src/server/withdrawalRequests.ts
// @covers src/server/creditReservations.ts
// @covers src/server/simulatedPaymentEvidence.ts
// @covers src/server/app.ts
// @covers src/server/db.ts
// @covers src/shared/schema.ts
// @covers src/server/deferralSettlement.ts
// @covers src/server/refunds.ts
// @covers src/server/cancellationClosure.ts
// @covers src/server/cancellationFinancialPreflight.ts
// @covers src/server/checkin.ts
// @covers src/shared/checkin.ts
import type { APIRequestContext } from '@playwright/test';
import pg from 'pg';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';
import { expectedRiderOf } from './support/license';

const FULL_CATEGORY = 'This category is full. There is no online waitlist for this category. Choose another category.';

test('a fictional rider previews a later demo destination without moving the original entry', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  test.setTimeout(90_000);
  const riderEmail = 'deferral-rider@example.test';
  const otherEmail = 'deferral-other@example.test';
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const other = { Authorization: `Bearer test:${otherEmail}` };
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId, organizationId } = await demo.json();
  const eventUrl = `/api/events/${eventId}`;
  const sourceDraft = await (await page.request.get(eventUrl)).json();
  sourceDraft.config.registration.directDeferralsEnabled = true;
  expect((await page.request.put(`${eventUrl}/config`, {
    data: { config: sourceDraft.config, revision: sourceDraft.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const sourceLive = await (await page.request.get(`/api/public/events/${eventId}`)).json();
  const sourceConfig = sourceLive.config as EventConfig;
  const sourceCategory = category(sourceConfig, 'RR-M35-34');
  const today = sourceLive.today as string;
  const sourceFirst = sourceConfig.days.map((day) => day.date).sort()[0];
  const laterFirst = addDays(sourceFirst > today ? sourceFirst : today, 30);
  const laterShift = (Date.parse(laterFirst) - Date.parse(sourceFirst)) / 86_400_000;

  const later = await publishCopy(page, eventUrl, 'Fictional Later Destination', (config) => {
    shiftDays(config, laterShift);
    category(config, 'RR-M35-34').cap = 1;
  });
  const sameDates = await publishCopy(page, eventUrl, 'Fictional Same-Day Destination', () => {});
  const real = await publishCopy(page, eventUrl, 'Fictional Non-Demo Destination', (config) => {
    shiftDays(config, laterShift);
    config.event.isDemo = false;
  });
  const draft = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Fictional Unpublished Destination', template: 'road_race', startDate: laterFirst, timeZone: sourceConfig.event.timeZone },
  });
  expect(draft.status()).toBe(201);
  const outsideOrg = await page.request.post('/api/organizations', { data: { name: 'Fictional Outside Club' } });
  expect(outsideOrg.status()).toBe(201);
  const outside = await page.request.post(`/api/organizations/${(await outsideOrg.json()).id}/events`, {
    data: { name: 'Fictional Outside Event', template: 'road_race', startDate: laterFirst, timeZone: sourceConfig.event.timeZone },
  });
  expect(outside.status()).toBe(201);

  const paid = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'source', true);
  const unpaid = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'unpaid', false, true, 'RR-D23');
  const staffPlaced = await place(page.request, eventId, sourceConfig, rider, 'staff-placed@example.test', 'staff-placed', true, false);
  const laterCategory = category(later.config, 'RR-M35-34');
  const outsideId = (await outside.json()).id as string;
  const draftId = (await draft.json()).id as string;
  const input = { eventId: later.id, categoryId: laterCategory.id, racingAge: 40 };
  // Omit headers to use the fixture session: the organization owner.
  const preview = (payload: object = input, headers?: Record<string, string>) => page.request.post(
    `/api/rider/order-entries/${paid.entryId}/demo-deferral-preview`,
    { data: payload, ...(headers ? { headers } : {}) },
  );

  const stranger = await preview(input, other);
  expect(stranger.status()).toBe(404);
  expect((await stranger.json()).error).toBe('Entry not found.');
  const organizer = await preview();
  expect(organizer.status()).toBe(403);
  expect((await organizer.json()).error).toBe('Only the rider or a current authorized guardian can do this.');
  const anonymousContext = await browser.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    const anonymous = await anonymousContext.request.post(`/api/rider/order-entries/${paid.entryId}/demo-deferral-preview`, { data: input });
    expect(anonymous.status()).toBe(401);
    expect((await anonymous.json()).error).toBe('Sign in to continue.');
  } finally {
    await anonymousContext.close();
  }

  const available = await preview(input, rider);
  const availableText = await available.text();
  expect(available.status(), availableText).toBe(200);
  expect(available.headers()['cache-control']).toBe('no-store');
  const body = JSON.parse(availableText);
  const laterLive = await (await page.request.get(`/api/public/events/${later.id}`)).json();
  expect(body).toEqual({
    sourceEntryCents: centsOn(sourceCategory, today, raceDate(sourceConfig, sourceCategory.id)),
    destination: {
      eventId: later.id,
      categoryId: laterCategory.id,
      categoryName: laterCategory.name,
      date: raceDate(later.config, laterCategory.id),
    },
    destinationQuoteCents: centsOn(category(laterLive.config, 'RR-M35-34'), laterLive.today, raceDate(laterLive.config, laterCategory.id)),
    samePrice: true,
    requiresStaffApproval: true,
    destinationAvailable: true,
    problems: [],
    requiresNewWaiver: true,
    requiresGuardian: false,
    requiresLicenseReview: true,
  });
  for (const secret of [riderEmail, '555-555-0180', 'SAMPLE WAIVER', 'Fictional Contact', 'Fictional Rider']) {
    expect(availableText).not.toContain(secret);
  }
  expect(await (await page.request.get(`/api/events/${later.id}/orders`)).json()).toEqual([]);

  const young = await (await preview({ ...input, racingAge: 25 }, rider)).json();
  expect(young.destinationAvailable).toBe(false);
  expect(young.requiresGuardian).toBe(false);
  expect(young.problems).toEqual([`You are not eligible for ${laterCategory.name}: racing age 25 is under 35.`]);
  const minor = await (await preview({ ...input, racingAge: 16 }, rider)).json();
  expect(minor.requiresGuardian).toBe(true);
  expect(minor.destinationAvailable).toBe(false);
  expect(minor.problems).toEqual([`You are not eligible for ${laterCategory.name}: racing age 16 is under 35.`]);

  const sameEvent = await preview({ ...input, eventId }, rider);
  expect(sameEvent.status()).toBe(422);
  expect((await sameEvent.json()).error).toBe('Choose a separate future event.');
  const sameDay = await preview({ ...input, eventId: sameDates.id, categoryId: category(sameDates.config, 'RR-M35-34').id }, rider);
  expect(sameDay.status()).toBe(422);
  expect((await sameDay.json()).error).toBe('The destination race must be in the future and after the original race day.');
  const outsidePreview = await preview({ ...input, eventId: outsideId }, rider);
  expect(outsidePreview.status()).toBe(404);
  expect((await outsidePreview.json()).error).toBe('Destination not found.');
  const realPreview = await preview({ ...input, eventId: real.id, categoryId: category(real.config, 'RR-M35-34').id }, rider);
  expect(realPreview.status()).toBe(404);
  expect((await realPreview.json()).error).toBe('Destination not found.');
  const unpublished = await preview({ ...input, eventId: draftId }, rider);
  expect(unpublished.status()).toBe(409);
  expect((await unpublished.json()).error).toBe('Registration is not open: this event has no published version yet.');
  const missingCategory = await preview({ ...input, categoryId: sourceCategory.id }, rider);
  expect(missingCategory.status()).toBe(404);
  expect((await missingCategory.json()).error).toBe('Destination category not found.');
  expect((await preview({ ...input, note: 'not a field' }, rider)).status()).toBe(400);
  expect((await (await preview({ ...input, racingAge: 0 }, rider)).json()).error).toBe('Some fields are not valid.');
  expect((await preview({ eventId: later.id, categoryId: laterCategory.id }, rider)).status()).toBe(400);

  expect((await (await previewOf(page.request, unpaid.entryId, input, rider)).json()).error).toBe('No confirmed self-registration entry was found.');
  expect((await previewOf(page.request, staffPlaced.entryId, input, rider)).status()).toBe(404);

  const submission = await page.request.post(`/api/rider/order-entries/${paid.entryId}/demo-deferral-requests`, {
    headers: rider,
    data: { ...input, expectedEntryCents: body.sourceEntryCents,
      waiver: { version: later.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' } },
  });
  expect(submission.status(), await submission.text()).toBe(201);
  const submitted = await submission.json();
  const staffReviewUrl = `${eventUrl}/demo-deferral-requests/${submitted.id}`;
  const cleared = await page.request.get(staffReviewUrl);
  expect(cleared.status()).toBe(200);
  expect(await cleared.json()).toMatchObject({ destinationChecksPassed: true });
  expect((await page.request.get(staffReviewUrl, { headers: other })).status()).toBe(404);

  const held = await place(page.request, later.id, later.config, other, otherEmail, 'hold', false);
  expect(held.id).not.toBe(paid.id);
  const stale = await page.request.get(staffReviewUrl);
  expect(stale.status()).toBe(200);
  expect(await stale.json()).toMatchObject({ destinationChecksPassed: false, problems: [FULL_CATEGORY] });
  const filled = await (await preview(input, rider)).json();
  expect(filled.destinationAvailable).toBe(false);
  expect(filled.problems).toEqual([FULL_CATEGORY]);
  expect(filled.requiresNewWaiver).toBe(true);
  expect(filled.requiresLicenseReview).toBe(true);
  const destinationOrders = await (await page.request.get(`/api/events/${later.id}/orders`)).json();
  expect(destinationOrders).toHaveLength(1);
  expect(JSON.stringify(destinationOrders)).not.toContain(riderEmail);
  expect((await preview(input, rider)).status()).toBe(200);
  expect(await (await page.request.get(`/api/events/${later.id}/orders`)).json()).toHaveLength(1);

  const decline = await page.request.post(`${staffReviewUrl}/decline`, { data: { reason: 'Destination is full.' } });
  expect(decline.status()).toBe(200);
  expect(await decline.json()).toEqual({ id: submitted.id, status: 'declined' });
  expect(await (await page.request.get(`${eventUrl}/demo-deferral-requests`)).json()).toEqual([]);

  const original = await (await page.request.get(`/api/orders/${paid.id}`, { headers: rider })).json();
  expect(original).toMatchObject({ status: 'confirmed', entries: [{ id: paid.entryId, status: 'confirmed' }] });
  const untouched = await (await page.request.get(`/api/orders/${staffPlaced.id}`, { headers: rider })).json();
  expect(untouched).toMatchObject({ status: 'confirmed', entries: [{ id: staffPlaced.entryId, status: 'confirmed' }] });
});

test('a same-price deferral request is refused until the purchased version allows it, then staff can decline it once', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  const riderEmail = 'deferral-request-rider@example.test';
  const otherEmail = 'deferral-request-other@example.test';
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const other = { Authorization: `Bearer test:${otherEmail}` };
  const originalTerms = 'Original fictional purchase terms.';
  const creditOnly = { tiers: [{ daysBefore: 0, percent: 100 }], returnAs: 'credit', organizerCancellation: 'credit' };
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId } = await demo.json();
  const eventUrl = `/api/events/${eventId}`;
  const sourceDraft = await (await page.request.get(eventUrl)).json();
  sourceDraft.config.registration.refundRules = creditOnly;
  sourceDraft.config.registration.refundPolicy = originalTerms;
  expect((await page.request.put(`${eventUrl}/config`, {
    data: { config: sourceDraft.config, revision: sourceDraft.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const sourceLive = await (await page.request.get(`/api/public/events/${eventId}`)).json();
  const sourceConfig = sourceLive.config as EventConfig;
  const today = sourceLive.today as string;
  const sourceFirst = sourceConfig.days.map((day) => day.date).sort()[0];
  const laterShift = (Date.parse(addDays(sourceFirst > today ? sourceFirst : today, 30)) - Date.parse(sourceFirst)) / 86_400_000;
  const later = await publishCopy(page, eventUrl, 'Fictional Request Destination', (config) => {
    shiftDays(config, laterShift);
  });
  const laterCategory = category(later.config, 'RR-M35-34');
  const blocked = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'request-blocked', true);
  const input = { eventId: later.id, categoryId: laterCategory.id, racingAge: 40 };
  const waiver = {
    version: later.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider',
  };
  const requestOf = (entryId: string, payload: object, headers = rider) => page.request.post(
    `/api/rider/order-entries/${entryId}/demo-deferral-requests`,
    { headers, data: payload },
  );
  const preview = await page.request.post(`/api/rider/order-entries/${blocked.entryId}/demo-deferral-preview`, { headers: rider, data: input });
  const previewText = await preview.text();
  expect(preview.status(), previewText).toBe(200);
  const sourceEntryCents = JSON.parse(previewText).sourceEntryCents as number;
  const requestInput = { ...input, expectedEntryCents: sourceEntryCents, waiver };
  const blockedRequest = await requestOf(blocked.entryId, requestInput);
  expect(blockedRequest.status()).toBe(422);
  expect((await blockedRequest.json()).error).toBe('The original registration did not allow direct deferrals.');
  expect(await (await page.request.get(`${eventUrl}/demo-deferral-requests`)).json()).toEqual([]);

  const enabled = await (await page.request.get(eventUrl)).json();
  enabled.config.registration.directDeferralsEnabled = true;
  expect((await page.request.put(`${eventUrl}/config`, {
    data: { config: enabled.config, revision: enabled.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const stillBlocked = await requestOf(blocked.entryId, requestInput);
  expect(stillBlocked.status()).toBe(422);
  expect((await stillBlocked.json()).error).toBe('The original registration did not allow direct deferrals.');

  const enabledLive = await (await page.request.get(`/api/public/events/${eventId}`)).json();
  const allowed = await place(page.request, eventId, enabledLive.config as EventConfig, rider, riderEmail, 'request-allowed', true, true, 'RR-D23');
  const submit = (payload: object = requestInput, headers = rider) => requestOf(allowed.entryId, payload, headers);
  expect((await submit(requestInput, other)).status()).toBe(404);
  const wrongPrice = await submit({ ...requestInput, expectedEntryCents: sourceEntryCents + 100 });
  expect(wrongPrice.status()).toBe(409);
  expect((await wrongPrice.json()).error).toBe('Choose a destination with the same entry price and no additional fees.');
  const staleWaiver = await submit({ ...requestInput, waiver: { ...waiver, version: 'old' } });
  expect(staleWaiver.status()).toBe(409);
  expect((await staleWaiver.json()).error).toBe('Read and accept the current destination waiver.');
  const wrongName = await submit({ ...requestInput, waiver: { ...waiver, signatureName: 'Someone Else' } });
  expect(wrongName.status()).toBe(422);
  expect((await wrongName.json()).error).toBe("The typed name must match the rider's name (or the guardian's, for a minor).");
  const ineligible = await submit({ ...requestInput, racingAge: 25 });
  expect(ineligible.status()).toBe(409);
  expect((await ineligible.json()).error).toBe(`You are not eligible for ${laterCategory.name}: racing age 25 is under 35.`);
  expect((await submit({ ...requestInput, racingAge: 18 })).status()).toBe(400);
  expect((await submit({ ...requestInput, note: 'not a field' })).status()).toBe(400);
  expect(await (await page.request.get(`${eventUrl}/demo-deferral-requests`)).json()).toEqual([]);

  const anonymousContext = await browser.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    const anonymous = await anonymousContext.request.post(`/api/rider/order-entries/${allowed.entryId}/demo-deferral-requests`, { data: requestInput });
    expect(anonymous.status()).toBe(401);
    expect((await anonymous.json()).error).toBe('Sign in to continue.');
  } finally {
    await anonymousContext.close();
  }

  const raced = await Promise.all([submit(), submit()]);
  expect(raced.map((result) => result.status()).sort()).toEqual([201, 409]);
  const created = raced.find((result) => result.status() === 201)!;
  expect(created.headers()['cache-control']).toBe('no-store');
  const submitted = await created.json();
  expect(submitted).toEqual({ id: expect.stringMatching(/^deferral_[0-9a-f]{12}$/), status: 'requested' });
  expect((await raced.find((result) => result.status() === 409)!.json()).error).toBe('A request already exists for this entry.');

  const queueUrl = `${eventUrl}/demo-deferral-requests`;
  const queued = await page.request.get(queueUrl);
  expect(queued.headers()['cache-control']).toBe('no-store');
  const queuedText = await queued.text();
  expect(queued.status(), queuedText).toBe(200);
  expect(JSON.parse(queuedText)).toEqual([{
    id: submitted.id,
    sourceEntryId: allowed.entryId,
    destinationEventId: later.id,
    destinationCategoryId: laterCategory.id,
    entryCents: sourceEntryCents,
    requestedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
  }]);
  for (const secret of [riderEmail, '555-555-0180', 'Fictional Rider', 'SAMPLE WAIVER']) expect(queuedText).not.toContain(secret);
  expect((await page.request.get(queueUrl, { headers: other })).status()).toBe(404);
  expect((await page.request.get(`/api/events/${later.id}/demo-deferral-requests/${submitted.id}`)).status()).toBe(404);
  expect(await (await page.request.get(`/api/events/${later.id}/orders`)).json()).toEqual([]);

  const purchased = await (await page.request.get(`/api/orders/${allowed.id}`, { headers: rider })).json();
  const reviewUrl = `${queueUrl}/${submitted.id}`;
  const cleared = await page.request.get(reviewUrl);
  expect(cleared.headers()['cache-control']).toBe('no-store');
  const clearedText = await cleared.text();
  expect(cleared.status(), clearedText).toBe(200);
  const refundPolicy = {
    eventId,
    publishedVersion: purchased.publishedVersion,
    rules: creditOnly,
    notes: originalTerms,
  };
  expect(JSON.parse(clearedText)).toEqual({
    destination: {
      eventId: later.id,
      categoryId: laterCategory.id,
      categoryName: laterCategory.name,
      date: raceDate(later.config, laterCategory.id),
    },
    destinationChecksPassed: true,
    sourcePaymentChecksPassed: true,
    problems: [],
    approvalRestrictions: ['This local approval needs an original cash refund policy.'],
    originalPurchaseRefundPolicy: refundPolicy,
  });
  for (const secret of [riderEmail, '555-555-0180', 'Fictional Rider']) expect(clearedText).not.toContain(secret);

  const destinationUrl = `/api/events/${later.id}`;
  const current = await (await page.request.get(destinationUrl)).json();
  const priced = current.config as EventConfig;
  const selected = category(priced, 'RR-M35-34');
  selected.pricing.baseCents += 2500;
  selected.pricing.priceChanges = [{ effectiveFrom: '2020-01-01', cents: selected.pricing.baseCents }];
  expect((await page.request.put(`${destinationUrl}/config`, {
    data: { config: priced, revision: current.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, destinationUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const stale = await page.request.get(reviewUrl);
  const staleText = await stale.text();
  expect(stale.status(), staleText).toBe(200);
  expect(JSON.parse(staleText)).toEqual({
    destination: {
      eventId: later.id,
      categoryId: laterCategory.id,
      categoryName: laterCategory.name,
      date: raceDate(later.config, laterCategory.id),
    },
    destinationChecksPassed: false,
    sourcePaymentChecksPassed: true,
    approvalRestrictions: ['This local approval needs an original cash refund policy.'],
    problems: [
      'The destination was republished after the rider accepted it.',
      'The prices no longer match.',
    ],
    originalPurchaseRefundPolicy: refundPolicy,
  });

  const staleApproval = await page.request.post(`${reviewUrl}/approve`);
  expect(staleApproval.status()).toBe(409);
  expect((await staleApproval.json()).error).toBe('The destination changed after the rider requested this move.');

  expect((await page.request.post(`${reviewUrl}/decline`, { data: { reason: 'No' } })).status()).toBe(400);
  expect((await page.request.post(`${reviewUrl}/decline`, { headers: other, data: { reason: 'Destination changed.' } })).status()).toBe(404);
  const decline = (reason: string) => page.request.post(`${reviewUrl}/decline`, { data: { reason } });
  const decisions = await Promise.all([decline('Destination changed.'), decline('Destination changed.')]);
  for (const result of decisions) {
    const decisionText = await result.text();
    expect(result.status(), decisionText).toBe(200);
    expect(result.headers()['cache-control']).toBe('no-store');
    expect(JSON.parse(decisionText)).toEqual({ id: submitted.id, status: 'declined' });
  }
  const approvalAfterDecline = await page.request.post(`${reviewUrl}/approve`);
  expect(approvalAfterDecline.status()).toBe(409);
  expect((await approvalAfterDecline.json()).error).toBe('This request was already declined.');
  const riderStatus = await page.request.get(`/api/rider/order-entries/${allowed.entryId}/demo-deferral-requests`, { headers: rider });
  expect(riderStatus.status()).toBe(200);
  expect(await riderStatus.json()).toEqual({
    id: submitted.id,
    status: 'declined',
    requestedAt: JSON.parse(queuedText)[0].requestedAt,
    decisionAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    destinationEventId: later.id,
    destinationCategoryId: laterCategory.id,
    destinationOrderId: null,
  });
  const conflict = await decline('A different explanation.');
  expect(conflict.status()).toBe(409);
  expect((await conflict.json()).error).toBe('This request has already been declined.');
  expect(await (await page.request.get(queueUrl)).json()).toEqual([]);
  const closed = await page.request.get(reviewUrl);
  expect(closed.status()).toBe(404);
  expect((await closed.json()).error).toBe('Deferral request not found.');

  const original = await (await page.request.get(`/api/orders/${allowed.id}`, { headers: rider })).json();
  expect(original).toMatchObject({ status: 'confirmed', entries: [{ id: allowed.entryId, status: 'confirmed' }] });
  const earlier = await (await page.request.get(`/api/orders/${blocked.id}`, { headers: rider })).json();
  expect(earlier).toMatchObject({ status: 'confirmed', entries: [{ id: blocked.entryId, status: 'confirmed' }] });
  expect(await (await page.request.get(`/api/events/${later.id}/orders`)).json()).toEqual([]);
});

test('staff review keeps the purchased refund terms and blocks a destination that adds terms or needs a guardian', async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  const riderEmail = 'deferral-terms-rider@example.test';
  const financeEmail = 'deferral-terms-finance@example.test';
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const originalTerms = 'Original fictional purchase terms.';
  const destinationTerms = 'Destination fictional purchase terms.';
  const creditOnly = { tiers: [{ daysBefore: 0, percent: 100 }], returnAs: 'credit' as const, organizerCancellation: 'credit' as const };
  const tiered = {
    tiers: [{ daysBefore: 30, percent: 100 }, { daysBefore: 7, percent: 50 }],
    returnAs: 'cash' as const,
    organizerCancellation: 'full_refund' as const,
  };
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId, organizationId } = await demo.json();
  const eventUrl = `/api/events/${eventId}`;
  const sourceDraft = await (await page.request.get(eventUrl)).json();
  sourceDraft.config.registration.directDeferralsEnabled = true;
  sourceDraft.config.registration.refundRules = creditOnly;
  sourceDraft.config.registration.refundPolicy = originalTerms;
  expect((await page.request.put(`${eventUrl}/config`, {
    data: { config: sourceDraft.config, revision: sourceDraft.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const sourceLive = await (await page.request.get(`/api/public/events/${eventId}`)).json();
  const sourceConfig = sourceLive.config as EventConfig;
  const today = sourceLive.today as string;
  const sourceFirst = sourceConfig.days.map((day) => day.date).sort()[0];
  const laterShift = (Date.parse(addDays(sourceFirst > today ? sourceFirst : today, 30)) - Date.parse(sourceFirst)) / 86_400_000;
  const later = await publishCopy(page, eventUrl, 'Fictional Terms Destination', (config) => {
    shiftDays(config, laterShift);
    config.registration.refundRules = tiered;
    config.registration.refundPolicy = destinationTerms;
  });
  const guardianDest = await publishCopy(page, eventUrl, 'Fictional Guardian Destination', (config) => {
    shiftDays(config, laterShift);
    const selected = category(config, 'RR-M35-34');
    if (!selected.eligibility) throw new Error('Missing eligibility');
    selected.eligibility.guardianRequired = true;
  });
  const laterCategory = category(later.config, 'RR-M35-34');
  const guardianCategory = category(guardianDest.config, 'RR-M35-34');
  const paid = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'terms', true);
  const waiver = {
    version: later.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider',
  };
  const previewOfEntry = (payload: object) => page.request.post(
    `/api/rider/order-entries/${paid.entryId}/demo-deferral-preview`,
    { headers: rider, data: payload },
  );
  const requestOfEntry = (entryId: string, payload: object) => page.request.post(
    `/api/rider/order-entries/${entryId}/demo-deferral-requests`,
    { headers: rider, data: payload },
  );

  const guardianPreview = await previewOfEntry({ eventId: guardianDest.id, categoryId: guardianCategory.id, racingAge: 40 });
  const guardianPreviewText = await guardianPreview.text();
  expect(guardianPreview.status(), guardianPreviewText).toBe(200);
  const guardianBody = JSON.parse(guardianPreviewText);
  expect(guardianBody.requiresGuardian).toBe(true);
  expect(guardianBody.destinationAvailable).toBe(true);
  expect(guardianBody.problems).toEqual([]);
  const guardianRequest = await requestOfEntry(paid.entryId, {
    eventId: guardianDest.id, categoryId: guardianCategory.id, racingAge: 40,
    expectedEntryCents: guardianBody.sourceEntryCents, waiver,
  });
  expect(guardianRequest.status()).toBe(422);
  expect((await guardianRequest.json()).error).toBe('This workflow is available for adult self-registrations.');
  expect(await (await page.request.get(`${eventUrl}/demo-deferral-requests`)).json()).toEqual([]);

  const preview = await previewOfEntry({ eventId: later.id, categoryId: laterCategory.id, racingAge: 40 });
  const previewText = await preview.text();
  expect(preview.status(), previewText).toBe(200);
  const sourceEntryCents = JSON.parse(previewText).sourceEntryCents as number;
  const requestInput = { eventId: later.id, categoryId: laterCategory.id, racingAge: 40, expectedEntryCents: sourceEntryCents, waiver };
  const submission = await requestOfEntry(paid.entryId, requestInput);
  expect(submission.status(), await submission.text()).toBe(201);
  const submitted = await submission.json();
  expect(submitted).toEqual({ id: expect.stringMatching(/^deferral_[0-9a-f]{12}$/), status: 'requested' });

  const purchased = await (await page.request.get(`/api/orders/${paid.id}`, { headers: rider })).json();
  const destinationLive = await (await page.request.get(`/api/public/events/${later.id}`)).json();
  expect(destinationLive.config.registration.refundPolicy).toBe(destinationTerms);
  expect(destinationLive.config.registration.refundRules).toEqual(tiered);
  expect(destinationTerms).not.toBe(originalTerms);

  const queueUrl = `${eventUrl}/demo-deferral-requests`;
  const reviewUrl = `${queueUrl}/${submitted.id}`;
  const review = await page.request.get(reviewUrl);
  expect(review.headers()['cache-control']).toBe('no-store');
  const reviewText = await review.text();
  expect(review.status(), reviewText).toBe(200);
  const refundPolicy = {
    eventId,
    publishedVersion: purchased.publishedVersion,
    rules: creditOnly,
    notes: originalTerms,
  };
  expect(JSON.parse(reviewText)).toEqual({
    destination: {
      eventId: later.id,
      categoryId: laterCategory.id,
      categoryName: laterCategory.name,
      date: raceDate(later.config, laterCategory.id),
    },
    destinationChecksPassed: true,
    sourcePaymentChecksPassed: true,
    problems: [],
    approvalRestrictions: ['This local approval needs an original cash refund policy.'],
    originalPurchaseRefundPolicy: refundPolicy,
  });
  expect(reviewText).not.toContain(destinationTerms);
  expect(reviewText).not.toContain(riderEmail);
  expect(reviewText).not.toContain('Fictional Rider');

  const approval = await page.request.post(`${reviewUrl}/approve`);
  expect(approval.status(), await approval.text()).toBe(409);
  expect((await approval.json()).error).toBe('This local approval needs an original cash refund policy.');

  const financeContext = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${financeEmail}` } });
  try {
    expect((await financeContext.request.get('/api/me')).status()).toBe(200);
    expect((await page.request.post(`/api/organizations/${organizationId}/members`, {
      data: { email: financeEmail, role: 'finance' },
    })).status()).toBe(200);
    for (const denied of [
      await financeContext.request.get(queueUrl),
      await financeContext.request.get(reviewUrl),
      await financeContext.request.post(`${reviewUrl}/decline`, { data: { reason: 'Finance cannot decide.' } }),
    ]) {
      const deniedText = await denied.text();
      expect(denied.status(), deniedText).toBe(403);
      expect(JSON.parse(deniedText).error).toBe('Your role in this organization does not allow this.');
    }
  } finally {
    await financeContext.close();
  }

  const queued = await page.request.get(queueUrl);
  const queuedText = await queued.text();
  expect(queued.status(), queuedText).toBe(200);
  expect(JSON.parse(queuedText)).toEqual([{
    id: submitted.id,
    sourceEntryId: paid.entryId,
    destinationEventId: later.id,
    destinationCategoryId: laterCategory.id,
    entryCents: sourceEntryCents,
    requestedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
  }]);
  expect(queuedText).not.toContain(riderEmail);
  expect(queuedText).not.toContain('Fictional Rider');

  const destinationUrl = `/api/events/${later.id}`;
  const current = await (await page.request.get(destinationUrl)).json();
  const updated = current.config as EventConfig;
  category(updated, 'RR-M35-34').addendum = { title: 'New terms', text: 'Fictional addendum for a renewed request.' };
  expect((await page.request.put(`${destinationUrl}/config`, {
    data: { config: updated, revision: current.revision },
  })).status()).toBe(200);
  const republished = await publishReviewed(page.request, destinationUrl, {
    acknowledgeWarnings: true,
    waiverChangeReason: 'Add current destination terms for the local rehearsal.',
  });
  expect(republished.status(), await republished.text()).toBe(200);

  const blockedReview = await page.request.get(reviewUrl);
  const blockedText = await blockedReview.text();
  expect(blockedReview.status(), blockedText).toBe(200);
  expect(JSON.parse(blockedText)).toEqual({
    destination: {
      eventId: later.id,
      categoryId: laterCategory.id,
      categoryName: laterCategory.name,
      date: raceDate(later.config, laterCategory.id),
    },
    destinationChecksPassed: false,
    sourcePaymentChecksPassed: true,
    approvalRestrictions: ['This local approval needs an original cash refund policy.'],
    problems: [
      'This destination requires additional answers or terms. Direct deferral cannot collect them yet.',
      'The destination was republished after the rider accepted it.',
    ],
    originalPurchaseRefundPolicy: refundPolicy,
  });
  expect(blockedText).not.toContain(destinationTerms);

  const second = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'terms-addendum', true, true, 'RR-D23');
  const refused = await requestOfEntry(second.entryId, requestInput);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toBe('This destination requires additional answers or terms. Direct deferral cannot collect them yet.');
  expect(await (await page.request.get(`/api/events/${later.id}/orders`)).json()).toEqual([]);

  const original = await (await page.request.get(`/api/orders/${paid.id}`, { headers: rider })).json();
  expect(original).toMatchObject({ status: 'confirmed', entries: [{ id: paid.entryId, status: 'confirmed' }] });
});

test('staff review flags an original payment with a recorded refund without exposing refund records', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(90_000);
  const riderEmail = 'deferral-payment-rider@example.test';
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId } = await demo.json();
  const eventUrl = `/api/events/${eventId}`;
  const sourceDraft = await (await page.request.get(eventUrl)).json();
  sourceDraft.config.registration.directDeferralsEnabled = true;
  sourceDraft.config.registration.refundRules = {
    tiers: [{ daysBefore: 0, percent: 100 }],
    returnAs: 'cash',
    organizerCancellation: 'full_refund',
  };
  expect((await page.request.put(`${eventUrl}/config`, {
    data: { config: sourceDraft.config, revision: sourceDraft.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const sourceLive = await (await page.request.get(`/api/public/events/${eventId}`)).json();
  const sourceConfig = sourceLive.config as EventConfig;
  const today = sourceLive.today as string;
  const sourceFirst = sourceConfig.days.map((day) => day.date).sort()[0];
  const laterShift = (Date.parse(addDays(sourceFirst > today ? sourceFirst : today, 30)) - Date.parse(sourceFirst)) / 86_400_000;
  const later = await publishCopy(page, eventUrl, 'Fictional Payment Check Destination', (config) => shiftDays(config, laterShift));
  const laterCategory = category(later.config, 'RR-M35-34');
  const paid = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'payment-check', true);

  const preview = await previewOf(page.request, paid.entryId, { eventId: later.id, categoryId: laterCategory.id, racingAge: 40 }, rider);
  const previewText = await preview.text();
  expect(preview.status(), previewText).toBe(200);
  const submission = await page.request.post(`/api/rider/order-entries/${paid.entryId}/demo-deferral-requests`, {
    headers: rider,
    data: {
      eventId: later.id, categoryId: laterCategory.id, racingAge: 40,
      expectedEntryCents: JSON.parse(previewText).sourceEntryCents,
      waiver: { version: later.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  expect(submission.status(), await submission.text()).toBe(201);
  const reviewUrl = `${eventUrl}/demo-deferral-requests/${(await submission.json()).id}`;

  const clean = await page.request.get(reviewUrl);
  const cleanText = await clean.text();
  expect(clean.status(), cleanText).toBe(200);
  expect(JSON.parse(cleanText)).toMatchObject({ destinationChecksPassed: true, sourcePaymentChecksPassed: true, problems: [] });

  const refundReason = 'Fictional deferral payment check refund';
  const refund = await page.request.post(`/api/orders/${paid.id}/refunds`, {
    data: { clientRequestId: 'deferral-payment-check-refund', entryId: paid.entryId, amountCents: 100, reason: refundReason },
  });
  expect(refund.status(), await refund.text()).toBe(200);

  const flagged = await page.request.get(reviewUrl);
  const flaggedText = await flagged.text();
  expect(flagged.status(), flaggedText).toBe(200);
  const flaggedBody = JSON.parse(flaggedText);
  expect(flaggedBody).toMatchObject({ destinationChecksPassed: true, sourcePaymentChecksPassed: false, problems: [], approvalRestrictions: [] });
  expect(Object.keys(flaggedBody).sort()).toEqual(
    ['approvalRestrictions', 'destination', 'destinationChecksPassed', 'originalPurchaseRefundPolicy', 'problems', 'sourcePaymentChecksPassed'],
  );
  expect(flaggedText).not.toContain(refundReason);
  expect(flaggedText).not.toContain('deferral-payment-check-refund');
  expect(flaggedText).not.toContain(riderEmail);
  const approval = await page.request.post(`${reviewUrl}/approve`);
  expect(approval.status()).toBe(409);
  expect((await approval.json()).error).toBe('Reconcile the original payment before moving this entry.');
  expect(await (await page.request.get(`/api/events/${later.id}/orders`)).json()).toEqual([]);
});

test('staff approval moves the entry once and keeps payment on the original purchase', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(90_000);
  const riderEmail = 'deferral-approval-rider@example.test';
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const other = { Authorization: 'Bearer test:deferral-approval-other@example.test' };
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId } = await demo.json();
  const eventUrl = `/api/events/${eventId}`;
  const sourceDraft = await (await page.request.get(eventUrl)).json();
  sourceDraft.config.registration.directDeferralsEnabled = true;
  sourceDraft.config.registration.refundRules = {
    tiers: [{ daysBefore: 0, percent: 100 }],
    returnAs: 'cash',
    organizerCancellation: 'full_refund',
  };
  expect((await page.request.put(`${eventUrl}/config`, {
    data: { config: sourceDraft.config, revision: sourceDraft.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const sourceLive = await (await page.request.get(`/api/public/events/${eventId}`)).json();
  const sourceConfig = sourceLive.config as EventConfig;
  const today = sourceLive.today as string;
  const sourceFirst = sourceConfig.days.map((day) => day.date).sort()[0];
  const laterShift = (Date.parse(addDays(sourceFirst > today ? sourceFirst : today, 30)) - Date.parse(sourceFirst)) / 86_400_000;
  const later = await publishCopy(page, eventUrl, 'Fictional Approval Destination', (config) => shiftDays(config, laterShift));
  const laterCategory = category(later.config, 'RR-M35-34');
  const paid = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'approval', true);

  const preview = await previewOf(page.request, paid.entryId, { eventId: later.id, categoryId: laterCategory.id, racingAge: 40 }, rider);
  const previewText = await preview.text();
  expect(preview.status(), previewText).toBe(200);
  const submission = await page.request.post(`/api/rider/order-entries/${paid.entryId}/demo-deferral-requests`, {
    headers: rider,
    data: {
      eventId: later.id, categoryId: laterCategory.id, racingAge: 40,
      expectedEntryCents: JSON.parse(previewText).sourceEntryCents,
      waiver: { version: later.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  expect(submission.status(), await submission.text()).toBe(201);
  const { id: requestId } = await submission.json();
  const queueUrl = `${eventUrl}/demo-deferral-requests`;

  const statusUrl = `/api/rider/order-entries/${paid.entryId}/demo-deferral-requests`;
  const pending = await page.request.get(statusUrl, { headers: rider });
  expect(pending.status()).toBe(200);
  expect(pending.headers()['cache-control']).toBe('no-store');
  const pendingStatus = await pending.json();
  expect(pendingStatus).toEqual({
    id: requestId,
    status: 'requested',
    requestedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    decisionAt: null,
    destinationEventId: later.id,
    destinationCategoryId: laterCategory.id,
    destinationOrderId: null,
  });
  const approve = (headers?: Record<string, string>) => page.request.post(`${queueUrl}/${requestId}/approve`, { headers });
  expect((await approve(other)).status()).toBe(404);

  const approvals = await Promise.all([approve(), approve()]);
  for (const response of approvals) expect(response.status(), await response.text()).toBe(200);
  const approved = await approvals[0].json();
  expect(approved).toEqual({ id: requestId, status: 'approved', destinationEntryId: expect.any(String) });
  expect(await approvals[1].json()).toEqual(approved);
  expect(await (await page.request.get(queueUrl)).json()).toEqual([]);

  const status = await page.request.get(statusUrl, { headers: rider });
  expect(status.status()).toBe(200);
  const approvedStatus = await status.json();
  expect(approvedStatus).toEqual({
    ...pendingStatus,
    status: 'approved',
    decisionAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    destinationOrderId: expect.any(String),
  });
  expect((await page.request.get(statusUrl, { headers: other })).status()).toBe(404);

  const original = await (await page.request.get(`/api/orders/${paid.id}`, { headers: rider })).json();
  expect(original).toMatchObject({
    status: 'confirmed',
    totalCents: JSON.parse(previewText).sourceEntryCents,
    entries: [{ id: paid.entryId, status: 'withdrawn' }],
  });
  const destinationOrders = await page.request.get(`/api/events/${later.id}/orders`);
  expect(destinationOrders.status()).toBe(200);
  expect(await destinationOrders.json()).toEqual([expect.objectContaining({ id: approvedStatus.destinationOrderId })]);
  const destinationResponse = await page.request.get(`/api/orders/${approvedStatus.destinationOrderId}`, { headers: rider });
  expect(destinationResponse.status()).toBe(200);
  const destination = await destinationResponse.json();
  expect(destination).toMatchObject({
    eventId: later.id,
    status: 'confirmed',
    totalCents: 0,
    checkInCode: expect.any(String),
    waiver: { version: later.config.registration.waiverVersion, signatureName: 'Fictional Rider' },
    waiverEvidence: { acceptedAt: pendingStatus.requestedAt },
    entries: [{ id: approved.destinationEntryId, status: 'confirmed', licenseReviewed: false, amountPaidCents: 0 }],
  });
  const otherCategory = later.config.categories.find((item) => item.id !== laterCategory.id);
  if (!otherCategory) throw new Error('Missing a second destination category');
  const transfer = await page.request.post(`/api/order-entries/${approved.destinationEntryId}/transfer`, {
    data: { toCategoryId: otherCategory.id, reason: 'Fictional staff category change' },
  });
  expect(transfer.status(), await transfer.text()).toBe(409);
  expect((await transfer.json()).error).toContain('linked deferral');
  const paidCents = JSON.parse(previewText).sourceEntryCents as number;
  expect(await (await page.request.get(`${eventUrl}/summary`)).json()).toMatchObject({ money: { receivedCents: paidCents } });
  expect(await (await page.request.get(`/api/events/${later.id}/summary`)).json()).toMatchObject({ money: { receivedCents: 0 } });

  const withdrawal = await page.request.get(`/api/rider/order-entries/${approved.destinationEntryId}/withdrawal`, { headers: rider });
  expect(withdrawal.status()).toBe(409);
  expect((await withdrawal.json()).error).toContain('original refund terms');
  for (const orderId of [paid.id, destination.id]) {
    const payment = await page.request.post(`/api/orders/${orderId}/payment`, {
      headers: rider,
      data: { attemptId: 'deferral-approval-late-payment', outcome: 'success' },
    });
    expect(payment.status()).toBe(409);
    expect((await payment.json()).error).toContain('takes no new payment');
  }
  await withDb(async (client) => {
    const attempts = await client.query('SELECT order_id FROM payment_attempts WHERE order_id IN ($1, $2)', [paid.id, destination.id]);
    expect(attempts.rows).toEqual([{ order_id: paid.id }]);
    const messages = await client.query('SELECT kind FROM email_messages WHERE order_id = $1 ORDER BY kind', [destination.id]);
    expect(messages.rows).toEqual([{ kind: 'registration_confirmation' }]);
  });
});

test('an approved deferral links both purchases and blocks ordinary refunds, decline and cancellation settlement', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(120_000);
  const riderEmail = 'deferral-link-rider@example.test';
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId } = await demo.json();
  const eventUrl = `/api/events/${eventId}`;
  const sourceDraft = await (await page.request.get(eventUrl)).json();
  sourceDraft.config.registration.directDeferralsEnabled = true;
  expect((await page.request.put(`${eventUrl}/config`, {
    data: { config: sourceDraft.config, revision: sourceDraft.revision },
  })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const sourceLive = await (await page.request.get(`/api/public/events/${eventId}`)).json();
  const sourceConfig = sourceLive.config as EventConfig;
  const today = sourceLive.today as string;
  const sourceFirst = sourceConfig.days.map((day) => day.date).sort()[0];
  const laterShift = (Date.parse(addDays(sourceFirst > today ? sourceFirst : today, 30)) - Date.parse(sourceFirst)) / 86_400_000;
  const later = await publishCopy(page, eventUrl, 'Fictional Linked Destination', (config) => shiftDays(config, laterShift));
  const laterCategory = category(later.config, 'RR-M35-34');
  const source = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'link-source', true);

  const preview = await previewOf(page.request, source.entryId, { eventId: later.id, categoryId: laterCategory.id, racingAge: 40 }, rider);
  const previewText = await preview.text();
  expect(preview.status(), previewText).toBe(200);
  const submission = await page.request.post(`/api/rider/order-entries/${source.entryId}/demo-deferral-requests`, {
    headers: rider,
    data: {
      eventId: later.id, categoryId: laterCategory.id, racingAge: 40,
      expectedEntryCents: JSON.parse(previewText).sourceEntryCents,
      waiver: { version: later.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  expect(submission.status(), await submission.text()).toBe(201);
  const requestId = (await submission.json()).id as string;
  const queueUrl = `${eventUrl}/demo-deferral-requests`;
  const reviewUrl = `${queueUrl}/${requestId}`;
  expect((await (await page.request.get(queueUrl)).json()).map((row: { id: string }) => row.id)).toEqual([requestId]);
  // The destination purchase stands in for the entry an approval would place.
  const destination = await place(page.request, later.id, later.config, rider, riderEmail, 'link-destination', true);

  const preflightOf = async (targetEventId: string, ref: string) => {
    const previewed = await page.request.post(`/api/events/${targetEventId}/cancellation-confirmation-preview`, { data: { scope: 'event' } });
    const previewedText = await previewed.text();
    expect(previewed.status(), previewedText).toBe(200);
    const body = JSON.parse(previewedText);
    const plan = await page.request.post(`/api/events/${targetEventId}/cancellation-confirmations`, {
      data: { clientRequestId: `deferral-link-${ref}-${targetEventId}`.slice(0, 64), selection: body.preview.selection, previewFingerprint: body.fingerprint, reason: 'Fictional deferral link review', acknowledgePlanOnly: true },
    });
    const planText = await plan.text();
    expect(plan.status(), planText).toBe(200);
    const assessed = await page.request.get(`/api/events/${targetEventId}/cancellation-confirmations/${JSON.parse(planText).id}/financial-preflight`);
    const assessedText = await assessed.text();
    expect(assessed.status(), assessedText).toBe(200);
    return JSON.parse(assessedText) as { status: string; blockers: { code: string; orderId?: string; entryId?: string }[] };
  };
  const linkBlocker = (orderId: string) => ({ code: 'allocation_review', orderId });
  expect((await preflightOf(eventId, 'before')).blockers).not.toContainEqual(linkBlocker(source.id));
  expect((await preflightOf(later.id, 'before')).blockers).not.toContainEqual(linkBlocker(destination.id));

  await withDb(async (client) => {
    // An approval must carry who approved it, when, and the destination entry together.
    await expect(client.query('UPDATE direct_deferral_requests SET approved_at = now() WHERE id = $1', [requestId]))
      .rejects.toMatchObject({ code: '23514', constraint: 'complete_deferral_approval' });
    await expect(client.query(`
      UPDATE direct_deferral_requests SET approved_by = requested_by, approved_at = now(), destination_entry_id = source_entry_id WHERE id = $1
    `, [requestId])).rejects.toMatchObject({ code: '23514', constraint: 'complete_deferral_approval' });
    await client.query(`
      UPDATE direct_deferral_requests SET approved_by = requested_by, approved_at = now(), destination_entry_id = $2 WHERE id = $1
    `, [requestId, destination.entryId]);
  });

  expect(await (await page.request.get(queueUrl)).json()).toEqual([]);
  const closed = await page.request.get(reviewUrl);
  expect(closed.status()).toBe(404);
  expect((await closed.json()).error).toBe('Deferral request not found.');
  const declined = await page.request.post(`${reviewUrl}/decline`, { data: { reason: 'Destination is full.' } });
  expect(declined.status()).toBe(409);
  expect((await declined.json()).error).toBe('This request was already approved.');

  for (const [ref, order] of [['source', source], ['destination', destination]] as const) {
    const refund = await page.request.post(`/api/orders/${order.id}/refunds`, {
      data: { clientRequestId: `deferral-link-refund-${ref}`, entryId: null, paymentRef: null, amountCents: 100, reason: 'Fictional ordinary refund attempt' },
    });
    const refundText = await refund.text();
    expect(refund.status(), refundText).toBe(409);
    expect(JSON.parse(refundText).error).toBe('This purchase is linked to an approved deferral. Refund it through the linked deferral workflow.');
    const after = await (await page.request.get(`/api/orders/${order.id}`, { headers: rider })).json();
    expect(after).toMatchObject({ status: 'confirmed', entries: [{ id: order.entryId, status: 'confirmed' }] });
  }

  const sourcePreflight = await preflightOf(eventId, 'after');
  expect(sourcePreflight.status).toBe('blocked');
  expect(sourcePreflight.blockers).toContainEqual(linkBlocker(source.id));
  const destinationPreflight = await preflightOf(later.id, 'after');
  expect(destinationPreflight.status).toBe('blocked');
  expect(destinationPreflight.blockers).toContainEqual(linkBlocker(destination.id));
});

async function withDb<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const url = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(url.hostname);
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function requestDeferralForSettlement(page: Page, daysBefore: number) {
  const demo = await page.request.post('/api/demo');
  expect(demo.status(), await demo.text()).toBe(201);
  const { eventId } = await demo.json();
  const sourceUrl = `/api/events/${eventId}`;
  const { config, revision } = await (await page.request.get(sourceUrl)).json();
  config.registration.directDeferralsEnabled = true;
  config.registration.refundRules = { tiers: [{ daysBefore, percent: 50 }], returnAs: 'cash', organizerCancellation: 'full_refund' };
  const firstDay = config.days.map((day: { date: string }) => day.date).sort()[0];
  const futureDay = addDays(new Date().toISOString().slice(0, 10), 40);
  const shift = (Date.parse(futureDay) - Date.parse(firstDay)) / 86_400_000;
  shiftDays(config, shift);
  const saved = await page.request.put(`${sourceUrl}/config`, { data: { config, revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  expect((await publishReviewed(page.request, sourceUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const target = await publishCopy(page, sourceUrl, 'Fictional Deferral Refund Destination', (draft) => shiftDays(draft, 30));

  const riderEmail = 'deferral-funded-rider@example.test';
  const rider = { Authorization: `Bearer test:${riderEmail}` };
  const source = await place(page.request, eventId, config, rider, riderEmail, 'linked-refund', true);
  const sourceOrder = await (await page.request.get(`/api/orders/${source.id}`, { headers: rider })).json();
  const submitted = await page.request.post(`/api/rider/order-entries/${source.entryId}/demo-deferral-requests`, {
    headers: rider,
    data: {
      eventId: target.id, categoryId: category(target.config, 'RR-M35-34').id, racingAge: 40,
      expectedEntryCents: sourceOrder.totalCents,
      waiver: { version: target.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  expect(submitted.status(), await submitted.text()).toBe(201);
  const requestUrl = `${sourceUrl}/demo-deferral-requests/${(await submitted.json()).id}`;
  return { source, sourceOrder, target, rider, requestUrl, sourceUrl, sourceConfig: config as EventConfig };
}

test('checking in the original entry blocks deferral approval', { tag: '@smoke' }, async ({ page }) => {
  const { source, target, rider, requestUrl, sourceUrl, sourceConfig } = await requestDeferralForSettlement(page, 7);
  const before = await page.request.get(requestUrl);
  expect(before.status(), await before.text()).toBe(200);
  expect(await before.json()).toMatchObject({ approvalRestrictions: [] });

  const license = await page.request.post(`/api/order-entries/${source.entryId}/license-review`, { data: { expectedRider: await expectedRiderOf(page.request, source.id) } });
  expect(license.status(), await license.text()).toBe(200);
  const sourceCategory = category(sourceConfig, 'RR-M35-34');
  const race = sourceConfig.races.find((item) => item.id === sourceCategory.raceId);
  if (!race) throw new Error('Missing source race');
  const bibSettings = await page.request.put(`${sourceUrl}/bib-settings`, {
    data: { scope: 'weekend', ranges: [{ scope: 'weekend', first: 100, last: 199 }] },
  });
  expect(bibSettings.status(), await bibSettings.text()).toBe(200);
  const batch = { dayId: race.dayId, orderIds: [source.id] };
  const bibPlan = await page.request.post(`${sourceUrl}/bibs/preview`, { data: batch });
  expect(bibPlan.status(), await bibPlan.text()).toBe(200);
  const { fingerprint } = await bibPlan.json();
  const bib = await page.request.post(`${sourceUrl}/bibs/apply`, { data: { ...batch, fingerprint } });
  expect(bib.status(), await bib.text()).toBe(200);
  const checkIn = await page.request.post(`${sourceUrl}/check-in/${source.id}`, {
    data: { dayId: race.dayId },
  });
  expect(checkIn.status(), await checkIn.text()).toBe(200);

  const restriction = 'The original entry has already been checked in.';
  const review = await page.request.get(requestUrl);
  expect(review.status(), await review.text()).toBe(200);
  expect(await review.json()).toMatchObject({
    destinationChecksPassed: true,
    sourcePaymentChecksPassed: true,
    problems: [],
    approvalRestrictions: [restriction],
  });
  const approval = await page.request.post(`${requestUrl}/approve`);
  expect(approval.status(), await approval.text()).toBe(409);
  expect((await approval.json()).error).toBe(restriction);
  const original = await page.request.get(`/api/orders/${source.id}`, { headers: rider });
  expect(original.status(), await original.text()).toBe(200);
  expect(await original.json()).toMatchObject({ entries: [{ id: source.entryId, status: 'confirmed' }] });
  const destination = await page.request.get(`/api/events/${target.id}/orders`);
  expect(destination.status(), await destination.text()).toBe(200);
  expect(await destination.json()).toEqual([]);
});

test('staff move a fictional rider and refund only the original purchase after withdrawal', async ({ page }) => {
  const { source, sourceOrder, target, rider, requestUrl } = await requestDeferralForSettlement(page, 7);
  const firstApproval = await page.request.post(`${requestUrl}/approve`);
  expect(firstApproval.status(), await firstApproval.text()).toBe(200);
  const approval = await firstApproval.json();
  expect(await (await page.request.post(`${requestUrl}/approve`)).json()).toEqual(approval);
  expect(await (await page.request.get(`/api/orders/${source.id}`, { headers: rider })).json()).toMatchObject({
    totalCents: sourceOrder.totalCents,
    entries: [{ id: source.entryId, status: 'withdrawn' }],
  });
  const destination = await (await page.request.get(`/api/events/${target.id}/orders`)).json();
  expect(destination).toHaveLength(1);
  expect(destination[0]).toMatchObject({
    status: 'confirmed', totalCents: 0, entries: [{ id: approval.destinationEntryId, licenseReviewed: false }],
  });
  const status = await page.request.get(`/api/rider/order-entries/${source.entryId}/demo-deferral-requests`, { headers: rider });
  expect(status.status()).toBe(200);
  expect(await status.json()).toMatchObject({ status: 'approved', destinationOrderId: destination[0].id });
  expect((await page.request.post(`${requestUrl}/refund`, {
    headers: { Authorization: 'Bearer test:deferral-refund-other@example.test' },
  })).status()).toBe(404);
  expect((await page.request.post(`${requestUrl}/refund`)).status()).toBe(409);
  const withdrawal = await page.request.post(`/api/order-entries/${approval.destinationEntryId}/withdraw`, {
    data: { reason: 'Fictional rider withdrew from the destination' },
  });
  expect(withdrawal.status(), await withdrawal.text()).toBe(200);
  const response = await page.request.post(`${requestUrl}/refund`);
  expect(response.status(), await response.text()).toBe(200);
  const refund = await response.json();
  expect(await (await page.request.post(`${requestUrl}/refund`)).json()).toEqual(refund);
  const sourceFunds = await (await page.request.get(`/api/orders/${source.id}/refunds`)).json();
  expect(sourceFunds.refunds).toEqual([expect.objectContaining({
    id: refund.refundId, entryId: source.entryId, amountCents: Math.round(sourceOrder.totalCents / 2), status: 'succeeded',
  })]);
  expect(await (await page.request.get(`/api/orders/${destination[0].id}/refunds`)).json()).toEqual({ payments: [], refunds: [] });
});

for (const settleWithdrawalFirst of [false, true]) {
  test(settleWithdrawalFirst
    ? 'a zero-dollar deferral settlement remains final after the destination is cancelled'
    : 'a recorded destination cancellation allows a full refund of the original purchase',
  { tag: '@smoke' }, async ({ page }) => {
    const { source, sourceOrder, target, requestUrl } = await requestDeferralForSettlement(page, 60);
    const approval = await page.request.post(`${requestUrl}/approve`);
    expect(approval.status(), await approval.text()).toBe(200);
    const { destinationEntryId } = await approval.json();
    const withdrawal = await page.request.post(`/api/order-entries/${destinationEntryId}/withdraw`, {
      data: { reason: 'Fictional rider withdrew from the destination' },
    });
    expect(withdrawal.status(), await withdrawal.text()).toBe(200);

    const refund = (reason: 'withdrawal' | 'organizer_cancellation') =>
      page.request.post(`${requestUrl}/refund`, { data: { reason } });
    const invalidTerms = await page.request.post(`${requestUrl}/refund`, { data: { reason: 'goodwill' } });
    expect(invalidTerms.status()).toBe(400);
    const uncancelled = await refund('organizer_cancellation');
    expect(uncancelled.status(), await uncancelled.text()).toBe(409);
    expect((await uncancelled.json()).error).toContain('recorded cancellation');
    if (settleWithdrawalFirst) {
      const settled = await refund('withdrawal');
      expect(settled.status(), await settled.text()).toBe(200);
      expect(await settled.json()).toEqual({ refundId: null });
    }

    const targetUrl = `/api/events/${target.id}`;
    const preview = await page.request.post(`${targetUrl}/cancellation-confirmation-preview`, { data: { scope: 'event' } });
    expect(preview.status(), await preview.text()).toBe(200);
    const { preview: { selection }, fingerprint } = await preview.json();
    const plan = await page.request.post(`${targetUrl}/cancellation-confirmations`, {
      data: {
        clientRequestId: 'deferral-destination-cancellation', selection, previewFingerprint: fingerprint,
        reason: 'Fictional destination cancellation', acknowledgePlanOnly: true,
      },
    });
    expect(plan.status(), await plan.text()).toBe(200);
    const { id: confirmationId } = await plan.json();
    const execution = await page.request.post(`${targetUrl}/cancellation-executions`, {
      data: { confirmationId, clientRequestId: 'deferral-destination-execution', acknowledgeSimulatedCancellation: true },
    });
    expect(execution.status(), await execution.text()).toBe(200);

    const unspecified = await page.request.post(`${requestUrl}/refund`);
    expect(unspecified.status(), await unspecified.text()).toBe(409);
    expect((await unspecified.json()).error).toContain('Choose withdrawal or organizer-cancellation terms');

    const originalTerms = settleWithdrawalFirst ? 'withdrawal' : 'organizer_cancellation';
    const alternateTerms = settleWithdrawalFirst ? 'organizer_cancellation' : 'withdrawal';
    const settled = await refund(originalTerms);
    expect(settled.status(), await settled.text()).toBe(200);
    const result = await settled.json();
    expect(result).toEqual({ refundId: settleWithdrawalFirst ? null : expect.any(String) });
    const retry = await refund(originalTerms);
    expect(retry.status(), await retry.text()).toBe(200);
    expect(await retry.json()).toEqual(result);
    const conflict = await refund(alternateTerms);
    expect(conflict.status(), await conflict.text()).toBe(409);
    expect((await conflict.json()).error).toContain('already settled under different terms');

    const ledger = await page.request.get(`/api/orders/${source.id}/refunds`);
    expect(ledger.status(), await ledger.text()).toBe(200);
    expect((await ledger.json()).refunds).toEqual(settleWithdrawalFirst ? [] : [expect.objectContaining({
      id: result.refundId, entryId: source.entryId, amountCents: sourceOrder.totalCents, status: 'succeeded',
    })]);
    if (settleWithdrawalFirst) {
      const requestId = requestUrl.split('/').pop();
      await withDb(async (client) => {
        const row = await client.query(
          'SELECT settlement_terms, settled_at IS NOT NULL AS settled FROM direct_deferral_requests WHERE id = $1',
          [requestId],
        );
        expect(row.rows).toEqual([{ settlement_terms: 'withdrawal', settled: true }]);
        await expect(client.query('UPDATE direct_deferral_requests SET settlement_terms = NULL WHERE id = $1', [requestId]))
          .rejects.toMatchObject({ code: '23514', constraint: 'complete_deferral_settlement' });
      });
    }
  });
}

test('an open withdrawal request blocks deferral approval', { tag: '@smoke' }, async ({ page }) => {
  const { source, target, rider, requestUrl } = await requestDeferralForSettlement(page, 7);
  const shown = await page.request.get(`/api/rider/order-entries/${source.entryId}/withdrawal`, { headers: rider });
  expect(shown.status(), await shown.text()).toBe(200);
  const preview = (await shown.json()).preview;
  const asked = await page.request.post(`/api/rider/order-entries/${source.entryId}/withdrawal-requests`, {
    headers: rider,
    data: {
      clientRequestId: `deferral-open-withdrawal-${source.entryId}`.slice(0, 64),
      reason: 'Fictional change of plans',
      expectedCategoryId: preview.categoryId,
      expectedReturnAs: preview.entitlement?.returnAs ?? null,
      expectedAmountCents: preview.entitlement?.amountCents ?? null,
    },
  });
  expect(asked.status(), await asked.text()).toBe(201);
  const restriction = 'The rider has an open withdrawal or transfer request for the original entry. Resolve it first.';
  const review = await page.request.get(requestUrl);
  expect(review.status(), await review.text()).toBe(200);
  expect(await review.json()).toMatchObject({ approvalRestrictions: [restriction] });
  const approval = await page.request.post(`${requestUrl}/approve`);
  expect(approval.status(), await approval.text()).toBe(409);
  expect((await approval.json()).error).toBe(restriction);
  expect(await (await page.request.get(`/api/orders/${source.id}`, { headers: rider })).json()).toMatchObject({
    entries: [{ id: source.entryId, status: 'confirmed' }],
  });
  expect(await (await page.request.get(`/api/events/${target.id}/orders`)).json()).toEqual([]);
});

test('a redeemed credit on the original purchase blocks deferral approval', async ({ page }) => {
  const { source, target, rider, requestUrl, sourceUrl } = await requestDeferralForSettlement(page, 7);
  const issued = await page.request.post(`${sourceUrl}/demo-credits`, {
    data: {
      requestId: `deferral-redeemed-${source.id}`.slice(0, 120),
      recipientOrderId: source.id,
      cents: 1000,
      expiresAt: '2030-10-01T00:00:00Z',
      reason: 'Fictional redeemed deferral credit',
    },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const creditId = (await issued.json()).id as string;
  await withDb(async (client) => {
    await client.query(`
      INSERT INTO rider_credit_reservations (credit_id, entry_id, reserved_cents, reserved_at, expires_at)
      VALUES ($1, $2, 1000, now(), now() + interval '2 days')
    `, [creditId, source.entryId]);
  });
  const held = await page.request.get(requestUrl);
  expect(held.status(), await held.text()).toBe(200);
  expect(await held.json()).toMatchObject({ sourcePaymentChecksPassed: true, approvalRestrictions: [] });

  await withDb(async (client) => {
    await client.query(
      'UPDATE rider_credit_reservations SET redeemed_at = reserved_at WHERE credit_id = $1 AND entry_id = $2',
      [creditId, source.entryId],
    );
  });
  const restriction = 'Reconcile the original payment before moving this entry.';
  const review = await page.request.get(requestUrl);
  expect(review.status(), await review.text()).toBe(200);
  expect(await review.json()).toMatchObject({
    sourcePaymentChecksPassed: false,
    approvalRestrictions: [],
  });
  const approval = await page.request.post(`${requestUrl}/approve`);
  expect(approval.status(), await approval.text()).toBe(409);
  expect((await approval.json()).error).toBe(restriction);
  expect(await (await page.request.get(`/api/orders/${source.id}`, { headers: rider })).json()).toMatchObject({
    entries: [{ id: source.entryId, status: 'confirmed' }],
  });
  expect(await (await page.request.get(`/api/events/${target.id}/orders`)).json()).toEqual([]);
});

type PriceChange = { effectiveFrom: string; cents: number };
type Category = {
  id: string;
  name: string;
  timingCode: string;
  raceId: string;
  cap: number | null;
  pricing: { baseCents: number; dayOfSurchargeCents: number; priceChanges: PriceChange[] };
  addendum?: { title: string; text: string } | null;
  eligibility?: { guardianRequired: boolean };
};
type EventConfig = {
  event: { name: string; isDemo: boolean; timeZone: string };
  registration: {
    waiverVersion: string;
    refundRules?: {
      tiers: { daysBefore: number; percent: number }[];
      returnAs: 'cash' | 'credit';
      organizerCancellation: 'full_refund' | 'credit' | 'rider_choice';
    } | null;
    refundPolicy?: string;
  };
  days: { id: string; date: string }[];
  races: { id: string; dayId: string }[];
  categories: Category[];
};

function category(config: EventConfig, timingCode: string) {
  const found = config.categories.find((item) => item.timingCode === timingCode);
  if (!found) throw new Error(`Missing ${timingCode}`);
  return found;
}

function raceDate(config: EventConfig, categoryId: string) {
  const selected = config.categories.find((item) => item.id === categoryId);
  const race = config.races.find((item) => item.id === selected?.raceId);
  const day = config.days.find((item) => item.id === race?.dayId);
  if (!day) throw new Error(`Missing race day for ${categoryId}`);
  return day.date;
}

function centsOn(selected: Category, onDate: string, raceDay: string) {
  let cents = selected.pricing.baseCents;
  for (const change of [...selected.pricing.priceChanges].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))) {
    if (change.effectiveFrom <= onDate) cents = change.cents;
  }
  if (onDate === raceDay && selected.pricing.dayOfSurchargeCents > 0) cents += selected.pricing.dayOfSurchargeCents;
  return cents;
}

function addDays(iso: string, days: number) {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function shiftDays(config: EventConfig, days: number) {
  for (const day of config.days) day.date = addDays(day.date, days);
}

async function publishCopy(page: Page, eventUrl: string, name: string, alter: (config: EventConfig) => void) {
  const copy = await page.request.post(`${eventUrl}/copy`, { data: { name } });
  expect(copy.status(), await copy.text()).toBe(201);
  const target = await copy.json();
  const config = structuredClone(target.config) as EventConfig;
  alter(config);
  const url = `/api/events/${target.id}`;
  const saved = await page.request.put(`${url}/config`, { data: { config, revision: target.revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  const published = await publishReviewed(page.request, url, { acknowledgeWarnings: true, acknowledgeCopiedReview: true });
  expect(published.status(), await published.text()).toBe(200);
  return { id: target.id as string, config };
}

function previewOf(api: APIRequestContext, entryId: string, payload: object, headers: Record<string, string>) {
  return api.post(`/api/rider/order-entries/${entryId}/demo-deferral-preview`, { headers, data: payload });
}

async function place(
  api: APIRequestContext,
  eventId: string,
  config: EventConfig,
  headers: Record<string, string>,
  email: string,
  ref: string,
  pay: boolean,
  selfRegistration = true,
  categoryCode = 'RR-M35-34',
) {
  const selected = category(config, categoryCode);
  const created = await api.post(`/api/rider/events/${eventId}/orders`, {
    headers,
    data: {
      clientRequestId: `deferral-${ref}-${eventId}`.slice(0, 64),
      ...(selfRegistration ? { selfRegistrationConfirmed: true } : {}),
      categoryIds: [selected.id],
      rider: {
        firstName: 'Fictional', lastName: 'Rider', email, team: '', racingAge: 40,
        licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
        collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0180' },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const order = await created.json();
  if (!pay) return { id: order.id as string, entryId: order.entries[0].id as string };
  const paid = await api.post(`/api/orders/${order.id}/payment`, {
    headers,
    data: { attemptId: `deferral-pay-${ref}-${eventId}`.slice(0, 64), outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  const confirmed = await paid.json();
  return { id: confirmed.id as string, entryId: confirmed.entries[0].id as string };
}
