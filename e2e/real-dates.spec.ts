// @covers src/shared/calendar.ts
// @covers src/shared/coupons.ts
// @covers src/server/app.ts
import pg from 'pg';
import type { APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures';

/* A date or time zone that does not exist is refused when someone sends it.
 * A draft already stored with one still opens, so the date can be corrected.
 * A hidden NUL character is a refused save, not a server error. */

const DATE = 'Enter a date that exists.';
const ZONE = 'Choose a time zone from the list.';
const HIDDEN = 'The text contains a hidden character that cannot be saved. Remove it, or type the text again.';

function databaseUrl(): string {
  const url = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(url.hostname);
  return url.toString();
}

/** Writes a day the create and save checks would refuse, the way an older draft can already be stored. */
async function storeDayDate(eventId: string, date: string) {
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    const updated = await client.query(`UPDATE events SET draft_json = jsonb_set(draft_json, '{days,0,date}', to_jsonb($2::text)) WHERE id = $1 RETURNING draft_json #>> '{days,0,date}' AS date`, [eventId, date]);
    expect(updated.rows[0]?.date).toBe(date);
  } finally {
    await client.end();
  }
}

async function club(request: APIRequestContext, name: string) {
  const org = await (await request.post('/api/organizations', { data: { name } })).json();
  const create = (change: object = {}) => request.post(`/api/organizations/${org.id}/events`, {
    data: { name: `${name} race`, template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles', ...change },
  });
  return { create };
}

test('a new event accepts a real date and a time zone whose name contains digits, and refuses ones that do not exist', { tag: '@smoke' }, async ({ page }) => {
  const { create } = await club(page.request, 'Fictional Calendar Club');

  const leap = await create({ startDate: '2028-02-29', timeZone: 'EST5EDT' });
  expect(leap.status()).toBe(201);
  const created = await leap.json();
  expect(created.config.event.timeZone).toBe('EST5EDT');
  expect(created.config.days[0].date).toBe('2028-02-29');

  const pacific = await create({ timeZone: 'PST8PDT' });
  expect(pacific.status()).toBe(201);
  expect((await pacific.json()).config.event.timeZone).toBe('PST8PDT');

  const gmt = await create({ timeZone: 'Etc/GMT+8' });
  expect(gmt.status()).toBe(201);
  expect((await gmt.json()).config.event.timeZone).toBe('Etc/GMT+8');

  const missingDay = await create({ startDate: '2027-02-30' });
  expect(missingDay.status()).toBe(400);
  expect(await missingDay.json()).toEqual({ error: 'Some fields are not valid.', details: [{ path: 'startDate', message: DATE }] });

  const notLeap = await create({ startDate: '2027-02-29' });
  expect(notLeap.status()).toBe(400);
  expect((await notLeap.json()).details).toEqual([{ path: 'startDate', message: DATE }]);

  for (const timeZone of ['Mars/Olympus', '+05:00']) {
    const zone = await create({ timeZone });
    expect(zone.status(), timeZone).toBe(400);
    expect(await zone.json()).toEqual({ error: 'Some fields are not valid.', details: [{ path: 'timeZone', message: ZONE }] });
  }
});

test('saving a draft names every date and time zone that does not exist, and stores nothing', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const opened = await page.request.get(`/api/events/${eventId}`);
  expect(opened.status()).toBe(200);
  const event = await opened.json();
  const config = structuredClone(event.config);
  config.event.timeZone = 'Mars/Olympus';
  config.days[0].date = '2027-06-31';
  config.categories[0].registration = { opensAt: '2027-02-30T08:00', closesAt: '2027-04-31T08:00' };
  config.categories[0].pricing.priceChanges = [{ effectiveFrom: '2027-05-01', cents: 100 }, { effectiveFrom: '2027-05-32', cents: 200 }];

  const refused = await page.request.put(`/api/events/${eventId}/config`, { data: { revision: event.revision, config } });
  expect(refused.status()).toBe(400);
  const body = await refused.json();
  expect(body.details.map((detail: { path: string }) => detail.path)).toEqual([
    'config.event.timeZone',
    'config.days.0.date',
    'config.categories.0.registration.opensAt',
    'config.categories.0.registration.closesAt',
    'config.categories.0.pricing.priceChanges.1.effectiveFrom',
  ]);
  expect(body.details.every((detail: { message: string }) => detail.message === DATE || detail.message === ZONE)).toBe(true);

  const stored = await (await page.request.get(`/api/events/${eventId}`)).json();
  expect(stored.revision).toBe(event.revision);
  expect(stored.config).toEqual(event.config);
});

test('a draft stored with a date that does not exist still opens, and a real date saves', { tag: '@smoke' }, async ({ page }) => {
  const { create } = await club(page.request, 'Fictional Stored Date Club');
  const created = await create();
  expect(created.status()).toBe(201);
  const event = await created.json();
  await storeDayDate(event.id, '2027-02-30');

  await page.goto(`/#/events/${event.id}/setup`);
  await expect(page.getByRole('heading', { name: 'Event setup' })).toBeVisible();
  await expect(page.locator('.save')).toHaveText('All changes saved');
  expect((await (await page.request.get(`/api/events/${event.id}`)).json()).config.days[0].date).toBe('2027-02-30');

  await page.getByLabel('Date').fill('2027-02-28');
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect.poll(async () => (await (await page.request.get(`/api/events/${event.id}`)).json()).config.days[0].date).toBe('2027-02-28');
});

test('a coupon that starts or ends on a date that does not exist is refused', async ({ page }) => {
  const { create } = await club(page.request, 'Fictional Coupon Date Club');
  const event = await (await create()).json();
  const coupon = { kind: 'fixed', code: 'SPRING', amountCents: 500, categoryIds: [], validFrom: null, validUntil: null, maxRedemptions: null, maxPerRider: null };
  const post = (change: object) => page.request.post(`/api/events/${event.id}/coupons`, { data: { ...coupon, ...change } });

  for (const field of ['validFrom', 'validUntil']) {
    const refused = await post({ [field]: '2027-02-30T08:00' });
    expect(refused.status()).toBe(400);
    expect((await refused.json()).details).toEqual([{ path: field, message: DATE }]);
  }
  expect(await (await page.request.get(`/api/events/${event.id}/coupons`)).json()).toEqual([]);

  const saved = await post({ validFrom: '2027-02-28T08:00', validUntil: '2027-03-01T08:00' });
  expect(saved.status()).toBe(201);
  const body = await saved.json();
  expect(body.validFrom).toBe('2027-02-28T08:00');
  expect(body.validUntil).toBe('2027-03-01T08:00');
});

test('a hidden character is refused with a reason, and the draft saves once it is gone', async ({ page }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Hidden\u0000Club' } });
  expect(organization.status()).toBe(400);
  expect(await organization.json()).toEqual({ error: HIDDEN });

  const { create } = await club(page.request, 'Fictional Hidden Character Club');
  const event = await (await create()).json();
  const config = structuredClone(event.config);
  config.event.venue = 'Main\u0000Street';
  const refused = await page.request.put(`/api/events/${event.id}/config`, { data: { revision: event.revision, config } });
  expect(refused.status()).toBe(400);
  expect(await refused.json()).toEqual({ error: HIDDEN });
  expect((await (await page.request.get(`/api/events/${event.id}`)).json()).revision).toBe(event.revision);

  config.event.venue = 'Main Street';
  expect((await page.request.put(`/api/events/${event.id}/config`, { data: { revision: event.revision, config } })).status()).toBe(200);

  await page.goto(`/#/events/${event.id}/setup`);
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await page.getByLabel('Venue').fill('Park\u0000Road');
  await expect(page.locator('.save__detail')).toHaveText(HIDDEN);
  expect((await (await page.request.get(`/api/events/${event.id}`)).json()).config.event.venue).toBe('Main Street');

  await page.getByLabel('Venue').fill('Park Road');
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect.poll(async () => (await (await page.request.get(`/api/events/${event.id}`)).json()).config.event.venue).toBe('Park Road');
});
