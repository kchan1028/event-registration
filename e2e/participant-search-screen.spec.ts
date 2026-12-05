// @covers src/web/registrations/ParticipantSearch.tsx
// @covers src/web/Registrations.tsx
// @covers src/web/api.ts
// @covers src/server/app.ts
// @covers src/server/identity.ts
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

import type { EventConfig } from '../src/shared/schema';

type Rider = {
  firstName: string;
  lastName: string;
  email: string;
  team?: string;
  emergencyName?: string;
  licenseCategory?: string;
  licenseNumber?: string;
};

async function publishedDemo(request: APIRequestContext) {
  const demo = await request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const body = await demo.json() as { eventId: string; organizationId: string };
  const eventUrl = `/api/events/${body.eventId}`;
  expect((await publishReviewed(request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await request.get(eventUrl)).json() as { config: EventConfig };
  return { ...body, eventUrl, config };
}

async function place(request: APIRequestContext, eventId: string, config: EventConfig, ref: string, rider: Rider, paid: boolean, timingCode = 'RR-M35-34') {
  const category = config.categories.find((row) => row.timingCode === timingCode);
  expect(category, timingCode).toBeTruthy();
  const headers = { Authorization: `Bearer test:${rider.email}` };
  const result = await request.post(`/api/rider/events/${eventId}/orders`, {
    headers,
    data: {
      clientRequestId: `participant-search-screen-${ref}`,
      categoryIds: [category!.id],
      selfRegistrationConfirmed: true,
      rider: {
        firstName: rider.firstName, lastName: rider.lastName, email: rider.email, team: rider.team ?? '',
        licenseNumber: rider.licenseNumber ?? '', racingAge: 40, licenseCategory: rider.licenseCategory ?? '3', licenseType: 'annual', competitionClass: 'men',
        collegiateDivision: null, guardian: null,
        emergencyContact: { name: rider.emergencyName ?? 'Zelda Contactonly', phone: '555-555-0199' },
      },
      waiver: {
        version: config.registration.waiverVersion, read: true, agreed: true,
        signatureName: `${rider.firstName} ${rider.lastName}`, signerRole: 'rider',
      },
    },
  });
  expect(result.status(), await result.text()).toBe(201);
  const order = await result.json() as { id: string; orderNumber: string };
  if (paid) {
    expect((await request.post(`/api/orders/${order.id}/payment`, {
      headers, data: { attemptId: `participant-search-screen-paid-${ref}`, outcome: 'success' },
    })).status()).toBe(200);
  }
  return order;
}

function searchSection(page: Page) {
  return page.locator('details').filter({ has: page.getByText('Search participants across events', { exact: true }) });
}

test('an organizer finds a confirmed rider by name or team and skips an unpaid order', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, config } = await publishedDemo(page.request);
  const rider = { firstName: 'Nia', lastName: 'Searchbound', email: 'nia.searchbound@example.test', team: 'Veloteamunique', licenseNumber: 'FICT-1234' };
  const paid = await place(page.request, eventId, config, 'smoke-paid', rider, true);
  const held = await place(page.request, eventId, config, 'smoke-held', { ...rider, email: 'held.searchbound@example.test' }, false);

  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByText('Search participants across events', { exact: true }).click();
  const search = searchSection(page);
  const box = search.getByRole('searchbox', { name: 'Rider name' });
  const submit = search.getByRole('button', { name: 'Search participants' });
  await expect(box).toHaveAccessibleDescription('Enter at least three characters. Searches confirmed orders in this organization.');
  await expect(box).toHaveAttribute('maxLength', '100');
  await expect(submit).toBeDisabled();
  await box.fill('Ni');
  await expect(submit).toBeDisabled();
  await box.fill('searchbound nia');
  await submit.click();

  const matches = search.getByRole('list', { name: 'Matching orders' });
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(matches.getByRole('listitem')).toHaveCount(1);
  await expect(matches).toContainText(paid.orderNumber);
  await expect(matches).not.toContainText(held.orderNumber);
  await expect(matches).not.toContainText(rider.email);
  await expect(matches.getByText('Demo', { exact: true })).toBeVisible();
  await expect(matches.getByRole('link', { name: config.event.name })).toHaveAttribute('href', `#/events/${eventId}/registrations`);

  await box.fill('qqqnomatch');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('No confirmed orders matched.');
  await expect(matches).toHaveCount(0);

  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/participant-search', async (route) => {
    await gate;
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary failure' }) });
  });
  await box.fill('Searchbound');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('Searching participants…');
  await expect(submit).toBeDisabled();
  await expect(search.getByRole('list', { name: 'Matching orders' })).toHaveCount(0);
  release();
  await expect(search.getByRole('alert')).toHaveText('Temporary failure');
  await expect(search.getByRole('status')).toHaveCount(0);
  await page.unroute('**/participant-search');

  await submit.click();
  await expect(search.getByRole('alert')).toHaveCount(0);
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toContainText(paid.orderNumber);
  await expect(matches).toContainText('Nia Searchbound');
  await expect(matches).not.toContainText('Veloteamunique');
  await search.getByLabel('Search by').selectOption('team');
  await expect(matches).toHaveCount(0);
  const teamBox = search.getByRole('searchbox', { name: 'Team name' });
  await expect(teamBox).toHaveValue('');
  await expect(teamBox).toHaveAttribute('maxLength', '100');
  await expect(teamBox).toHaveAccessibleDescription('Enter at least three characters. Searches confirmed orders in this organization.');
  await expect(submit).toBeDisabled();
  await teamBox.fill('Ve');
  await expect(submit).toBeDisabled();
  await search.getByRole('searchbox', { name: 'Team name' }).fill('Veloteam');
  await submit.click();
  await expect(matches.getByRole('listitem')).toHaveCount(1);
  await expect(matches).toContainText('Veloteamunique');
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(matches.getByRole('listitem')).toContainText(`Nia Searchbound · Veloteamunique · ${paid.orderNumber}`);
  await expect(matches).not.toContainText(held.orderNumber);
  await expect(matches).not.toContainText(rider.email);
  await expect(matches.getByText('Demo', { exact: true })).toBeVisible();

  await page.route('**/participant-search', async (route) => {
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Enter a rider name or a team name.' }) });
  });
  await submit.click();
  await expect(search.getByRole('alert')).toHaveText('Enter a rider name or a team name.');
  await search.getByLabel('Search by').selectOption('name');
  await expect(search.getByRole('alert')).toHaveCount(0);
  await expect(search.getByRole('searchbox', { name: 'Rider name' })).toHaveValue('');
  await expect(matches).toHaveCount(0);
  await page.unroute('**/participant-search');

  const created = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Unpublished search event', template: 'road_race', startDate: '2027-04-04', timeZone: 'America/Los_Angeles' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json() as { id: string };
  await page.goto(`/#/events/${id}/registrations`);
  await expect(page.getByText('Riders can register once the event is published.')).toBeVisible();
  await expect(page.getByText('Search participants across events', { exact: true })).toHaveCount(0);
  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByText('Search participants across events', { exact: true }).click();
  await search.getByLabel('Search by').selectOption('licenseNumber');
  const license = search.getByRole('searchbox', { name: 'License number' });
  await expect(license).toHaveValue('');
  await expect(license).toHaveAccessibleDescription('Enter the full license number.');
  await expect(license).toHaveAttribute('maxLength', '30');
  await expect(submit).toBeDisabled();
  for (const value of ['---', '   ', '/']) {
    await license.fill(value);
    await expect(submit, value).toBeDisabled();
  }
  await license.fill('f');
  await expect(submit).toBeEnabled();
  await license.fill(`${'A'.repeat(31)}`);
  await expect(license).toHaveValue('A'.repeat(30));
  await search.getByRole('searchbox', { name: 'License number' }).fill('fict1234');
  await submit.click();
  await expect(matches).toContainText(paid.orderNumber);
  await expect(matches).not.toContainText('FICT-1234');
  await expect(matches.getByRole('listitem')).toHaveCount(1);
  await expect(matches).not.toContainText(held.orderNumber);
  await expect(matches).not.toContainText('FICT1234');
  await license.fill('  fict-1234  ');
  const postedLicense = page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/participant-search'));
  await submit.click();
  expect((await postedLicense).postDataJSON()).toEqual({ licenseNumber: 'fict-1234' });
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(matches).toContainText(paid.orderNumber);
  await expect(matches).not.toContainText('FICT-1234');
  await license.fill('FICT-9999');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('No confirmed orders matched.');
  await expect(matches).toHaveCount(0);

});

test('participant search shows the newest 25 confirmed orders', async ({ page }) => {
  test.setTimeout(90_000);
  const { eventId, eventUrl, config } = await publishedDemo(page.request);
  const orders = [];
  for (let i = 0; i < 26; i += 1) {
    const firstName = `Quota${String(i).padStart(2, '0')}`;
    orders.push(await place(page.request, eventId, config, `quota-${i}`, {
      firstName, lastName: 'Quotafound', email: `${firstName.toLowerCase()}@example.test`, licenseCategory: '4', team: 'Quotasquadunique',
    }, true, 'RR-45'));
  }
  const oldest = orders[0];
  const newest = orders[25];
  const searchUrl = `${eventUrl}/participant-search`;
  const capped = await page.request.post(searchUrl, { data: { name: 'Quotafound' } });
  expect(capped.status(), await capped.text()).toBe(200);
  const body = await capped.json() as { more: boolean; orders: { orderId: string; orderNumber: string }[] };
  expect(body.more).toBe(true);
  expect(body.orders).toHaveLength(25);
  expect(body.orders[0].orderId).toBe(newest.id);
  expect(body.orders.map((order) => order.orderId)).not.toContain(oldest.id);

  const narrowed = await page.request.post(searchUrl, { data: { name: 'Quota00' } });
  expect(await narrowed.json()).toEqual({
    more: false,
    orders: [expect.objectContaining({ orderId: oldest.id, orderNumber: oldest.orderNumber, riderName: 'Quota00 Quotafound' })],
  });

  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByText('Search participants across events', { exact: true }).click();
  const search = searchSection(page);
  await search.getByRole('searchbox', { name: 'Rider name' }).fill('Quotafound');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(search.getByRole('status')).toHaveText('Showing the newest 25 orders. Use more of the rider name to narrow your search.');
  const matches = search.getByRole('list', { name: 'Matching orders' });
  await expect(matches.getByRole('listitem')).toHaveCount(25);
  await expect(matches.getByRole('listitem').first()).toContainText(newest.orderNumber);
  await expect(matches).not.toContainText(oldest.orderNumber);
  await expect(matches).not.toContainText('Quotasquadunique');
  await search.getByLabel('Search by').selectOption('team');
  await expect(matches).toHaveCount(0);
  await search.getByRole('searchbox', { name: 'Team name' }).fill('Quotasquad');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(search.getByRole('status')).toHaveText('Showing the newest 25 orders. Use more of the team name to narrow your search.');
  await expect(matches.getByRole('listitem')).toHaveCount(25);
  await expect(matches.getByRole('listitem').first()).toContainText(newest.orderNumber);
  await expect(matches.getByRole('listitem').first()).toContainText('Quotasquadunique');
  await expect(matches).not.toContainText(oldest.orderNumber);

  await search.getByLabel('Search by').selectOption('categoryName');
  await expect(matches).toHaveCount(0);
  await search.getByRole('searchbox', { name: 'Category name' }).fill('Cat 4/5');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(search.getByRole('status')).toHaveText('Showing the newest 25 orders. Use more of the category name to narrow your search.');
  await expect(matches.getByRole('listitem')).toHaveCount(25);
  await expect(matches.getByRole('listitem').first()).toContainText(newest.orderNumber);
  await expect(matches).not.toContainText('Quotasquadunique');
  await expect(matches).not.toContainText(oldest.orderNumber);
});

test('participant search includes a confirmed order from another event in the organization', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page.request);
  const source = await (await page.request.get(eventUrl)).json() as { config: EventConfig };
  const created = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Second fictional event', template: 'road_race', startDate: '2027-04-04', timeZone: 'America/Los_Angeles' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const same = await created.json() as { id: string; revision: number };
  const copied = await page.request.put(`/api/events/${same.id}/config`, {
    data: {
      revision: same.revision,
      config: {
        ...source.config,
        event: { ...source.config.event, name: 'Second fictional event', isDemo: false },
        categories: source.config.categories.map((category) => ({
          ...category,
          name: category.timingCode === 'RR-M35-34' ? 'Fictional Category Masters' : category.name,
          registration: { ...category.registration, opensAt: null, closesAt: null },
        })),
      },
    },
  });
  expect(copied.status(), await copied.text()).toBe(200);
  expect((await publishReviewed(page.request, `/api/events/${same.id}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const secondConfig = (await (await page.request.get(`/api/events/${same.id}`)).json() as { config: EventConfig }).config;

  const rider = { firstName: 'Ada', lastName: 'Crossorg', email: 'ada.crossorg@example.test', team: 'Crossclubunique' };
  const here = await place(page.request, eventId, config, 'cross-here', rider, true);
  const there = await place(page.request, same.id, secondConfig, 'cross-there', { ...rider, email: 'ada.crossorg.there@example.test' }, true);
  const outside = await publishedDemo(page.request);
  const elsewhere = await place(page.request, outside.eventId, outside.config, 'cross-outside', { ...rider, email: 'ada.crossorg.outside@example.test' }, true);

  const found = await page.request.post(`${eventUrl}/participant-search`, { data: { name: 'crossorg ada' } });
  expect(found.status(), await found.text()).toBe(200);
  expect(await found.json()).toEqual({
    more: false,
    orders: [
      {
        orderId: there.id,
        eventId: same.id,
        eventName: 'Second fictional event',
        riderName: 'Ada Crossorg',
        eventDemo: false,
        orderNumber: there.orderNumber,
      },
      {
        orderId: here.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Ada Crossorg',
        eventDemo: true,
        orderNumber: here.orderNumber,
      },
    ],
  });

  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByText('Search participants across events', { exact: true }).click();
  const search = searchSection(page);
  await search.getByRole('searchbox', { name: 'Rider name' }).fill('crossorg ada');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(search.getByRole('status')).toHaveText('Found 2 confirmed orders.');
  const items = search.getByRole('list', { name: 'Matching orders' }).getByRole('listitem');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText(there.orderNumber);
  await expect(items.nth(0).getByRole('link', { name: 'Second fictional event' })).toHaveAttribute('href', `#/events/${same.id}/registrations`);
  await expect(items.nth(0).getByText('Demo', { exact: true })).toHaveCount(0);
  await expect(items.nth(1)).toContainText(here.orderNumber);
  await expect(items.nth(1).getByRole('link', { name: config.event.name })).toHaveAttribute('href', `#/events/${eventId}/registrations`);
  await expect(items.nth(1).getByText('Demo', { exact: true })).toBeVisible();
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(elsewhere.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(rider.email);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText('Crossclubunique');

  await search.getByLabel('Search by').selectOption('team');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toHaveCount(0);
  await search.getByRole('searchbox', { name: 'Team name' }).fill('crossclub');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(search.getByRole('status')).toHaveText('Found 2 confirmed orders.');
  const teamItems = search.getByRole('list', { name: 'Matching orders' }).getByRole('listitem');
  await expect(teamItems).toHaveCount(2);
  await expect(teamItems.nth(0)).toContainText(`Ada Crossorg · Crossclubunique · ${there.orderNumber}`);
  await expect(teamItems.nth(0).getByRole('link', { name: 'Second fictional event' })).toHaveAttribute('href', `#/events/${same.id}/registrations`);
  await expect(teamItems.nth(0).getByText('Demo', { exact: true })).toHaveCount(0);
  await expect(teamItems.nth(1)).toContainText(`Ada Crossorg · Crossclubunique · ${here.orderNumber}`);
  await expect(teamItems.nth(1).getByRole('link', { name: config.event.name })).toHaveAttribute('href', `#/events/${eventId}/registrations`);
  await expect(teamItems.nth(1).getByText('Demo', { exact: true })).toBeVisible();
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(elsewhere.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(rider.email);
  await expect(search.getByLabel('Search by').locator('option')).toHaveText(['Rider name', 'Team', 'Event name', 'Category name', 'Order reference', 'Bib number', 'License number']);
  await search.getByLabel('Search by').selectOption('orderNumber');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toHaveCount(0);
  const reference = search.getByRole('searchbox', { name: 'Order reference' });
  const submit = search.getByRole('button', { name: 'Search participants' });
  await expect(reference).toHaveValue('');
  await expect(reference).toHaveAccessibleDescription('Enter the full reference, including CR- or DEMO-.');
  await expect(reference).toHaveAttribute('maxLength', '100');
  await expect(submit).toBeDisabled();
  await reference.fill('CR');
  await expect(submit).toBeDisabled();
  await reference.fill(`  ${there.orderNumber.toLowerCase()}  `);
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(there.orderNumber);
  await expect(items.first()).toContainText('Ada Crossorg');
  await expect(items.first().getByRole('link', { name: 'Second fictional event' })).toHaveAttribute('href', `#/events/${same.id}/registrations`);
  await expect(items.first().getByText('Demo', { exact: true })).toHaveCount(0);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(here.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(elsewhere.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(rider.email);

  const wrongPrefix = `${there.orderNumber.startsWith('CR-') ? 'DEMO-' : 'CR-'}${there.orderNumber.slice(there.orderNumber.indexOf('-') + 1)}`;
  await reference.fill(wrongPrefix);
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('No confirmed orders matched.');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toHaveCount(0);

  await reference.fill('CR-ZZZZZZZZ');
  await submit.click();
  await expect(search.getByRole('alert')).toHaveText('Some fields are not valid.');
  await expect(search.getByRole('status')).toHaveCount(0);

  await reference.fill(` ${here.orderNumber.toLowerCase()} `);
  await submit.click();
  await expect(search.getByRole('alert')).toHaveCount(0);
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(here.orderNumber);
  await expect(items.first()).toContainText('Ada Crossorg');
  await expect(items.first().getByRole('link', { name: config.event.name })).toHaveAttribute('href', `#/events/${eventId}/registrations`);
  await expect(items.first().getByText('Demo', { exact: true })).toBeVisible();
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(there.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(rider.email);
  await search.getByLabel('Search by').selectOption('eventName');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toHaveCount(0);
  const eventName = search.getByRole('searchbox', { name: 'Event name' });
  await expect(eventName).toHaveValue('');
  await expect(eventName).toHaveAccessibleDescription('Enter at least three characters. Searches confirmed orders in this organization.');
  await expect(submit).toBeDisabled();
  await eventName.fill('ab');
  await expect(submit).toBeDisabled();
  await eventName.fill('Second fictional');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(there.orderNumber);
  await expect(items.first()).toContainText(`Ada Crossorg · ${there.orderNumber}`);
  await expect(items.first().getByRole('link', { name: 'Second fictional event' })).toHaveAttribute('href', `#/events/${same.id}/registrations`);
  await expect(items.first().getByText('Demo', { exact: true })).toHaveCount(0);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText('Crossclubunique');
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(here.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(elsewhere.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(rider.email);

  const current = await (await page.request.get(`/api/events/${same.id}`)).json() as { revision: number; config: EventConfig };
  // A draft rename stays unpublished, so the screen still finds and shows the published event name.
  const renamed = await page.request.put(`/api/events/${same.id}/config`, {
    data: {
      revision: current.revision,
      config: { ...current.config, event: { ...current.config.event, name: 'Harbor criterium unpublished' } },
    },
  });
  expect(renamed.status(), await renamed.text()).toBe(200);
  await eventName.fill('Harbor criterium');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('No confirmed orders matched.');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toHaveCount(0);
  await eventName.fill('Second fictional');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(there.orderNumber);
  await expect(items.first().getByRole('link', { name: 'Second fictional event' })).toHaveAttribute('href', `#/events/${same.id}/registrations`);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText('Harbor criterium unpublished');

  await search.getByLabel('Search by').selectOption('categoryName');
  const categoryName = search.getByRole('searchbox', { name: 'Category name' });
  await expect(categoryName).toHaveValue('');
  await expect(categoryName).toHaveAccessibleDescription('Enter at least three characters. Searches confirmed orders in this organization.');
  await expect(submit).toBeDisabled();
  await categoryName.fill('ab');
  await expect(submit).toBeDisabled();
  await categoryName.fill('Category Masters');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(there.orderNumber);
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(items.first()).toContainText(`Ada Crossorg · ${there.orderNumber}`);
  await expect(items.first().getByRole('link', { name: 'Second fictional event' })).toHaveAttribute('href', `#/events/${same.id}/registrations`);
  await expect(items.first().getByText('Demo', { exact: true })).toHaveCount(0);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(here.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(elsewhere.orderNumber);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText('Crossclubunique');
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText(rider.email);

  const drafted = await (await page.request.get(`/api/events/${same.id}`)).json() as { revision: number; config: EventConfig };
  const categoryDraft = await page.request.put(`/api/events/${same.id}/config`, {
    data: {
      revision: drafted.revision,
      config: {
        ...drafted.config,
        categories: drafted.config.categories.map((category) => (
          category.timingCode === 'RR-M35-34' ? { ...category, name: 'Unpublished Category Label' } : category
        )),
      },
    },
  });
  expect(categoryDraft.status(), await categoryDraft.text()).toBe(200);
  await categoryName.fill('Unpublished Category');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('No confirmed orders matched.');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toHaveCount(0);
  await categoryName.fill('Category Masters');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(there.orderNumber);
  await expect(items.first().getByRole('link', { name: 'Second fictional event' })).toHaveAttribute('href', `#/events/${same.id}/registrations`);
  await expect(search.getByRole('list', { name: 'Matching orders' })).not.toContainText('Unpublished Category Label');

});

test('cross-event bib search finds only an active assignment in the selected organization', { tag: '@smoke' }, async ({ page }) => {
  const prepare = async () => {
    const { eventId } = await publishedDemo(page.request);
    const url = `/api/events/${eventId}`;
    const seeded = await page.request.post(`${url}/check-in-demo-riders`);
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const settings = await page.request.put(`${url}/bib-settings`, {
      data: { scope: 'weekend', ranges: [{ scope: 'weekend', first: 7, last: 99 }] },
    });
    expect(settings.ok(), await settings.text()).toBe(true);
    const { dayId, riders } = await (await page.request.get(`${url}/check-in`)).json() as {
      dayId: string;
      riders: { orderId: string; name: string; result: { ready: boolean } }[];
    };
    const rider = riders.find((row) => row.result.ready);
    expect(rider).toBeTruthy();
    const orderId = rider!.orderId;
    const checkInUrl = `${url}/check-in/${orderId}`;
    const checkedIn = await page.request.post(checkInUrl, { data: { dayId, bib: 7 } });
    expect(checkedIn.ok(), await checkedIn.text()).toBe(true);
    return { eventId, url, orderId, riderName: rider!.name, dayId, checkInUrl };
  };

  const event = await prepare();
  const other = await prepare();
  const searchUrl = `${event.url}/participant-search`;
  const searchBib = (bib: number) => page.request.post(searchUrl, { data: { bib } });
  const initial = await searchBib(7);
  expect(initial.status(), await initial.text()).toBe(200);
  const initialResults = await initial.json() as { orders: { orderId: string; orderNumber: string }[] };
  expect(initialResults.orders.map((order) => order.orderId)).toEqual([event.orderId]);
  expect(initialResults.orders.map((order) => order.orderId)).not.toContain(other.orderId);
  expect((await searchBib(0)).status()).toBe(400);

  await page.goto(`/#/events/${event.eventId}/registrations`);
  await page.getByText('Search participants across events', { exact: true }).click();
  const search = searchSection(page);
  await search.getByLabel('Search by').selectOption('bib');
  const bib = search.getByRole('searchbox', { name: 'Bib number' });
  const submit = search.getByRole('button', { name: 'Search participants' });
  await expect(bib).toHaveAccessibleDescription('Enter the exact active bib number.');
  await expect(bib).toHaveAttribute('inputmode', 'numeric');
  await expect(bib).toHaveAttribute('maxLength', '100');
  await expect(submit).toBeDisabled();
  for (const value of ['0', '00000', '100000', '12a', '7.5']) {
    await bib.fill(value);
    await expect(submit, value).toBeDisabled();
  }
  await bib.fill('007');
  await expect(submit).toBeEnabled();
  const posted = page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/participant-search'));
  await submit.click();
  expect((await posted).postDataJSON()).toEqual({ bib: 7 });
  const matches = search.getByRole('list', { name: 'Matching orders' });
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(matches).toContainText(initialResults.orders[0].orderNumber);
  await expect(matches.getByRole('listitem')).toContainText(`${event.riderName} · ${initialResults.orders[0].orderNumber}`);
  await expect(matches.getByRole('link')).toHaveAttribute('href', `#/events/${event.eventId}/registrations`);
  await expect(matches.getByText('Demo', { exact: true })).toBeVisible();

  const data = { dayId: event.dayId, bib: 8, reason: 'Replace fictional bib', acknowledgeCheckedIn: true };
  const preview = await page.request.post(`${event.checkInUrl}/bib/preview`, { data });
  expect(preview.ok(), await preview.text()).toBe(true);
  const { fingerprint } = await preview.json();
  const changed = await page.request.post(`${event.checkInUrl}/bib`, { data: { ...data, fingerprint } });
  expect(changed.ok(), await changed.text()).toBe(true);
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('No confirmed orders matched.');
  await bib.fill('8');
  await submit.click();
  await expect(search.getByRole('status')).toHaveText('Found 1 confirmed order.');
  await expect(search.getByRole('list', { name: 'Matching orders' })).toContainText(initialResults.orders[0].orderNumber);
});

test('bib search says when more than 25 orders share that number', async ({ page }) => {
  const { eventId } = await publishedDemo(page.request);
  const orders = Array.from({ length: 25 }, (_, index) => ({
    orderId: `bib-cap-${index}`,
    eventId,
    eventName: 'Fictional event',
    riderName: `Rider ${index}`,
    eventDemo: true,
    orderNumber: `DEMO-BIB${String(index).padStart(5, '0')}`,
  }));
  await page.route('**/participant-search', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ bib: 12 });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ more: true, orders }),
    });
  });
  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByText('Search participants across events', { exact: true }).click();
  const search = searchSection(page);
  await search.getByLabel('Search by').selectOption('bib');
  await search.getByRole('searchbox', { name: 'Bib number' }).fill('12');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(search.getByRole('status')).toHaveText('Showing the newest 25 orders with this bib number.');
  await expect(search.getByRole('list', { name: 'Matching orders' }).getByRole('listitem')).toHaveCount(25);
  await expect(search.getByRole('listitem').first()).toContainText('Rider 0 · DEMO-BIB00000');
  await expect(search.getByRole('listitem').nth(24)).toContainText('Rider 24 · DEMO-BIB00024');
});

test('license search says when more than 25 orders share that number', async ({ page }) => {
  const { eventId } = await publishedDemo(page.request);
  const orders = Array.from({ length: 25 }, (_, index) => ({
    orderId: `license-cap-${index}`,
    eventId,
    eventName: 'Fictional event',
    riderName: `Rider ${index}`,
    eventDemo: true,
    orderNumber: `DEMO-LIC${String(index).padStart(5, '0')}`,
  }));
  await page.route('**/participant-search', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ licenseNumber: 'FICT-2525' });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ more: true, orders }),
    });
  });
  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByText('Search participants across events', { exact: true }).click();
  const search = searchSection(page);
  await search.getByLabel('Search by').selectOption('licenseNumber');
  await search.getByRole('searchbox', { name: 'License number' }).fill('FICT-2525');
  await search.getByRole('button', { name: 'Search participants' }).click();
  await expect(search.getByRole('status')).toHaveText('Showing the newest 25 orders with this license number.');
  const matches = search.getByRole('list', { name: 'Matching orders' });
  await expect(matches.getByRole('listitem')).toHaveCount(25);
  await expect(matches.getByRole('listitem').first()).toContainText('Rider 0 · DEMO-LIC00000');
  await expect(matches.getByRole('listitem').nth(24)).toContainText('Rider 24 · DEMO-LIC00024');
  await expect(matches).not.toContainText('FICT-2525');
  await expect(matches).not.toContainText('FICT2525');
});
