// @covers src/web/EventSettings.tsx
// @covers src/web/FieldBoard.tsx
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';

test('an organizer makes a race a time trial and sets the seconds between riders', { tag: '@smoke' }, async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: `TT Velo ${Date.now()}` } })).json();
  const created = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Friday TT', template: 'road_race', startDate: '2027-04-16', timeZone: 'America/Los_Angeles', venue: '' } })).json();
  const raceId = created.config.races[0].id;

  // Event setup: change the race type to an individual time trial.
  await page.goto(`/#/events/${created.id}/setup`);
  await page.getByLabel('Type of Road race').selectOption('time_trial');
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });

  // Race page: a start group in a time trial asks for the first rider's start and the seconds between riders.
  await page.goto(`/#/events/${created.id}/race/${raceId}`);
  await page.getByRole('button', { name: 'Add start group' }).click();
  await expect(page.getByLabel('First rider starts')).toBeVisible();
  await page.getByLabel('First rider starts').fill('09:00');
  const interval = page.getByLabel('Seconds between riders');
  await interval.fill('30');
  await interval.blur();
  await expect(page.locator('.clip__name').first()).toContainText('every 30 s');
  expect((await new AxeBuilder({ page }).include('.clip__form').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });

  const { config } = await (await page.request.get(`/api/events/${created.id}`)).json();
  expect(config.races[0].discipline).toBe('time_trial');
  expect(config.startGroups[0]).toMatchObject({ raceId, startTime: '09:00', intervalSeconds: 30 });

  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('a mass-start race has no seconds-between-riders field', async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: `Crit Velo ${Date.now()}` } })).json();
  const created = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Sunday Crit', template: 'criterium', startDate: '2027-04-18', timeZone: 'America/Los_Angeles', venue: '' } })).json();
  await page.goto(`/#/events/${created.id}/race/${created.config.races[0].id}`);
  await page.getByRole('button', { name: 'Add start group' }).click();
  await expect(page.getByLabel('Start time')).toBeVisible();
  await expect(page.getByLabel('Seconds between riders')).toHaveCount(0);
});
