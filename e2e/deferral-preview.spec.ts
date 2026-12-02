// @covers src/server/deferralPreview.ts
// @covers src/server/app.ts
import type { APIRequestContext } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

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
  const unpaid = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'unpaid', false);
  const staffPlaced = await place(page.request, eventId, sourceConfig, rider, riderEmail, 'staff-placed', true, false);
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

type PriceChange = { effectiveFrom: string; cents: number };
type Category = {
  id: string;
  name: string;
  timingCode: string;
  raceId: string;
  cap: number | null;
  pricing: { baseCents: number; dayOfSurchargeCents: number; priceChanges: PriceChange[] };
};
type EventConfig = {
  event: { name: string; isDemo: boolean; timeZone: string };
  registration: { waiverVersion: string };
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
) {
  const selected = category(config, 'RR-M35-34');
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
