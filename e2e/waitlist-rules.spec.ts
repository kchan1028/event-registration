// @covers src/server/waitlist.ts
// @covers src/shared/riderIdentity.ts
// @covers src/server/liveRiderEntry.ts
import { expect, test, type Page } from './fixtures';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

// A full category with the waitlist on: shared-email places, an existing entry, and an offer checkout would refuse.

const CATEGORY = 'Masters 35+ Cat 3/4';
const FAMILY_EMAIL = 'family.waitlist@example.test';

type EventBody = { config: EventConfig; revision: number; entries: { categoryId: string }[] };
type NamedRider = { firstName: string; lastName: string; email: string };

function category(config: EventConfig) {
  const found = config.categories.find((row) => row.timingCode === 'RR-M35-34');
  expect(found, 'RR-M35-34').toBeTruthy();
  return found!;
}

async function eventBody(page: Page, eventId: string) {
  const response = await page.request.get(`/api/events/${eventId}`);
  expect(response.status()).toBe(200);
  return (await response.json()) as EventBody;
}

async function updateEvent(page: Page, eventId: string, change: (config: EventConfig) => void) {
  const eventUrl = `/api/events/${eventId}`;
  const event = await eventBody(page, eventId);
  change(event.config);
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: event.config, revision: event.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true, acknowledgeImpact: true })).status()).toBe(200);
}

async function fullWaitlist(page: Page) {
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  const event = await eventBody(page, eventId);
  const taken = event.entries.filter((entry) => entry.categoryId === category(event.config).id).length;
  expect(taken).toBeGreaterThan(0);
  await updateEvent(page, eventId, (config) => {
    const row = category(config);
    row.cap = taken;
    row.waitlistEnabled = true;
    row.waitlistAutoOffer = false;
  });
  return { eventId, categoryId: category((await eventBody(page, eventId)).config).id, taken };
}

function waitlistGroup(page: Page) {
  return page.getByRole('region', { name: 'Waitlists' }).getByRole('heading', { level: 4, name: CATEGORY, exact: true }).locator('..');
}

async function registerAndJoin(page: Page, eventId: string, rider: NamedRider, openForm: 'Join the waitlist' | 'Add another rider' = 'Join the waitlist') {
  // The join confirmation is page state. A repeat visit to the same address has to load again, or the last rider's place stays on screen.
  const target = `/#/register/${eventId}`;
  if (page.url().includes(target)) await page.reload();
  else await page.goto(target);
  await page.getByLabel('Racing age').fill('40');
  await page.getByLabel('License category').selectOption('3');
  await page.getByLabel('Competition class').selectOption({ label: 'Men' });
  // An account that already has a place in this category adds another rider.
  await page.getByRole('button', { name: openForm, exact: true }).click();
  const form = page.getByRole('form', { name: `Join the waitlist for ${CATEGORY}` });
  await form.getByLabel('First name').fill(rider.firstName);
  await form.getByLabel('Last name').fill(rider.lastName);
  await form.getByLabel('Email', { exact: true }).fill(rider.email);
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  return form;
}

function place(page: Page, position: number) {
  return page.getByRole('status').filter({ hasText: `You are number ${position} on the waitlist for ${CATEGORY}` });
}

test('riders who share an email and have different names each keep a place, and another account cannot use that email', { tag: '@smoke' }, async ({ page, browser }, testInfo) => {
  const { eventId } = await fullWaitlist(page);
  await registerAndJoin(page, eventId, { firstName: 'Ana', lastName: 'Family', email: FAMILY_EMAIL });
  await expect(place(page, 1)).toBeVisible();

  await registerAndJoin(page, eventId, { firstName: 'Ben', lastName: 'Family', email: FAMILY_EMAIL }, 'Add another rider');
  await expect(place(page, 2)).toBeVisible();

  // The same person, ignoring case and extra spaces, is the place they already have.
  await registerAndJoin(page, eventId, { firstName: ' ANA ', lastName: ' family ', email: FAMILY_EMAIL }, 'Add another rider');
  await expect(place(page, 1)).toBeVisible();

  await page.goto(`/#/events/${eventId}/registrations`);
  const line = waitlistGroup(page).locator('.order__name');
  await expect(line).toHaveCount(2);
  await expect(line.nth(0)).toContainText('1. Ana Family');
  await expect(line.nth(1)).toContainText('2. Ben Family');

  const email = 'another-parent@example.test';
  const context = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    extraHTTPHeaders: { Authorization: `Bearer test:${email}` },
  });
  try {
    await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const rider = await context.newPage();
    const form = await registerAndJoin(rider, eventId, { firstName: 'Cy', lastName: 'Family', email: FAMILY_EMAIL });
    await expect(form.getByRole('alert')).toHaveText('A rider with this email is already on the waitlist for this category.');
    await expect(place(rider, 1)).toHaveCount(0);
  } finally {
    await context.close();
  }

  await page.reload();
  await expect(waitlistGroup(page).locator('.order__name')).toHaveCount(2);
});

test('a rider who already holds a place in the category cannot join its waitlist, and a different rider on the same account can', async ({ page }) => {
  const { eventId, categoryId, taken } = await fullWaitlist(page);
  await updateEvent(page, eventId, (config) => {
    category(config).cap = taken + 1;
  });
  const held = {
    firstName: 'Pat',
    lastName: 'Held',
    email: 'held.waitlist@example.test',
    team: '',
    racingAge: 40,
    licenseCategory: '3' as const,
    licenseType: 'annual' as const,
    competitionClass: 'men' as const,
    collegiateDivision: null,
    guardian: null,
    emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
  };
  const { config } = await eventBody(page, eventId);
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
    data: {
      clientRequestId: `wl-hold-${eventId}`,
      categoryIds: [categoryId],
      rider: held,
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Held', signerRole: 'rider' },
    },
  });
  expect(created.status(), await created.text()).toBe(201);

  const form = await registerAndJoin(page, eventId, held);
  await expect(form.getByRole('alert')).toHaveText(`This rider already has an entry or checkout hold in ${CATEGORY}. Check My registrations or contact the organizer.`);

  await form.getByLabel('First name').fill('Robin');
  await form.getByLabel('Last name').fill('Kin');
  await form.getByLabel('Email', { exact: true }).fill('robin.kin.waitlist@example.test');
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  await expect(place(page, 1)).toBeVisible();

  await page.goto(`/#/events/${eventId}/registrations`);
  const group = waitlistGroup(page);
  await expect(group.locator('.order')).toHaveCount(1);
  await expect(group.locator('.order__name')).toContainText('1. Robin Kin');
  await expect(group.getByText('Pat Held')).toHaveCount(0);
});

test('an offer the rider could not check out with is refused and leaves them waiting', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, categoryId, taken } = await fullWaitlist(page);
  const joined = await page.request.post(`/api/rider/events/${eventId}/waitlist`, {
    data: {
      categoryId,
      firstName: 'Lane',
      lastName: 'Waiting',
      email: 'offer.waitlist@example.test',
      racingAge: 40,
      licenseCategory: '3',
      licenseType: 'annual',
      competitionClass: 'men',
      collegiateDivision: null,
    },
  });
  expect(joined.status(), await joined.text()).toBe(201);

  const refuse = async (message: string) => {
    await page.goto(`/#/events/${eventId}/registrations`);
    const group = waitlistGroup(page);
    const row = group.locator('.order', { hasText: 'Lane Waiting' });
    await row.getByRole('button', { name: 'Offer a place' }).click();
    await expect(page.getByRole('region', { name: 'Waitlists' }).getByRole('alert')).toHaveText(message);
    await page.reload();
    await expect(row.getByText('Waiting', { exact: true })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Offer a place' })).toBeVisible();
    await expect(group.getByText('Offer open', { exact: true })).toHaveCount(0);
  };

  // A free place is waiting. The refusal is the closed window, not a full field.
  await updateEvent(page, eventId, (config) => {
    config.registration.demoIgnoreWindows = false;
    const row = category(config);
    row.cap = taken + 1;
    row.registration = { opensAt: null, closesAt: '2020-01-01T09:00' };
  });
  await refuse(`This rider could not use an offer now. Registration for ${CATEGORY} closed Jan 1, 2020, 9:00 AM (America/Los_Angeles).`);

  await updateEvent(page, eventId, (config) => {
    config.registration.demoIgnoreWindows = false;
    const row = category(config);
    row.registration = { opensAt: null, closesAt: null };
    for (const path of row.eligibility.paths) path.licenseCategories = ['4'];
  });
  await refuse(`This rider could not use an offer now. The rider is no longer eligible for ${CATEGORY}: Cat 3 is not one of Cat 4.`);
});
