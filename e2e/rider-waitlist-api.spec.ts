// @covers src/server/app.ts
// @covers src/server/waitlist.ts
import type { APIRequestContext, APIResponse } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

// The signed-in account lists the places it still holds and can give one up. Another account's place is not found.

type EventBody = { config: EventConfig; revision: number; entries: { categoryId: string }[] };

type Place = {
  id: string;
  eventId: string;
  eventName: string;
  categoryId: string;
  categoryName: string;
  firstName: string;
  lastName: string;
  status: string;
  position: number | null;
  offerExpiresAt: string | null;
  offerToken: string | null;
};

function masters(config: EventConfig) {
  const found = config.categories.find((row) => row.timingCode === 'RR-M35-34');
  expect(found, 'RR-M35-34').toBeTruthy();
  return found!;
}

async function read<T>(response: APIResponse): Promise<T> {
  const text = await response.text();
  expect(response.status(), text).toBeLessThan(500);
  return JSON.parse(text) as T;
}

async function eventBody(page: Page, eventId: string) {
  const response = await page.request.get(`/api/events/${eventId}`);
  expect(response.status()).toBe(200);
  return read<EventBody>(response);
}

async function updateEvent(page: Page, eventId: string, change: (config: EventConfig) => void) {
  const eventUrl = `/api/events/${eventId}`;
  const event = await eventBody(page, eventId);
  change(event.config);
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: event.config, revision: event.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true, acknowledgeImpact: true })).status()).toBe(200);
}

function joiner(firstName: string, email: string) {
  return {
    firstName,
    lastName: 'Lane',
    email,
    racingAge: 40,
    licenseCategory: '3' as const,
    licenseType: 'annual' as const,
    competitionClass: 'men' as const,
    collegiateDivision: null,
  };
}

function checkoutRider(firstName: string, email: string) {
  return {
    ...joiner(firstName, email),
    team: '',
    licenseNumber: '',
    guardian: null,
    emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
  };
}

async function join(request: APIRequestContext, eventId: string, categoryId: string, firstName: string, email: string) {
  const response = await request.post(`/api/rider/events/${eventId}/waitlist`, {
    data: { categoryId, ...joiner(firstName, email) },
  });
  const text = await response.text();
  expect(response.status(), text).toBe(201);
  return JSON.parse(text) as { id: string };
}

/** The account's places in one event. Other specs share these fictional accounts and leave places in their own events. */
async function places(request: APIRequestContext, eventId: string) {
  const response = await request.get('/api/rider/waitlist');
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  return (JSON.parse(text) as Place[]).filter((place) => place.eventId === eventId);
}

test('an account lists only its own waitlist places, and giving up an offer frees that place', { tag: '@smoke' }, async ({ page, browser }, testInfo) => {
  const baseURL = testInfo.project.use.baseURL;
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  const seeded = await eventBody(page, eventId);
  const categoryId = masters(seeded.config).id;
  const taken = seeded.entries.filter((entry) => entry.categoryId === categoryId).length;
  expect(taken).toBeGreaterThan(0);
  await updateEvent(page, eventId, (config) => {
    const row = masters(config);
    row.cap = taken;
    row.waitlistEnabled = true;
    row.waitlistAutoOffer = false;
  });

  const ana = await join(page.request, eventId, categoryId, 'Ana', 'ana.lane.waitlist@example.test');
  const ben = await join(page.request, eventId, categoryId, 'Ben', 'ben.lane.waitlist@example.test');
  const other = await browser.newContext({
    baseURL,
    extraHTTPHeaders: { Authorization: 'Bearer test:another-parent@example.test' },
  });
  const signedOut = await browser.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    const cy = await join(other.request, eventId, categoryId, 'Cy', 'cy.lane.waitlist@example.test');
    const eventName = seeded.config.event.name;
    const categoryName = masters((await eventBody(page, eventId)).config).name;
    const waiting = (id: string, firstName: string, position: number): Place => ({
      id,
      eventId,
      eventName,
      categoryId,
      categoryName,
      firstName,
      lastName: 'Lane',
      status: 'waiting',
      position,
      offerExpiresAt: null,
      offerToken: null,
    });

    expect(await places(page.request, eventId)).toEqual([waiting(ana.id, 'Ana', 1), waiting(ben.id, 'Ben', 2)]);
    expect(await places(other.request, eventId)).toEqual([waiting(cy.id, 'Cy', 3)]);

    const signedOutList = await signedOut.request.get('/api/rider/waitlist');
    expect(signedOutList.status()).toBe(401);
    expect(await signedOutList.json()).toEqual({ error: 'Sign in to continue.' });
    const signedOutLeave = await signedOut.request.post(`/api/rider/waitlist/${ana.id}/leave`);
    expect(signedOutLeave.status()).toBe(401);
    expect(await signedOutLeave.json()).toEqual({ error: 'Sign in to continue.' });

    const missing = await page.request.post('/api/rider/waitlist/not-a-real-place/leave');
    const foreign = await other.request.post(`/api/rider/waitlist/${ana.id}/leave`);
    expect(missing.status()).toBe(404);
    expect(foreign.status()).toBe(404);
    const missingBody = await missing.json();
    expect(missingBody).toEqual({ error: 'Waitlist place not found.' });
    expect(await foreign.json()).toEqual(missingBody);
    expect(await places(page.request, eventId)).toEqual([waiting(ana.id, 'Ana', 1), waiting(ben.id, 'Ben', 2)]);

    await updateEvent(page, eventId, (config) => {
      const row = masters(config);
      row.cap = taken + 1;
      row.waitlistEnabled = true;
      row.waitlistAutoOffer = false;
    });
    const offered = await page.request.post(`/api/events/${eventId}/waitlist/${ana.id}/offer`);
    const offeredText = await offered.text();
    expect(offered.status(), offeredText).toBe(200);
    const offer = JSON.parse(offeredText) as { offerToken: string; offerExpiresAt: string };
    expect(offer.offerToken.length).toBeGreaterThanOrEqual(10);
    const held = await page.request.post(`/api/events/${eventId}/waitlist/${ben.id}/offer`);
    expect(held.status()).toBe(409);
    expect((await held.json()).error).toBe(`${categoryName} has no free place to offer. Raise its limit or wait until a place frees up.`);
    const removed: Place = {
      ...waiting(ana.id, 'Ana', 1),
      status: 'removed',
      position: null,
      offerExpiresAt: offer.offerExpiresAt,
    };
    expect(await places(page.request, eventId)).toEqual([
      { ...removed, status: 'offered', position: 1, offerToken: offer.offerToken },
      waiting(ben.id, 'Ben', 2),
    ]);

    const left = await page.request.post(`/api/rider/waitlist/${ana.id}/leave`);
    const leftText = await left.text();
    expect(left.status(), leftText).toBe(200);
    expect(JSON.parse(leftText)).toEqual(removed);
    const again = await page.request.post(`/api/rider/waitlist/${ana.id}/leave`);
    expect(again.status()).toBe(200);
    expect(await again.json()).toEqual(removed);

    const withdrawn = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: {
        clientRequestId: 'rider-waitlist-withdrawn',
        categoryIds: [categoryId],
        rider: checkoutRider('Ana', 'ana.lane.waitlist@example.test'),
        waiver: {
          version: seeded.config.registration.waiverVersion,
          read: true,
          agreed: true,
          signatureName: 'Ana Lane',
          signerRole: 'rider',
        },
        offerToken: offer.offerToken,
      },
    });
    expect(withdrawn.status()).toBe(404);
    expect(await withdrawn.json()).toEqual({ error: 'This waitlist offer was not found or was withdrawn.' });
    expect(await places(page.request, eventId)).toEqual([waiting(ben.id, 'Ben', 1)]);
    expect(await places(other.request, eventId)).toEqual([waiting(cy.id, 'Cy', 2)]);

    const next = await page.request.post(`/api/events/${eventId}/waitlist/${ben.id}/offer`);
    const nextText = await next.text();
    expect(next.status(), nextText).toBe(200);
    const nextOffer = JSON.parse(nextText) as { offerToken: string; offerExpiresAt: string };
    expect(await places(page.request, eventId)).toEqual([{
      ...waiting(ben.id, 'Ben', 1),
      status: 'offered',
      offerExpiresAt: nextOffer.offerExpiresAt,
      offerToken: nextOffer.offerToken,
    }]);

    const redeemed = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: {
        clientRequestId: 'rider-waitlist-redeem-ben',
        categoryIds: [categoryId],
        rider: checkoutRider('Ben', 'ben.lane.waitlist@example.test'),
        waiver: {
          version: seeded.config.registration.waiverVersion,
          read: true,
          agreed: true,
          signatureName: 'Ben Lane',
          signerRole: 'rider',
        },
        offerToken: nextOffer.offerToken,
      },
    });
    const redeemedText = await redeemed.text();
    expect(redeemed.status(), redeemedText).toBe(201);
    const orderId = (JSON.parse(redeemedText) as { id: string }).id;
    const paid = await page.request.post(`/api/orders/${orderId}/payment`, {
      data: { attemptId: 'rider-waitlist-pay-ben', outcome: 'success' },
    });
    expect(paid.status(), await paid.text()).toBe(200);

    expect(await places(page.request, eventId)).toEqual([]);
    const used = await page.request.post(`/api/rider/waitlist/${ben.id}/leave`);
    expect(used.status()).toBe(409);
    expect(await used.json()).toEqual({ error: 'This place was already used to register. See My registrations.' });
    expect(await places(other.request, eventId)).toEqual([waiting(cy.id, 'Cy', 1)]);
  } finally {
    await other.close();
    await signedOut.close();
  }
});

test('the rider list keeps a place while a later day is still ahead, and drops it once every day is past', async ({ page }) => {
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  const seeded = await eventBody(page, eventId);
  const categoryId = masters(seeded.config).id;
  const taken = seeded.entries.filter((entry) => entry.categoryId === categoryId).length;
  expect(taken).toBeGreaterThan(0);
  expect(seeded.config.days.length).toBeGreaterThan(1);
  await updateEvent(page, eventId, (config) => {
    const row = masters(config);
    row.cap = taken;
    row.waitlistEnabled = true;
    row.waitlistAutoOffer = false;
  });
  const ana = await join(page.request, eventId, categoryId, 'Nia', 'nia.lane.pastday@example.test');

  // One day still ahead: the place stays, even if the earlier day is already past.
  await updateEvent(page, eventId, (config) => {
    config.days.forEach((day, index) => {
      day.date = index === config.days.length - 1 ? '2035-06-15' : `2020-01-${String(index + 1).padStart(2, '0')}`;
    });
  });
  expect(await places(page.request, eventId)).toEqual([expect.objectContaining({ id: ana.id, status: 'waiting', position: 1 })]);

  await updateEvent(page, eventId, (config) => {
    config.days.forEach((day, index) => {
      day.date = `2020-03-${String(index + 1).padStart(2, '0')}`;
    });
  });
  expect(await places(page.request, eventId)).toEqual([]);

  const organizer = await page.request.get(`/api/events/${eventId}/waitlist`);
  expect(organizer.status()).toBe(200);
  const body = (await organizer.json()) as { entries: { id: string; status: string; position: number | null }[] };
  expect(body.entries.find((entry) => entry.id === ana.id)).toMatchObject({ id: ana.id, status: 'waiting', position: 1 });
});
