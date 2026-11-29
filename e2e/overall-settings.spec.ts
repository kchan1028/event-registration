// @covers src/web/EventSettings.tsx
// @covers src/shared/pricing.ts
import { expect, test } from './fixtures';

test('an organizer can set and remove overall participation on a package', { tag: '@smoke' }, async ({ page }) => {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  await page.goto(`/#/events/${eventId}/setup`);
  const nomination = page.getByRole('checkbox', { name: 'Offer overall participation' });
  const label = page.getByRole('textbox', { name: 'Overall participation name' });
  const code = page.getByRole('textbox', { name: 'Overall timing code' });
  await expect(nomination).toBeChecked();
  await expect(label).toHaveValue('Berkeley Omnium podium');

  await label.fill('Fictional Stage Championship');
  await code.fill('FICTIONAL-GC');
  await expect(page.locator('.save')).toContainText('All changes saved');
  await page.reload();
  await expect(label).toHaveValue('Fictional Stage Championship');
  await expect(code).toHaveValue('FICTIONAL-GC');

  await nomination.uncheck();
  await expect(label).toHaveCount(0);
  await expect(page.locator('.save')).toContainText('All changes saved');
  await page.reload();
  await expect(nomination).not.toBeChecked();
  await nomination.check();
  await expect(code).toHaveValue('OVERALL');
  await expect(page.locator('.save')).toContainText('All changes saved');
});
