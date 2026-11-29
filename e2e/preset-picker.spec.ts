// @covers src/web/PresetPicker.tsx
// @covers src/web/CategoryTable.tsx
// @covers src/web/styles.css
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';

type Config = { races: { id: string; name: string }[]; categories: { raceId: string; name: string; startGroupId: string | null; needsReview: boolean }[]; startGroups: { id: string; name: string }[] };

test('organizers add the same masters presets as separate road race starts and a shared criterium start', { tag: '@smoke' }, async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: `Preset Velo ${Date.now()}` } })).json();
  const created = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Preset Weekend', template: 'weekend', startDate: '2027-05-01', timeZone: 'America/Los_Angeles', venue: '' } })).json();
  const [rr, crit] = (created.config as Config).races;

  await page.goto(`/#/events/${created.id}/race/${rr.id}`);
  await page.getByRole('button', { name: 'Add from presets' }).click();
  const picker = page.getByRole('region', { name: 'Add categories from presets' });
  await expect(picker).toContainText('Berkeley Omnium example (2026 season)');
  await expect(picker.getByRole('button', { name: /^Add/ })).toBeDisabled();
  await picker.getByRole('checkbox', { name: 'Masters 35+ 3/4' }).check();
  await picker.getByRole('checkbox', { name: 'Masters 50+ 3/4' }).check();
  await expect(picker.getByRole('status')).toHaveText('Adds 2 categories.');
  expect((await new AxeBuilder({ page }).include('.preset-picker').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1280, height: 900 });
  await picker.getByRole('button', { name: 'Add 2 categories' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Added 2 categories from presets.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add from presets' })).toBeFocused();
  const schedule = page.locator('.cat-table');
  await expect(schedule).toContainText('Masters 35+ 3/4');
  await expect(schedule).toContainText('Masters 50+ 3/4');

  // Adding the same presets again leaves them out and says so.
  await page.getByRole('button', { name: 'Add from presets' }).click();
  await picker.getByRole('checkbox', { name: 'Masters 35+ 3/4' }).check();
  await expect(picker.getByRole('status')).toHaveText('Adds 0 categories. Already in this race, left out: Masters 35+ 3/4.');
  await expect(picker.getByRole('button', { name: /^Add/ })).toBeDisabled();
  await picker.getByRole('button', { name: 'Cancel' }).click();
  // Closing the picker puts focus back on the button that opened it.
  await expect(page.getByRole('button', { name: 'Add from presets' })).toBeFocused();

  // Criterium: one shared start, each still its own category.
  await page.goto(`/#/events/${created.id}/race/${crit.id}`);
  await page.getByRole('button', { name: 'Add from presets' }).click();
  await picker.getByRole('checkbox', { name: 'Masters 35+ 3/4' }).check();
  await picker.getByRole('checkbox', { name: 'Masters 50+ 3/4' }).check();
  await picker.getByRole('radio', { name: 'One shared start, each category scored separately' }).check();
  await expect(picker.getByRole('button', { name: 'Add 2 categories' })).toBeDisabled();
  await picker.getByLabel('Shared start name').fill('Masters 35+/50+ 3/4');
  await picker.getByRole('button', { name: 'Add 2 categories' }).click();
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });

  const { config } = (await (await page.request.get(`/api/events/${created.id}`)).json()) as { config: Config };
  const inRace = (id: string) => config.categories.filter((c) => c.raceId === id);
  const names = ['Masters 35+ 3/4', 'Masters 50+ 3/4'];
  const startOf = (c: { startGroupId: string | null }) => config.startGroups.find((s) => s.id === c.startGroupId);
  // Road race: both categories saved, each in its own existing start.
  expect(inRace(rr.id).map((c) => c.name).sort()).toEqual(names);
  expect(inRace(rr.id).every((c) => startOf(c))).toBe(true);
  expect(new Set(inRace(rr.id).map((c) => c.startGroupId)).size).toBe(2);
  // Criterium: both categories saved, both in the one named shared start.
  expect(inRace(crit.id).map((c) => c.name).sort()).toEqual(names);
  expect(inRace(crit.id).map((c) => startOf(c)?.name)).toEqual(['Masters 35+/50+ 3/4', 'Masters 35+/50+ 3/4']);
  expect(new Set(inRace(crit.id).map((c) => c.startGroupId)).size).toBe(1);
  expect(config.categories.every((c) => c.needsReview)).toBe(true);
});
