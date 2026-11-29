// @covers src/web/OrgTemplates.tsx
// @covers src/web/Home.tsx
// @covers src/web/EventSettings.tsx
// @covers src/web/CopyEdition.tsx
import AxeBuilder from '@axe-core/playwright';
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
