// @covers src/server/orders.ts
// @covers src/server/checkin.ts
// @covers src/web/Register.tsx
// @covers src/web/api.ts
// @covers src/web/CheckIn.tsx
// @covers src/web/Roster.tsx
// @covers src/shared/format.ts
import type { EventConfig } from '../src/shared/schema';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// A rider sees their own time-trial start time only after that race's start list is locked (owner decision,
// November 29, 2026). Before the lock, the registration says the time is set when the organizer locks the list.
// A locked rider with no time (their turn would fall after midnight) is told to ask the organizer. Check-in and
// the fallback roster show the same per-rider clock. A mass-start race keeps its group time.

const ROAD = 'Saturday road race';
const CRIT = 'Sunday criterium';

type Rider = { firstName: string; lastName: string; email: string; racingAge: number; licenseCategory: '3' | '4' };

const avery: Rider = { firstName: 'Avery', lastName: 'Early', email: 'avery.tt-rider@example.test', racingAge: 40, licenseCategory: '3' };
const blake: Rider = { firstName: 'Blake', lastName: 'Later', email: 'blake.tt-rider@example.test', racingAge: 41, licenseCategory: '3' };
const casey: Rider = { firstName: 'Casey', lastName: 'Night', email: 'casey.tt-rider@example.test', racingAge: 30, licenseCategory: '4' };
const drew: Rider = { firstName: 'Drew', lastName: 'Midnight', email: 'drew.tt-rider@example.test', racingAge: 31, licenseCategory: '4' };
const erin: Rider = { firstName: 'Erin', lastName: 'Crit', email: 'erin.tt-rider@example.test', racingAge: 32, licenseCategory: '4' };

/** Demo weekend with the road race run as a time trial: 30 seconds apart from 9:30, and a 23:59 group 60 seconds apart. */
async function publishedTimeTrial(page: Page) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const current = await (await page.request.get(eventUrl)).json() as { revision: number; config: EventConfig };
  const config = current.config;
  const road = config.races.find((race) => race.name === ROAD);
  const crit = config.races.find((race) => race.name === CRIT);
  expect(road, ROAD).toBeTruthy();
  expect(crit, CRIT).toBeTruthy();
  road!.discipline = 'time_trial';
  const masters = category(config, 'RR-M35-34');
  const lateCategory = category(config, 'RR-45');
  const critCategory = category(config, 'CR-45');
  const mastersGroup = config.startGroups.find((group) => group.id === masters.startGroupId);
  const lateGroup = config.startGroups.find((group) => group.id === lateCategory.startGroupId);
  const critGroup = config.startGroups.find((group) => group.id === critCategory.startGroupId);
  expect(mastersGroup?.startTime).toBe('09:30');
  expect(critGroup?.startTime).toBe('12:20');
  lateGroup!.startTime = '23:59';
  lateGroup!.intervalSeconds = 60;
  for (const group of config.startGroups) {
    if (group.raceId === road!.id && group.intervalSeconds == null) group.intervalSeconds = 30;
  }
  const saved = await page.request.put(`${eventUrl}/config`, { data: { config, revision: current.revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  return { eventId, eventUrl, roadId: road!.id, mastersGroupId: mastersGroup!.id, mastersId: masters.id, lateCategoryId: lateCategory.id, critCategoryId: critCategory.id };
}

function category(config: EventConfig, code: string) {
  const found = config.categories.find((row) => row.timingCode === code);
  expect(found, code).toBeTruthy();
  return found!;
}

async function enter(page: Page, eventId: string, categoryId: string, rider: Rider, waiverVersion: string) {
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `tt-rider-${eventId}-${rider.email}`,
    categoryIds: [categoryId],
    rider: {
      ...rider,
      team: '',
      licenseType: 'annual',
      competitionClass: 'men',
      collegiateDivision: null,
      guardian: null,
      emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    },
    waiver: { version: waiverVersion, read: true, agreed: true, signatureName: `${rider.firstName} ${rider.lastName}`, signerRole: 'rider' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json() as { id: string };
  const paid = await page.request.post(`/api/orders/${id}/payment`, { data: { attemptId: `tt-rider-pay-${eventId}-${rider.email}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  return id;
}

async function waiverVersion(page: Page, eventUrl: string) {
  const { config } = await (await page.request.get(eventUrl)).json() as { config: EventConfig };
  return config.registration.waiverVersion;
}

async function openOrder(page: Page, orderId: string) {
  await page.goto(`/#/orders/${orderId}`);
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
}

async function riderOnCheckIn(page: Page, eventId: string, day: 'Saturday' | 'Sunday', name: string) {
  await page.goto(`/#/events/${eventId}/check-in`);
  // A second visit to the same hash keeps the previous search. Reload so the day list starts clean.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Race-day check-in' })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Find a rider' });
  if (day === 'Sunday') {
    // The day's radio stays on the server's current day until that day's list returns, so click and wait.
    await page.getByRole('radiogroup', { name: 'Race day' }).getByRole('radio', { name: 'Sunday', exact: true }).click();
    await expect(page.getByRole('radio', { name: 'Sunday', exact: true })).toBeChecked();
    await expect(page.getByText(/\d+ riders on Sunday/)).toBeVisible();
  }
  await search.fill(name);
  await search.press('Enter');
  const detail = page.getByRole('region', { name: 'Rider check-in' });
  await expect(detail.getByRole('heading', { name, exact: true })).toBeVisible();
  return detail;
}

function rosterRow(page: Page, day: 'Saturday' | 'Sunday', name: string) {
  return page.getByRole('region', { name: `Roster for ${day}` }).locator('.roster__scroll').getByRole('row', { name });
}

test('a rider sees their time-trial start only after the lock, and a mass start keeps the group time', { tag: '@smoke' }, async ({ page }) => {
  const event = await publishedTimeTrial(page);
  const waiver = await waiverVersion(page, event.eventUrl);
  const averyId = await enter(page, event.eventId, event.mastersId, avery, waiver);
  const erinId = await enter(page, event.eventId, event.critCategoryId, erin, waiver);

  await openOrder(page, averyId);
  await expect(page.getByText('Saturday road race · your start time is set when the organizer locks the start list', { exact: true })).toBeVisible();
  await expect(page.getByText(/your start \d/)).toHaveCount(0);

  await openOrder(page, erinId);
  await expect(page.getByText('Sunday criterium · starts 12:20 PM', { exact: true })).toBeVisible();
  await expect(page.getByText('your start time is set when the organizer locks the start list')).toHaveCount(0);

  const averyCheckIn = await riderOnCheckIn(page, event.eventId, 'Saturday', 'Avery Early');
  await expect(averyCheckIn).toContainText('No start time');
  await expect(averyCheckIn).toContainText('Saturday road race');
  await expect(averyCheckIn).not.toContainText('9:30');

  await page.goto(`/#/events/${event.eventId}/roster`);
  await expect(page.getByRole('button', { name: 'Print roster' })).toBeEnabled();
  const averyRow = rosterRow(page, 'Saturday', 'Avery Early');
  await expect(averyRow).toContainText('No start time');
  await expect(averyRow).toContainText('RR-M35-34');
  await expect(averyRow).not.toContainText('9:30');
  const erinRow = rosterRow(page, 'Sunday', 'Erin Crit');
  await expect(erinRow).toContainText('12:20 PM');
  await expect(erinRow).toContainText('CR-45');
  await expect(erinRow).not.toContainText('12:20:00');

  const locked = await page.request.post(`/api/events/${event.eventId}/start-lists/${event.roadId}/lock`);
  expect(locked.status(), await locked.text()).toBeLessThan(300);

  await openOrder(page, averyId);
  await expect(page.getByText('Saturday road race · your start 9:30:00 AM', { exact: true })).toBeVisible();
  await expect(page.getByText('your start time is set when the organizer locks the start list')).toHaveCount(0);
  await expect(page.getByText('ask the organizer for your start time')).toHaveCount(0);

  await openOrder(page, erinId);
  await expect(page.getByText('Sunday criterium · starts 12:20 PM', { exact: true })).toBeVisible();

  const averyAfter = await riderOnCheckIn(page, event.eventId, 'Saturday', 'Avery Early');
  await expect(averyAfter).toContainText('9:30:00 AM');
  await expect(averyAfter).toContainText('Saturday road race');
  await expect(averyAfter).not.toContainText('No start time');

  const erinAfter = await riderOnCheckIn(page, event.eventId, 'Sunday', 'Erin Crit');
  await expect(erinAfter).toContainText('12:20 PM');
  await expect(erinAfter).toContainText('Sunday criterium');
  await expect(erinAfter).not.toContainText('12:20:00');

  await page.goto(`/#/events/${event.eventId}/roster`);
  await expect(rosterRow(page, 'Saturday', 'Avery Early')).toContainText('9:30:00 AM');
  await expect(rosterRow(page, 'Sunday', 'Erin Crit')).toContainText('12:20 PM');
});

test('a locked time trial with no clock tells the rider to ask, and a later lock replaces the time', async ({ page }) => {
  const event = await publishedTimeTrial(page);
  const waiver = await waiverVersion(page, event.eventUrl);
  await enter(page, event.eventId, event.mastersId, avery, waiver);
  const blakeId = await enter(page, event.eventId, event.mastersId, blake, waiver);
  const caseyId = await enter(page, event.eventId, event.lateCategoryId, casey, waiver);
  const drewId = await enter(page, event.eventId, event.lateCategoryId, drew, waiver);

  const locked = await page.request.post(`/api/events/${event.eventId}/start-lists/${event.roadId}/lock`);
  expect(locked.status(), await locked.text()).toBeLessThan(300);

  await openOrder(page, blakeId);
  await expect(page.getByText('Saturday road race · your start 9:30:30 AM', { exact: true })).toBeVisible();
  await openOrder(page, caseyId);
  await expect(page.getByText('Saturday road race · your start 11:59:00 PM', { exact: true })).toBeVisible();
  await openOrder(page, drewId);
  await expect(page.getByText('Saturday road race · ask the organizer for your start time', { exact: true })).toBeVisible();
  await expect(page.getByText('No start time')).toHaveCount(0);
  await expect(page.getByText(/your start \d/)).toHaveCount(0);

  const drewCheckIn = await riderOnCheckIn(page, event.eventId, 'Saturday', 'Drew Midnight');
  await expect(drewCheckIn).toContainText('No start time');
  await expect(drewCheckIn).toContainText('Saturday road race');
  await expect(drewCheckIn).not.toContainText(/\d:\d\d/);

  await page.goto(`/#/events/${event.eventId}/roster`);
  const drewRow = rosterRow(page, 'Saturday', 'Drew Midnight');
  await expect(drewRow).toContainText('No start time');
  await expect(drewRow).toContainText('RR-45');
  await expect(drewRow).not.toContainText(/\d:\d\d/);

  // The time the rider sees is the locked list. Widening the gap does not move them until the organizer locks again.
  const current = await (await page.request.get(event.eventUrl)).json() as { revision: number; config: EventConfig };
  const group = current.config.startGroups.find((row) => row.id === event.mastersGroupId);
  expect(group?.intervalSeconds).toBe(30);
  group!.intervalSeconds = 60;
  const stored = await page.request.put(`${event.eventUrl}/config`, { data: { config: current.config, revision: current.revision } });
  expect(stored.status(), await stored.text()).toBe(200);
  expect((await publishReviewed(page.request, event.eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);

  await openOrder(page, blakeId);
  await expect(page.getByText('Saturday road race · your start 9:30:30 AM', { exact: true })).toBeVisible();
  await expect(page.getByText('9:31:00 AM')).toHaveCount(0);
  const blakeCheckIn = await riderOnCheckIn(page, event.eventId, 'Saturday', 'Blake Later');
  await expect(blakeCheckIn).toContainText('9:30:30 AM');
  await expect(blakeCheckIn).not.toContainText('9:31:00 AM');
  await page.goto(`/#/events/${event.eventId}/roster`);
  await expect(rosterRow(page, 'Saturday', 'Blake Later')).toContainText('9:30:30 AM');

  const again = await page.request.post(`/api/events/${event.eventId}/start-lists/${event.roadId}/lock`);
  expect(again.status(), await again.text()).toBeLessThan(300);

  await openOrder(page, blakeId);
  await expect(page.getByText('Saturday road race · your start 9:31:00 AM', { exact: true })).toBeVisible();
  await expect(page.getByText('9:30:30 AM')).toHaveCount(0);
  await openOrder(page, drewId);
  await expect(page.getByText('Saturday road race · ask the organizer for your start time', { exact: true })).toBeVisible();
  const blakeAfter = await riderOnCheckIn(page, event.eventId, 'Saturday', 'Blake Later');
  await expect(blakeAfter).toContainText('9:31:00 AM');
  await expect(blakeAfter).not.toContainText('9:30:30 AM');
  await page.goto(`/#/events/${event.eventId}/roster`);
  await expect(rosterRow(page, 'Saturday', 'Blake Later')).toContainText('9:31:00 AM');
  await expect(rosterRow(page, 'Saturday', 'Drew Midnight')).toContainText('No start time');
});
