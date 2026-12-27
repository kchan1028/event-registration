// @covers src/web/EventSettings.tsx
// @covers src/web/FieldBoard.tsx
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './fixtures';

async function saved(page: Page) {
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });
}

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

test('a time trial keeps each start group between 10 and 300 seconds, and a mass start hides that gap', async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: `Gap Velo ${Date.now()}` } })).json();
  const created = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Saturday TT', template: 'road_race', startDate: '2027-05-01', timeZone: 'America/Los_Angeles', venue: '' } })).json();
  const raceId = created.config.races[0].id;
  const eventUrl = `/api/events/${created.id}`;
  const type = () => page.getByLabel('Type of Road race');

  await page.goto(`/#/events/${created.id}/setup`);
  await expect(type()).toContainText('Time trial (individual)');
  await type().selectOption('time_trial');
  await saved(page);

  await page.goto(`/#/events/${created.id}/race/${raceId}`);
  await page.getByRole('button', { name: 'Add start group' }).click();
  const interval = page.getByLabel('Seconds between riders');
  await expect(page.locator('.field__hint', { hasText: '10 to 300' })).toBeVisible();

  // 9 is below the gap this field accepts, so it is not stored, the field says why, and the start group shows no gap.
  await interval.fill('9');
  await interval.blur();
  await expect(interval).toHaveValue('9');
  await expect(interval).toHaveAccessibleDescription(/Enter a whole number from 10 to 300, digits only\./);
  await expect(page.locator('.clip__name').first()).not.toContainText('every');
  await saved(page);
  expect((await (await page.request.get(eventUrl)).json()).config.startGroups[0].intervalSeconds ?? null).toBeNull();

  await interval.fill('10');
  await interval.blur();
  await expect(page.locator('.clip__name').first()).toContainText('every 10 s');
  await saved(page);
  expect((await (await page.request.get(eventUrl)).json()).config.startGroups[0].intervalSeconds).toBe(10);

  // 301 is above the limit, so the last accepted gap stays and the field says so.
  await interval.fill('301');
  await interval.blur();
  await expect(interval).toHaveValue('301');
  await expect(interval).toHaveAccessibleDescription(/Still 10 until you change it\./);
  await expect(page.locator('.clip__name').first()).toContainText('every 10 s');

  await interval.fill('300');
  await interval.blur();
  await expect(page.locator('.clip__name').first()).toContainText('every 300 s');
  await saved(page);

  // A second start group keeps its own gap.
  await page.getByRole('button', { name: 'Add start group' }).click();
  const second = page.getByLabel('Seconds between riders');
  await second.fill('45');
  await second.blur();
  await expect(page.locator('.clip__name').nth(0)).toContainText('every 300 s');
  await expect(page.locator('.clip__name').nth(1)).toContainText('every 45 s');
  await saved(page);
  const gaps = (await (await page.request.get(eventUrl)).json()).config.startGroups.map((group: { intervalSeconds: number }) => group.intervalSeconds);
  expect(gaps).toEqual([300, 45]);

  // Changing the race back to a mass start hides the gap, and choosing a time trial shows it again.
  await page.goto(`/#/events/${created.id}/setup`);
  await type().selectOption('road_race');
  await saved(page);
  await page.goto(`/#/events/${created.id}/race/${raceId}`);
  await expect(page.locator('.clip__name').filter({ hasText: 'every' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit' }).first().click();
  await expect(page.getByLabel('Start time')).toBeVisible();
  await expect(page.getByLabel('Seconds between riders')).toHaveCount(0);

  await page.goto(`/#/events/${created.id}/setup`);
  await type().selectOption('time_trial');
  await saved(page);
  await page.goto(`/#/events/${created.id}/race/${raceId}`);
  await expect(page.locator('.clip__name').nth(0)).toContainText('every 300 s');
  await expect(page.locator('.clip__name').nth(1)).toContainText('every 45 s');
  await page.getByRole('button', { name: 'Edit' }).first().click();
  await expect(page.getByLabel('First rider starts')).toBeVisible();
  await expect(page.getByLabel('Seconds between riders')).toHaveValue('300');
});
