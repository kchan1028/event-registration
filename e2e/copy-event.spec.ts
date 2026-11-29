// @covers src/web/CopyEdition.tsx
// @covers src/web/EventSettings.tsx
// @covers src/web/Publish.tsx
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('an organizer copies a published event as its next edition and sees what to review', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  expect((await page.request.post(`${eventUrl}/check-in-demo-riders`)).ok()).toBe(true);
  const { config } = await (await page.request.get(eventUrl)).json();

  await page.goto(`/#/events/${eventId}/setup`);
  const copyButton = page.getByRole('button', { name: 'Copy as next edition' });
  await expect(copyButton).toBeDisabled();
  await page.getByLabel('Name of the new event').fill('Valley Weekend 2027');
  await copyButton.click();

  // The new draft opens on its own setup page, with where it came from and what to review.
  await expect(page).not.toHaveURL(new RegExp(eventId));
  await expect(page).toHaveURL(/#\/events\/[^/]+\/setup$/);
  const checklist = page.getByRole('region', { name: 'Review this copy before publishing' });
  await expect(checklist).toContainText(`Copied from ${config.event.name} (published version 1)`);
  await expect(checklist).toContainText('No riders, registrations, payments or signatures were copied.');
  await expect(checklist.getByRole('listitem').first()).toContainText('Race day dates');
  await expect(page.getByLabel('Event name')).toHaveValue('Valley Weekend 2027');
  expect((await new AxeBuilder({ page }).include('[aria-labelledby="copied-from-heading"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);

  // The copy has no registrations of its own.
  const newId = /#\/events\/([^/]+)\/setup$/.exec(page.url())![1];
  expect(await (await page.request.get(`/api/events/${newId}/orders`)).json()).toEqual([]);

  // The same checklist sits on Review and publish, and the page fits a phone.
  await page.goto(`/#/events/${newId}/publish`);
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('leaving Event setup while a copy is being made does not pull the organizer to the copy', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/copy', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByLabel('Name of the new event').fill('Elsewhere 2027');
  const done = page.waitForResponse((r) => r.url().endsWith('/copy'));
  await page.getByRole('button', { name: 'Copy as next edition' }).click();
  await page.goto(`/#/events/${eventId}/registrations`);
  // Coming back to the same setup page before the copy is ready does not revive the earlier request.
  await page.goto(`/#/events/${eventId}/setup`);
  await expect(page.getByRole('heading', { name: 'Event setup', level: 2 })).toBeVisible();
  release();
  expect((await done).status()).toBe(201);
  // Give the page time to act on the answer before checking that it stayed put.
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(new RegExp(`#/events/${eventId}/setup$`));
});
