// @covers src/server/app.ts
// @covers src/server/startlists.ts
// @covers src/shared/timeTrial.ts
// @covers src/web/StartLists.tsx
// @covers src/web/Register.tsx
import { parseCsv } from '../src/shared/csv';
import type { EventConfig } from '../src/shared/schema';
import type { APIResponse } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// An organizer's own time-trial start order (owner decision, November 29, 2026). Listed riders go first, in that
// order; anyone left out follows the default (category schedule, then registration time). The order can be replaced
// until the start list is locked. After the lock, riders keep the times they were sent.

const ROAD = 'Saturday road race';
const GROUP = 'Masters 50+ and 60+';
const LOCKED = 'This start list is locked, so the start order can no longer change. Riders have the locked times.';
const NOT_IN_GROUP = 'The start order can list only confirmed riders in this start group.';

type Rider = { firstName: string; lastName: string; email: string; racingAge: number; licenseCategory: '3' | '4' };
type Spot = Rider & { orderId: string; entryId: string };
type Row = { time: string; rider: string };

const drew: Rider = { firstName: 'Drew', lastName: 'Midnight', email: 'drew.tt-order@example.test', racingAge: 62, licenseCategory: '3' };
const casey: Rider = { firstName: 'Casey', lastName: 'Night', email: 'casey.tt-order@example.test', racingAge: 55, licenseCategory: '4' };
const avery: Rider = { firstName: 'Avery', lastName: 'Early', email: 'avery.tt-order@example.test', racingAge: 52, licenseCategory: '3' };
const blake: Rider = { firstName: 'Blake', lastName: 'Later', email: 'blake.tt-order@example.test', racingAge: 41, licenseCategory: '3' };
const held: Rider = { firstName: 'Held', lastName: 'Out', email: 'held.tt-order@example.test', racingAge: 54, licenseCategory: '3' };

const blakeRow: Row = { time: '9:30:00 AM', rider: 'Later, Blake' };
const byDefault: Row[] = [
  blakeRow,
  { time: '9:35:00 AM', rider: 'Night, Casey' },
  { time: '9:35:30 AM', rider: 'Early, Avery' },
  { time: '9:36:00 AM', rider: 'Midnight, Drew' },
];
const drewFirst: Row[] = [
  blakeRow,
  { time: '9:35:00 AM', rider: 'Midnight, Drew' },
  { time: '9:35:30 AM', rider: 'Night, Casey' },
  { time: '9:36:00 AM', rider: 'Early, Avery' },
];
const drewThenAvery: Row[] = [
  blakeRow,
  { time: '9:35:00 AM', rider: 'Midnight, Drew' },
  { time: '9:35:30 AM', rider: 'Early, Avery' },
  { time: '9:36:00 AM', rider: 'Night, Casey' },
];
// Drew's saved place is skipped once he is withdrawn; Avery, who was placed after him, keeps the first time.
const afterDrewWithdraws: Row[] = [
  blakeRow,
  { time: '9:35:00 AM', rider: 'Early, Avery' },
  { time: '9:35:30 AM', rider: 'Night, Casey' },
];

type Field = {
  eventId: string;
  organizationId: string;
  roadId: string;
  critId: string;
  mastersGroupId: string;
  critGroupId: string;
  orderUrl: string;
  drew: Spot;
  casey: Spot;
  avery: Spot;
  blake: Spot;
  held: Spot | null;
};

/** Demo weekend whose road race is a time trial, with Masters 50+ and 60+ sharing a 9:35 start, 30 seconds apart. */
async function publishedField(page: Page, withHeld: boolean): Promise<Field> {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId, organizationId } = await created.json() as { eventId: string; organizationId: string };
  const eventUrl = `/api/events/${eventId}`;
  const current = await (await page.request.get(eventUrl)).json() as { revision: number; config: EventConfig };
  const config = current.config;
  const road = config.races.find((race) => race.name === ROAD);
  const crit = config.races.find((race) => race.name === 'Sunday criterium');
  expect(road, ROAD).toBeTruthy();
  expect(crit, 'Sunday criterium').toBeTruthy();
  road!.discipline = 'time_trial';
  const m50 = category(config, 'RR-M50');
  const m60 = category(config, 'RR-M60');
  const m35 = category(config, 'RR-M35-34');
  const critCategory = category(config, 'CR-45');
  const mastersGroup = config.startGroups.find((group) => group.id === m50.startGroupId);
  const critGroup = config.startGroups.find((group) => group.id === critCategory.startGroupId);
  expect(mastersGroup?.name).toBe(GROUP);
  expect(mastersGroup?.id).toBe(m60.startGroupId);
  expect(mastersGroup?.startTime).toBe('09:35');
  expect(config.startGroups.find((group) => group.id === m35.startGroupId)?.startTime).toBe('09:30');
  for (const group of config.startGroups) {
    if (group.raceId === road!.id && group.intervalSeconds == null) group.intervalSeconds = 30;
  }
  const saved = await page.request.put(`${eventUrl}/config`, { data: { config, revision: current.revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);

  const waiver = config.registration.waiverVersion;
  // Drew registers first. The default still starts him last, because Masters 60+ follows Masters 50+.
  const drewSpot = await enter(page, eventId, m60.id, drew, waiver, true);
  const caseySpot = await enter(page, eventId, m50.id, casey, waiver, true);
  const averySpot = await enter(page, eventId, m50.id, avery, waiver, true);
  const blakeSpot = await enter(page, eventId, m35.id, blake, waiver, true);
  const heldSpot = withHeld ? await enter(page, eventId, m50.id, held, waiver, false) : null;

  return {
    eventId,
    organizationId,
    roadId: road!.id,
    critId: crit!.id,
    mastersGroupId: mastersGroup!.id,
    critGroupId: critGroup!.id,
    orderUrl: `/api/events/${eventId}/start-lists/${road!.id}/time-trial-order`,
    drew: drewSpot,
    casey: caseySpot,
    avery: averySpot,
    blake: blakeSpot,
    held: heldSpot,
  };
}

function category(config: EventConfig, code: string) {
  const found = config.categories.find((row) => row.timingCode === code);
  expect(found, code).toBeTruthy();
  return found!;
}

async function enter(page: Page, eventId: string, categoryId: string, rider: Rider, waiverVersion: string, pay: boolean): Promise<Spot> {
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `tt-order-${eventId}-${rider.email}`,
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
  const createdText = await created.text();
  expect(created.status(), createdText).toBe(201);
  const createdBody = JSON.parse(createdText) as { id: string; entries: { id: string; status: string }[] };
  expect(createdBody.entries).toHaveLength(1);
  if (!pay) {
    expect(createdBody.entries[0].status).toBe('held');
    return { ...rider, orderId: createdBody.id, entryId: createdBody.entries[0].id };
  }
  const paid = await page.request.post(`/api/orders/${createdBody.id}/payment`, { data: { attemptId: `tt-order-pay-${eventId}-${rider.email}`, outcome: 'success' } });
  const paidText = await paid.text();
  expect(paid.status(), paidText).toBe(200);
  const paidBody = JSON.parse(paidText) as { entries: { id: string; status: string }[] };
  expect(paidBody.entries[0].status).toBe('confirmed');
  return { ...rider, orderId: createdBody.id, entryId: paidBody.entries[0].id };
}

async function showStartList(page: Page, eventId: string) {
  const target = `/#/events/${eventId}/startlists`;
  if (page.url().includes(target)) await page.reload();
  else await page.goto(target);
  await expect(page.getByRole('heading', { name: 'Start lists and timer export', exact: true })).toBeVisible();
  await page.getByRole('radio', { name: ROAD, exact: true }).check();
}

async function expectOrder(page: Page, order: Row[]) {
  const rows = page.getByRole('region', { name: `${ROAD} start list` }).locator('tbody tr');
  await expect(rows).toHaveCount(order.length);
  for (const [i, expected] of order.entries()) {
    await expect(rows.nth(i).locator('td').nth(0)).toHaveText(expected.time);
    await expect(rows.nth(i).locator('td').nth(5)).toContainText(expected.rider);
  }
}

async function putOrder(page: Page, field: Field, entryIds: string[], headers?: Record<string, string>) {
  return page.request.put(field.orderUrl, { headers, data: { startGroupId: field.mastersGroupId, entryIds } });
}

async function expectRefusal(response: APIResponse, status: number, message: string) {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  expect(JSON.parse(body)).toMatchObject({ error: message });
}

async function downloadCsv(page: Page, linkName: string, matches: (url: string) => boolean) {
  const response = page.waitForResponse((hit) => hit.request().method() === 'GET' && matches(hit.url()));
  await page.getByRole('link', { name: linkName, exact: true }).click();
  const done = await response;
  const body = await done.text();
  expect(done.status(), body).toBe(200);
  return parseCsv(body);
}

function groupTimes(table: string[][], group: string) {
  const [header, ...rows] = table;
  const time = header.indexOf('start_time');
  const groupColumn = header.indexOf('start_group');
  const first = header.indexOf('first_name');
  const last = header.indexOf('last_name');
  expect(time).toBeGreaterThanOrEqual(0);
  return rows.filter((row) => row[groupColumn] === group).map((row) => ({ rider: `${row[first]} ${row[last]}`, time: row[time] }));
}

test('an organizer start order changes who goes when, and a lock keeps those times', { tag: '@smoke' }, async ({ page }) => {
  const field = await publishedField(page, false);
  await showStartList(page, field.eventId);
  await expect(page.getByRole('heading', { name: `${ROAD} · 4 riders` })).toBeVisible();
  await expectOrder(page, byDefault);

  expect((await putOrder(page, field, [field.drew.entryId])).status()).toBe(200);
  await showStartList(page, field.eventId);
  await expectOrder(page, drewFirst);

  // An empty list clears the organizer's order and returns the default.
  expect((await putOrder(page, field, [])).status()).toBe(200);
  await showStartList(page, field.eventId);
  await expectOrder(page, byDefault);

  // Drew, then Avery. Casey was not listed, so Casey follows them.
  const placed = await putOrder(page, field, [field.drew.entryId, field.avery.entryId]);
  const placedText = await placed.text();
  expect(placed.status(), placedText).toBe(200);
  await showStartList(page, field.eventId);
  await expectOrder(page, drewThenAvery);
  const live = await downloadCsv(page, `Download ${ROAD} CSV`, (url) => url.includes(`/start-lists/${field.roadId}/csv`) && !url.includes('snapshot='));
  expect(groupTimes(live, GROUP)).toEqual([
    { rider: 'Drew Midnight', time: '09:35:00' },
    { rider: 'Avery Early', time: '09:35:30' },
    { rider: 'Casey Night', time: '09:36:00' },
  ]);
  expect(groupTimes(live, 'Masters 35+ Cat 3/4')).toEqual([{ rider: 'Blake Later', time: '09:30:00' }]);

  const withdrawn = await page.request.post(`/api/order-entries/${field.drew.entryId}/withdraw`, { data: { reason: 'Fictional rider scratched before the start list was locked' } });
  expect(withdrawn.status(), await withdrawn.text()).toBe(200);
  await showStartList(page, field.eventId);
  await expect(page.getByRole('heading', { name: `${ROAD} · 3 riders` })).toBeVisible();
  await expectOrder(page, afterDrewWithdraws);

  // The rider does not see the new time until the organizer locks the list.
  await page.goto(`/#/orders/${field.avery.orderId}`);
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
  await expect(page.getByText(`${ROAD} · your start time is set when the organizer locks the start list`, { exact: true })).toBeVisible();
  await expect(page.getByText(/your start \d/)).toHaveCount(0);

  await showStartList(page, field.eventId);
  await page.getByRole('button', { name: 'Lock start list', exact: true }).click();
  await expect(page.getByText(`Locked ${ROAD} at snapshot v1 (3 riders).`)).toBeVisible();

  await expectRefusal(await putOrder(page, field, [field.casey.entryId, field.avery.entryId]), 409, LOCKED);
  await showStartList(page, field.eventId);
  await expectOrder(page, afterDrewWithdraws);
  await expect(page.getByText('No revisions yet.')).toBeVisible();
  const lockedFile = await downloadCsv(page, 'Download the locked list', (url) => url.includes(`/start-lists/${field.roadId}/csv`) && url.includes('snapshot=1'));
  expect(groupTimes(lockedFile, GROUP)).toEqual([
    { rider: 'Avery Early', time: '09:35:00' },
    { rider: 'Casey Night', time: '09:35:30' },
  ]);
  expect(groupTimes(lockedFile, 'Masters 35+ Cat 3/4')).toEqual([{ rider: 'Blake Later', time: '09:30:00' }]);

  await page.goto(`/#/orders/${field.avery.orderId}`);
  await expect(page.getByText(`${ROAD} · your start 9:35:00 AM`, { exact: true })).toBeVisible();
  await page.goto(`/#/orders/${field.casey.orderId}`);
  await expect(page.getByText(`${ROAD} · your start 9:35:30 AM`, { exact: true })).toBeVisible();
});

test('a time-trial start order refuses a bad list, a mass start, and a volunteer', async ({ page }) => {
  const field = await publishedField(page, true);
  expect(field.held, 'held rider').toBeTruthy();

  await expectRefusal(await putOrder(page, field, [field.drew.entryId, field.drew.entryId]), 400, 'Each rider can appear once in the start order.');
  await expectRefusal(await putOrder(page, field, [field.blake.entryId]), 400, NOT_IN_GROUP);
  await expectRefusal(await putOrder(page, field, [field.held!.entryId]), 400, NOT_IN_GROUP);
  await expectRefusal(await putOrder(page, field, ['oe_not_in_group']), 400, NOT_IN_GROUP);
  await expectRefusal(
    await page.request.put(field.orderUrl, { data: { entryIds: [field.drew.entryId] } }),
    400,
    'Some fields are not valid.',
  );
  await expectRefusal(
    await page.request.put(`/api/events/${field.eventId}/start-lists/${field.roadId}/time-trial-order`, { data: { startGroupId: field.critGroupId, entryIds: [] } }),
    404,
    'That start group is not in this race.',
  );
  await expectRefusal(
    await page.request.put(`/api/events/${field.eventId}/start-lists/${field.critId}/time-trial-order`, { data: { startGroupId: field.critGroupId, entryIds: [] } }),
    409,
    'Only a time trial has a rider-by-rider start order.',
  );

  const volunteer = 'order.volunteer@example.test';
  const added = await page.request.post(`/api/organizations/${field.organizationId}/members`, { data: { email: volunteer, role: 'check_in_volunteer' } });
  expect(added.status(), await added.text()).toBeLessThan(300);
  await expectRefusal(
    await putOrder(page, field, [field.drew.entryId], { Authorization: `Bearer test:${volunteer}` }),
    403,
    'Your role in this organization does not allow this.',
  );
  await expectRefusal(
    await putOrder(page, field, [field.drew.entryId], { Authorization: 'Bearer test:outsider.tt-order@example.test' }),
    404,
    'Event not found.',
  );

  await showStartList(page, field.eventId);
  await expect(page.getByRole('heading', { name: `${ROAD} · 4 riders` })).toBeVisible();
  await expectOrder(page, byDefault);
});
