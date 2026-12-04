// @covers src/web/Registrations.tsx
// @covers src/web/api.ts
// @covers src/shared/registrationFilters.ts
// @covers src/server/app.ts
// @covers src/server/savedViews.ts
// @covers src/server/db.ts
import type { Locator, Page } from '@playwright/test';
import { ENTRY_COLUMNS } from '../src/shared/exports';
import { expect, test } from './fixtures';

const SHARE = 'Use in every event of this organization';
const ORG_LABEL = 'Withdrawn everywhere';
const REFUSED = 'A view for every event can only use entry status, waiver, license review, sort and columns.';

function filtersOf(page: Page): Locator {
  return page.getByRole('group', { name: 'Narrow by entry' });
}

test('a portable registrations view can be used in every event of the organization', { tag: '@smoke' }, async ({ page }) => {
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId, organizationId } = await demo.json() as { eventId: string; organizationId: string };
  const create = async (org: string, name: string) => {
    const created = await page.request.post(`/api/organizations/${org}/events`, {
      data: { name, template: 'road_race', startDate: '2027-06-06', timeZone: 'America/Los_Angeles' },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()).id as string;
  };
  const siblingId = await create(organizationId, 'Fictional Sibling Weekend');
  const outsideOrg = await page.request.post('/api/organizations', { data: { name: 'Fictional Outside Club' } });
  expect(outsideOrg.status()).toBe(201);
  const outsideId = await create((await outsideOrg.json()).id as string, 'Fictional Outside Race');
  const viewsOf = (id: string) => `/api/events/${id}/saved-views`;

  await page.goto(`/#/events/${eventId}/registrations`);
  const filters = filtersOf(page);
  const share = filters.getByRole('checkbox', { name: SHARE });
  // Nothing to save until a filter is chosen, so the organization choice stays hidden.
  await expect(share).toHaveCount(0);
  await filters.getByLabel('Entry status').selectOption('withdrawn');
  await expect(share).toBeVisible();
  await expect(share).not.toBeChecked();
  // A day, race, category, or package belongs to one event, so it cannot be offered for every event.
  for (const label of ['Race day', 'Race', 'Category'] as const) {
    const field = filters.getByRole('combobox', { name: label, exact: true });
    await field.selectOption({ index: 1 });
    await expect(share).toHaveCount(0);
    await field.selectOption('');
    await expect(share).toBeVisible();
  }
  await filters.getByRole('combobox', { name: 'Package', exact: true }).selectOption('any');
  await expect(share).toHaveCount(0);
  await filters.getByRole('combobox', { name: 'Package', exact: true }).selectOption('');
  await expect(share).not.toBeChecked();
  // A ticked choice that an event-only filter hides comes back unticked, so a later save cannot share by mistake.
  await share.check();
  await filters.getByRole('combobox', { name: 'Category', exact: true }).selectOption({ index: 1 });
  await expect(share).toHaveCount(0);
  await filters.getByRole('combobox', { name: 'Category', exact: true }).selectOption('');
  await expect(share).not.toBeChecked();
  // Clearing every filter hides the choice too, and it comes back unticked.
  await share.check();
  await filters.getByLabel('Entry status').selectOption('');
  await expect(share).toHaveCount(0);
  await filters.getByLabel('Entry status').selectOption('withdrawn');
  await expect(share).not.toBeChecked();

  await filters.getByRole('checkbox', { name: 'Missing waiver or guardian signature' }).check();
  await filters.getByRole('checkbox', { name: 'Entries awaiting license review' }).check();
  await filters.getByLabel('Sort by').selectOption('name');
  await filters.locator('summary', { hasText: 'Columns in the download' }).click();
  await filters.getByRole('checkbox', { name: 'team', exact: true }).uncheck();
  await share.check();
  await filters.getByLabel('View name').fill('Withdrawn everywhere');
  const posting = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/saved-views'));
  await filters.getByRole('button', { name: 'Save view' }).click();
  expect((await posting).postDataJSON()).toMatchObject({
    name: 'Withdrawn everywhere',
    scope: 'organization',
    filter: { entryStatus: 'withdrawn', missingWaiver: true, needsLicenseReview: true, sort: 'name' },
  });
  await expect(filters.getByRole('status')).toHaveText('Saved “Withdrawn everywhere”.');
  await expect(filters.getByLabel('Saved view').locator('option:checked')).toHaveText(ORG_LABEL);

  const shared = await (await page.request.get(viewsOf(eventId))).json() as { id: string; scope: string; filter: { columns?: string[] } }[];
  expect(shared).toEqual([expect.objectContaining({ name: 'Withdrawn everywhere', scope: 'organization' })]);
  expect(shared[0].filter.columns).toEqual(ENTRY_COLUMNS.filter((column) => column !== 'team'));
  // Another registration manager in the organization does not receive this account's view.
  const colleague = `org-views-${eventId}@example.test`;
  const colleagueHeaders = { Authorization: `Bearer test:${colleague}` };
  expect((await page.request.get('/api/me', { headers: colleagueHeaders })).ok()).toBe(true);
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: colleague, role: 'registration_manager' } })).ok()).toBe(true);
  expect(await (await page.request.get(viewsOf(siblingId), { headers: colleagueHeaders })).json()).toEqual([]);
  // The server refuses to share a filter that names one event's day, race, category, or package.
  for (const filter of [{ dayId: 'day_x' }, { raceId: 'race_x' }, { categoryId: 'cat_x' }, { bundle: 'any' }]) {
    const refused = await page.request.post(viewsOf(eventId), { data: { name: 'Not portable', filter, scope: 'organization' } });
    expect(refused.status(), JSON.stringify(filter)).toBe(422);
    expect((await refused.json()).error).toBe(REFUSED);
  }

  await page.goto(`/#/events/${siblingId}/registrations`);
  const sibling = filtersOf(page);
  await expect(sibling.getByLabel('Saved view').locator('option')).toHaveText(['Choose a view', ORG_LABEL]);
  await expect(sibling.getByLabel('Saved view').locator('optgroup')).toHaveAttribute('label', 'All events in this organization');
  await sibling.getByLabel('Saved view').selectOption({ label: ORG_LABEL });
  await expect(sibling.getByRole('button', { name: 'Delete view from all events' })).toBeVisible();
  await expect(sibling.getByLabel('Entry status')).toHaveValue('withdrawn');
  await expect(sibling.getByLabel('Sort by')).toHaveValue('name');
  await expect(sibling.getByRole('checkbox', { name: 'Missing waiver or guardian signature' })).toBeChecked();
  await expect(sibling.getByRole('checkbox', { name: 'Entries awaiting license review' })).toBeChecked();
  await expect(sibling.locator('summary', { hasText: 'Columns in the download' })).toHaveText(`Columns in the download (${ENTRY_COLUMNS.length - 1} of ${ENTRY_COLUMNS.length})`);
  await sibling.locator('summary', { hasText: 'Columns in the download' }).click();
  await expect(sibling.getByRole('checkbox', { name: 'team', exact: true })).not.toBeChecked();
  // Saving the same name again replaces the organization view, including on the event where it was first saved.
  await sibling.getByLabel('Entry status').selectOption('cancelled');
  await sibling.getByRole('checkbox', { name: SHARE }).check();
  await sibling.getByLabel('View name').fill('Withdrawn everywhere');
  // Wait for the save to finish, not just to be sent, before reading the view from another event.
  const replacing = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/saved-views'));
  await sibling.getByRole('button', { name: 'Save view' }).click();
  const replaced = await replacing;
  expect(replaced.ok(), await replaced.text()).toBe(true);
  expect(replaced.request().postDataJSON()).toMatchObject({ name: 'Withdrawn everywhere', scope: 'organization', filter: { entryStatus: 'cancelled' } });
  await expect(sibling.getByLabel('Saved view').locator('option')).toHaveText(['Choose a view', ORG_LABEL]);

  await page.goto(`/#/events/${outsideId}/registrations`);
  await expect(filtersOf(page).getByLabel('Saved view')).toHaveCount(0);
  expect(await (await page.request.get(viewsOf(outsideId))).json()).toEqual([]);
  // Deleting it from another organization does not remove it.
  expect((await page.request.delete(`${viewsOf(outsideId)}/${shared[0].id}`)).status()).toBe(404);
  expect((await (await page.request.get(viewsOf(eventId))).json() as { filter: { entryStatus: string } }[])[0].filter.entryStatus).toBe('cancelled');

  await page.goto(`/#/events/${eventId}/registrations`);
  const home = filtersOf(page);
  await home.getByLabel('Saved view').selectOption({ label: ORG_LABEL });
  await expect(home.getByLabel('Entry status')).toHaveValue('cancelled');
  // Checking the organization box, then narrowing to one race, saves a view for this event only.
  await home.getByRole('checkbox', { name: SHARE }).check();
  await home.getByRole('combobox', { name: 'Race', exact: true }).selectOption({ index: 1 });
  await expect(home.getByRole('checkbox', { name: SHARE })).toHaveCount(0);
  await home.getByLabel('View name').fill('One race');
  const racePost = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/saved-views'));
  await home.getByRole('button', { name: 'Save view' }).click();
  expect((await racePost).postDataJSON().scope).toBe('event');
  await expect(home.getByLabel('Saved view').locator('option:checked')).toHaveText('One race');
  await page.goto(`/#/events/${siblingId}/registrations`);
  await expect(filtersOf(page).getByLabel('Saved view').locator('option')).toHaveText(['Choose a view', ORG_LABEL]);
  await filtersOf(page).getByLabel('Saved view').selectOption({ label: ORG_LABEL });
  await filtersOf(page).getByRole('button', { name: 'Delete view' }).click();
  await expect(filtersOf(page).getByRole('status')).toHaveText('View deleted.');
  await expect(filtersOf(page).getByLabel('Saved view')).toHaveCount(0);
  expect(await (await page.request.get(viewsOf(eventId))).json()).toEqual([
    expect.objectContaining({ name: 'One race', scope: 'event' }),
  ]);
  expect(await (await page.request.get(viewsOf(siblingId))).json()).toEqual([]);
});

test('a failed save leaves the share choice ticked, and a same-named event view stays in its own group', { tag: '@smoke' }, async ({ page }) => {
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId, organizationId } = await demo.json() as { eventId: string; organizationId: string };
  const sibling = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Fictional Shared-List Sibling', template: 'road_race', startDate: '2027-07-07', timeZone: 'America/Los_Angeles' },
  });
  expect(sibling.status(), await sibling.text()).toBe(201);
  const siblingId = (await sibling.json()).id as string;
  const viewsOf = (id: string) => `/api/events/${id}/saved-views`;
  const NAME = 'Fictional shared list';

  await page.goto(`/#/events/${eventId}/registrations`);
  const filters = filtersOf(page);
  await filters.getByLabel('Entry status').selectOption('withdrawn');
  const share = filters.getByRole('checkbox', { name: SHARE });
  await share.check();
  await filters.getByLabel('View name').fill(NAME);
  // The choice is cleared only after the server accepts the save, so a failed save must leave it ticked.
  let attempted: { name?: string; scope?: string } | undefined;
  let failSave = true;
  await page.route('**/api/events/*/saved-views', async (route) => {
    if (failSave && route.request().method() === 'POST') {
      failSave = false;
      attempted = route.request().postDataJSON();
      await route.abort('failed');
      return;
    }
    await route.continue();
  });
  await filters.getByRole('button', { name: 'Save view' }).click();
  await expect(filters.getByRole('alert')).toHaveText('Cannot reach the CycleReg server. Check that it is running, then try again.');
  await expect(share).toBeChecked();
  expect(attempted).toMatchObject({ name: NAME, scope: 'organization' });
  expect(await (await page.request.get(viewsOf(eventId))).json()).toEqual([]);

  await page.unroute('**/api/events/*/saved-views');
  const saving = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/saved-views'));
  await filters.getByRole('button', { name: 'Save view' }).click();
  const saved = await saving;
  expect(saved.ok(), await saved.text()).toBe(true);
  expect(saved.request().postDataJSON()).toMatchObject({ name: NAME, scope: 'organization' });
  await expect(filters.getByRole('status')).toHaveText(`Saved “${NAME}”.`);
  // The filter is still shareable, and the choice is visible again unticked, so the next save is for this event only.
  await expect(share).toBeVisible();
  await expect(share).not.toBeChecked();
  const eventSave = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/saved-views'));
  await filters.getByRole('button', { name: 'Save view' }).click();
  const eventSaved = await eventSave;
  expect(eventSaved.ok(), await eventSaved.text()).toBe(true);
  expect(eventSaved.request().postDataJSON()).toMatchObject({ name: NAME, scope: 'event' });

  const picker = filters.getByLabel('Saved view');
  await expect(picker.locator('optgroup')).toHaveCount(2);
  await expect(picker.locator('optgroup').nth(0)).toHaveAttribute('label', 'This event');
  await expect(picker.locator('optgroup').nth(1)).toHaveAttribute('label', 'All events in this organization');
  await expect(picker.locator('optgroup').nth(0).locator('option')).toHaveText(NAME);
  await expect(picker.locator('optgroup').nth(1).locator('option')).toHaveText(NAME);
  await expect(picker.locator('optgroup[label="This event"] option:checked')).toHaveText(NAME);
  await expect(filters.getByRole('button', { name: 'Delete view', exact: true })).toBeVisible();

  await page.goto(`/#/events/${siblingId}/registrations`);
  const siblingFilters = filtersOf(page);
  await expect(siblingFilters.getByLabel('Saved view').locator('option')).toHaveText(['Choose a view', NAME]);
  await expect(siblingFilters.getByLabel('Saved view').locator('optgroup')).toHaveAttribute('label', 'All events in this organization');
  await expect(siblingFilters.getByLabel('Saved view').locator('optgroup[label="This event"]')).toHaveCount(0);

  await page.goto(`/#/events/${eventId}/registrations`);
  const home = filtersOf(page);
  const homePicker = home.getByLabel('Saved view');
  const eventValue = await homePicker.locator('optgroup[label="This event"] option').getAttribute('value');
  await homePicker.selectOption(eventValue!);
  await home.getByRole('button', { name: 'Delete view', exact: true }).click();
  await expect(home.getByRole('status')).toHaveText('View deleted.');
  await expect(homePicker.locator('option')).toHaveText(['Choose a view', NAME]);
  await expect(homePicker.locator('optgroup')).toHaveAttribute('label', 'All events in this organization');
  const remaining = await (await page.request.get(viewsOf(eventId))).json() as { name: string; scope: string }[];
  expect(remaining).toEqual([expect.objectContaining({ name: NAME, scope: 'organization' })]);
  expect(await (await page.request.get(viewsOf(siblingId))).json()).toEqual(remaining);
});
