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
