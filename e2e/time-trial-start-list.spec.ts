// @covers src/server/startlists.ts
// @covers src/shared/startlist.ts
// @covers src/shared/format.ts
// @covers src/shared/timeTrial.ts
import { parseCsv } from '../src/shared/csv';
import type { EventConfig } from '../src/shared/schema';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// A time trial's start list and timer export give each rider their own start time (owner decisions, November 29, 2026).
// A mass-start race keeps the group's clock. A rider whose turn would fall after midnight has no time. A saved snapshot
// keeps the times from when it was saved.

const ROAD = 'Saturday road race';
const CRIT = 'Sunday criterium';

type Rider = { firstName: string; lastName: string; email: string; racingAge: number; licenseCategory: '3' | '4' };

const avery: Rider = { firstName: 'Avery', lastName: 'Early', email: 'avery.tt-start@example.test', racingAge: 40, licenseCategory: '3' };
const blake: Rider = { firstName: 'Blake', lastName: 'Later', email: 'blake.tt-start@example.test', racingAge: 41, licenseCategory: '3' };
const casey: Rider = { firstName: 'Casey', lastName: 'Night', email: 'casey.tt-start@example.test', racingAge: 30, licenseCategory: '4' };
const drew: Rider = { firstName: 'Drew', lastName: 'Midnight', email: 'drew.tt-start@example.test', racingAge: 31, licenseCategory: '4' };
const erin: Rider = { firstName: 'Erin', lastName: 'Crit', email: 'erin.tt-start@example.test', racingAge: 32, licenseCategory: '4' };
const fran: Rider = { firstName: 'Fran', lastName: 'Crit', email: 'fran.tt-start@example.test', racingAge: 33, licenseCategory: '4' };
const held: Rider = { firstName: 'Held', lastName: 'Out', email: 'held.tt-start@example.test', racingAge: 42, licenseCategory: '3' };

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

  await enter(page, eventId, masters.id, avery, config.registration.waiverVersion, true);
  await enter(page, eventId, masters.id, blake, config.registration.waiverVersion, true);
  await enter(page, eventId, lateCategory.id, casey, config.registration.waiverVersion, true);
  await enter(page, eventId, lateCategory.id, drew, config.registration.waiverVersion, true);
  await enter(page, eventId, critCategory.id, erin, config.registration.waiverVersion, true);
  await enter(page, eventId, critCategory.id, fran, config.registration.waiverVersion, true);
  await enter(page, eventId, masters.id, held, config.registration.waiverVersion, false);

  return { eventId, eventUrl, roadId: road!.id, critId: crit!.id, mastersGroupId: mastersGroup!.id };
}

function category(config: EventConfig, code: string) {
  const found = config.categories.find((row) => row.timingCode === code);
  expect(found, code).toBeTruthy();
  return found!;
}

async function enter(page: Page, eventId: string, categoryId: string, rider: Rider, waiverVersion: string, pay: boolean) {
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `tt-start-${eventId}-${rider.email}`,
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
  if (!pay) return;
  const { id } = await created.json() as { id: string };
  const paid = await page.request.post(`/api/orders/${id}/payment`, { data: { attemptId: `tt-pay-${eventId}-${rider.email}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
}

async function downloadCsv(page: Page, linkName: string, matches: (url: string) => boolean) {
  const response = page.waitForResponse((hit) => hit.request().method() === 'GET' && matches(hit.url()));
  await page.getByRole('link', { name: linkName, exact: true }).click();
  const done = await response;
  const body = await done.text();
  expect(done.status(), body).toBe(200);
  return parseCsv(body);
}

function timesFor(table: string[][], race: string) {
  const [header, ...rows] = table;
  const time = header.indexOf('start_time');
  const raceColumn = header.indexOf('race');
  const first = header.indexOf('first_name');
  const last = header.indexOf('last_name');
  expect(time).toBeGreaterThanOrEqual(0);
  return rows.filter((row) => row[raceColumn] === race).map((row) => ({ rider: `${row[first]} ${row[last]}`, time: row[time] }));
}

const roadTimes = [
  { rider: 'Avery Early', time: '09:30:00' },
  { rider: 'Blake Later', time: '09:30:30' },
  { rider: 'Casey Night', time: '23:59:00' },
  { rider: 'Drew Midnight', time: '' },
];

const critTimes = [
  { rider: 'Erin Crit', time: '12:20' },
  { rider: 'Fran Crit', time: '12:20' },
];

test('a time trial start list gives each rider their own time, and a mass start keeps the group time', { tag: '@smoke' }, async ({ page }) => {
  const event = await publishedTimeTrial(page);
  await page.goto(`/#/events/${event.eventId}/startlists`);
  await expect(page.getByRole('heading', { name: 'Start lists and timer export', exact: true })).toBeVisible();
  await page.getByRole('radio', { name: ROAD, exact: true }).check();

  const roadList = page.getByRole('region', { name: `${ROAD} start list` });
  await expect(page.getByRole('heading', { name: `${ROAD} · 4 riders` })).toBeVisible();
  await expect(roadList.locator('tbody tr td:first-child')).toHaveText(['9:30:00 AM', '9:30:30 AM', '11:59:00 PM', 'No start time']);
  await expect(roadList.getByRole('row', { name: /Held Out/ })).toHaveCount(0);

  const roadFile = await downloadCsv(page, `Download ${ROAD} CSV`, (url) => url.includes(`/start-lists/${event.roadId}/csv`) && !url.includes('snapshot='));
  expect(timesFor(roadFile, ROAD)).toEqual(roadTimes);
  expect(roadFile.some((row) => row.join(',').includes('Held'))).toBe(false);

  const combined = await downloadCsv(page, 'All races in one CSV', (url) => url.includes('/start-lists/all/csv'));
  expect(timesFor(combined, ROAD)).toEqual(roadTimes);
  expect(timesFor(combined, CRIT)).toEqual(critTimes);

  await page.getByRole('radio', { name: CRIT, exact: true }).check();
  const critList = page.getByRole('region', { name: `${CRIT} start list` });
  await expect(page.getByRole('heading', { name: `${CRIT} · 2 riders` })).toBeVisible();
  await expect(critList.locator('tbody tr td:first-child')).toHaveText(['12:20 PM', '12:20 PM']);
  const critFile = await downloadCsv(page, `Download ${CRIT} CSV`, (url) => url.includes(`/start-lists/${event.critId}/csv`) && !url.includes('snapshot='));
  expect(timesFor(critFile, CRIT)).toEqual(critTimes);
});

test('a saved start list keeps each rider\'s time after the interval changes', async ({ page }) => {
  const event = await publishedTimeTrial(page);
  await page.goto(`/#/events/${event.eventId}/startlists`);
  await page.getByRole('radio', { name: ROAD, exact: true }).check();
  await page.getByRole('button', { name: 'Save snapshot', exact: true }).click();
  await expect(page.getByText(`Saved snapshot v1 of ${ROAD} with 4 riders.`)).toBeVisible();
  const saved = await downloadCsv(page, 'Download v1', (url) => url.includes(`/start-lists/${event.roadId}/csv`) && url.includes('snapshot=1'));
  expect(timesFor(saved, ROAD)).toEqual(roadTimes);

  const current = await (await page.request.get(event.eventUrl)).json() as { revision: number; config: EventConfig };
  const group = current.config.startGroups.find((row) => row.id === event.mastersGroupId);
  expect(group?.intervalSeconds).toBe(30);
  group!.intervalSeconds = 60;
  const stored = await page.request.put(`${event.eventUrl}/config`, { data: { config: current.config, revision: current.revision } });
  expect(stored.status(), await stored.text()).toBe(200);
  expect((await publishReviewed(page.request, event.eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Start lists and timer export', exact: true })).toBeVisible();
  const roadList = page.getByRole('region', { name: `${ROAD} start list` });
  await expect(roadList.locator('tbody tr td:first-child')).toHaveText(['9:30:00 AM', '9:31:00 AM', '11:59:00 PM', 'No start time']);
  await expect(page.getByRole('region', { name: 'Changes since snapshot v1' })).toContainText('Changed Blake Later: start time 09:30:30 → 09:31:00');
  await expect(page.getByRole('region', { name: 'Changes since snapshot v1' })).not.toContainText('Avery Early');

  const live = await downloadCsv(page, `Download ${ROAD} CSV`, (url) => url.includes(`/start-lists/${event.roadId}/csv`) && !url.includes('snapshot='));
  expect(timesFor(live, ROAD)).toEqual([
    { rider: 'Avery Early', time: '09:30:00' },
    { rider: 'Blake Later', time: '09:31:00' },
    { rider: 'Casey Night', time: '23:59:00' },
    { rider: 'Drew Midnight', time: '' },
  ]);
  const again = await downloadCsv(page, 'Download v1', (url) => url.includes(`/start-lists/${event.roadId}/csv`) && url.includes('snapshot=1'));
  expect(timesFor(again, ROAD)).toEqual(roadTimes);
});
