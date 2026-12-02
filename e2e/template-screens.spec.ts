// @covers src/web/OrgTemplates.tsx
// @covers src/web/Home.tsx
// @covers src/web/EventSettings.tsx
// @covers src/web/CopyEdition.tsx
// @covers src/web/Publish.tsx
// @covers src/web/api.ts
// @covers src/server/app.ts
// @covers src/shared/schema.ts
import AxeBuilder from '@axe-core/playwright';
import type { EventConfig } from '../src/shared/schema';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('an organizer saves a published event as a template and starts a new event from it', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const { config } = await (await page.request.get(eventUrl)).json();

  // Before publishing, the section explains that only a published setup can be saved.
  await page.goto(`/#/events/${eventId}/setup`);
  const section = page.locator('section', { has: page.getByRole('heading', { name: 'Save as organization template', level: 3 }) });
  await expect(section).toContainText('Publish the event first.');
  await expect(section.getByRole('button', { name: 'Save as template' })).toHaveCount(0);

  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  await page.reload();
  await section.getByLabel('Template name').fill('Weekend setup');
  await section.getByRole('button', { name: 'Save as template' }).click();
  await expect(section.getByRole('status')).toHaveText('Saved “Weekend setup” as version 1, from published version 1.');
  await section.getByLabel('Template name').fill('weekend SETUP');
  await section.getByRole('button', { name: 'Save as template' }).click();
  await expect(section.getByRole('status')).toHaveText('Saved “weekend SETUP” as version 2, from published version 1.');

  // Home: start a new event from version 1, in the same organization.
  await page.goto('/#/');
  const orgCard = page.locator('article', { has: page.locator(`a[href*="${eventId}"]`) });
  await orgCard.getByRole('button', { name: 'New event from a saved template' }).click();
  const form = orgCard.getByRole('form', { name: 'New event from a saved template' });
  const version1 = await form.getByLabel('Template').locator('option', { hasText: 'Weekend setup, version 1' }).getAttribute('value');
  await form.getByLabel('Template').selectOption(version1!);
  await form.getByLabel('Event name').fill('Valley Weekend 2028');
  expect((await new AxeBuilder({ page }).include('.create-event').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  // While the draft is being created, Cancel waits: a created draft cannot be called back.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/templates/*/events', async (route) => {
    await held;
    await route.continue();
  });
  await form.getByRole('button', { name: 'Create draft' }).click();
  await expect(form.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  release();

  await expect(page).toHaveURL(/#\/events\/[^/]+\/setup$/);
  await expect(page).not.toHaveURL(new RegExp(eventId));
  await expect(page.getByLabel('Event name')).toHaveValue('Valley Weekend 2028');
  await expect(page.getByLabel('Venue')).toHaveValue(config.event.venue);
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toContainText(
    `Started from the template “Weekend setup”, version 1, saved from ${config.event.name} (published version 1)`,
  );
  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('an organization with no templates is told how to make one', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  await page.goto('/#/');
  const orgCard = page.locator('article', { has: page.locator(`a[href*="${eventId}"]`) });
  await orgCard.getByRole('button', { name: 'New event from a saved template' }).click();
  await expect(orgCard.getByRole('form', { name: 'New event from a saved template' })).toContainText("No saved templates yet. Save one from a published event's Event setup.");
});

test('a draft started from a saved template needs the checklist confirmation before its first publication', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const source = await (await page.request.get(eventUrl)).json();
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const saved = await page.request.post(`${eventUrl}/templates`, { data: { name: 'Weekend setup' } });
  expect(saved.status()).toBe(201);
  const template = await saved.json();
  const made = await page.request.post(`/api/organizations/${organizationId}/templates/${template.id}/events`, { data: { name: 'Valley Weekend 2028' } });
  expect(made.status()).toBe(201);
  const draft = await made.json();
  const url = `/api/events/${draft.id}`;

  const refused = await publishReviewed(page.request, url, { acknowledgeWarnings: true });
  expect(refused.status()).toBe(422);
  expect((await refused.json()).error).toBe('Review the copied setup checklist and confirm it before publishing.');
  expect((await (await page.request.get(url)).json()).publishedVersion).toBeNull();

  await page.goto(`/#/events/${draft.id}/publish`);
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toContainText(
    `Started from the template “Weekend setup”, version 1, saved from ${source.config.event.name} (published version 1)`,
  );
  const publish = page.getByRole('button', { name: 'Publish version 1' });
  const reviewed = page.getByRole('checkbox', { name: 'I reviewed the copied setup checklist' });
  const warnings = page.getByRole('checkbox', { name: /I have reviewed the \d+ warnings?/ });
  await expect(reviewed).toBeEnabled();
  if (await warnings.isVisible()) await warnings.check();
  await expect(publish).toBeDisabled();
  await reviewed.check();
  await publish.click();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Published as version 1');
  await expect(reviewed).toHaveCount(0);
});

test('a copied edition can publish different junior fees and schedules while the source keeps its program', async ({ page }) => {
  const demo = await page.request.post('/api/demo');
  expect(demo.ok()).toBe(true);
  const { eventId } = await demo.json() as { eventId: string };
  const sourceUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, sourceUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const copy = await page.request.post(`${sourceUrl}/copy`, { data: { name: 'Fictional Series Junior Program' } });
  expect(copy.status()).toBe(201);
  const { id, config, revision } = await copy.json() as { id: string; config: EventConfig; revision: number };
  const junior = config.categories.find((category) => category.timingCode === 'CR-J1014')!;
  const juniorStart = config.startGroups.find((group) => group.id === junior.startGroupId)!;
  const original = {
    name: junior.name,
    fee: junior.pricing.baseCents,
    length: junior.length,
    startTime: juniorStart.startTime,
  };
  junior.name = 'Junior 10–14 Series Field';
  junior.pricing.baseCents = 1500;
  junior.length = { kind: 'duration', minutes: 25, plusLaps: null };
  juniorStart.startTime = '11:50';
  const copyUrl = `/api/events/${id}`;
  const saved = await page.request.put(`${copyUrl}/config`, { data: { config, revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  const published = await publishReviewed(page.request, copyUrl, { acknowledgeWarnings: true, acknowledgeCopiedReview: true });
  expect(published.status(), await published.text()).toBe(200);

  const juniorProgram = async (event: string) => {
    const response = await page.request.get(`/api/public/events/${event}`);
    expect(response.ok()).toBe(true);
    const { config: publishedConfig } = await response.json() as { config: EventConfig };
    const field = publishedConfig.categories.find((category) => category.timingCode === 'CR-J1014')!;
    const start = publishedConfig.startGroups.find((group) => group.id === field.startGroupId)!;
    return { name: field.name, fee: field.pricing.baseCents, length: field.length, startTime: start.startTime };
  };
  expect(await juniorProgram(id)).toEqual({
    name: 'Junior 10–14 Series Field',
    fee: 1500,
    length: { kind: 'duration', minutes: 25, plusLaps: null },
    startTime: '11:50',
  });
  expect(await juniorProgram(eventId)).toEqual(original);
});

test('an organizer can save a ten-day program with distinct race schedules', { tag: '@smoke' }, async ({ page }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Fictional Ten Days Club' } });
  expect(organization.status()).toBe(201);
  const { id: organizationId } = await organization.json() as { id: string };
  const made = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Fictional Ten Days', template: 'criterium', startDate: '2027-04-27', timeZone: 'America/Los_Angeles' },
  });
  expect(made.status()).toBe(201);
  const { id: eventId } = await made.json() as { id: string };
  const eventUrl = `/api/events/${eventId}`;
  await page.goto(`/#/events/${eventId}/setup`);
  const addDay = page.getByRole('button', { name: 'Add race day' });
  for (let i = 2; i <= 10; i++) {
    await addDay.click();
    await page.getByRole('button', { name: `Add race to Day ${i}`, exact: true }).click();
  }
  await expect(addDay).toBeDisabled();
  await expect(page.locator('.save')).toContainText('All changes saved');
  const { config, revision } = await (await page.request.get(eventUrl)).json() as {
    config: import('../src/shared/schema').EventConfig; revision: number;
  };
  expect(config.days).toHaveLength(10);
  expect(config.days[9]).toMatchObject({ date: '2027-05-06' });
  expect(config.races.map((race) => race.dayId)).toEqual(config.days.map((day) => day.id));

  await page.reload();
  await expect(page.getByRole('button', { name: 'Add race to Day 10', exact: true })).toBeVisible();
  await expect(addDay).toBeDisabled();
  config.days.push({ id: 'day_extra', date: '2027-05-07', label: 'Day 11' });
  const refused = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(refused.status()).toBe(400);
});
