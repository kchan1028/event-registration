// @covers src/web/PresetPicker.tsx
// @covers src/web/CategoryTable.tsx
// @covers src/web/FieldBoard.tsx
// @covers src/web/styles.css
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';

type Config = {
  races: { id: string; name: string }[];
  categories: { raceId: string; name: string; startGroupId: string | null; needsReview: boolean; classifications: { code: string }[] }[];
  startGroups: { id: string; name: string; fieldLimit: number | null }[];
};

test('organizers add the same masters presets as separate road race starts and a shared criterium start', { tag: '@smoke' }, async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: `Preset Velo ${Date.now()}` } })).json();
  const created = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Preset Weekend', template: 'weekend', startDate: '2027-05-01', timeZone: 'America/Los_Angeles', venue: '' } })).json();
  const [rr, crit] = (created.config as Config).races;

  await page.goto(`/#/events/${created.id}/race/${rr.id}`);
  await expect(page.getByRole('button', { name: 'Add category' })).toBeVisible();
  const addPresets = page.getByRole('button', { name: 'Add from presets' });
  await expect(addPresets).toHaveAttribute('aria-expanded', 'false');
  await addPresets.click();
  const picker = page.getByRole('region', { name: 'Add categories from presets' });
  await expect(addPresets).toHaveAttribute('aria-expanded', 'true');
  await expect(picker).toContainText('Berkeley Omnium example (2026 season)');
  await expect(picker).toContainText('no price, field limit or registration window');
  for (const group of ['New racers', 'Elite and Pro/1/2', 'Masters', 'Women', 'Collegiate', 'Juniors', 'Starts']) {
    await expect(picker.getByRole('group', { name: group })).toBeVisible();
  }
  await expect(picker.getByRole('status')).toHaveText('Choose one or more presets.');
  await expect(picker.getByRole('radio', { name: 'Each category in its own start' })).toBeChecked();
  await expect(picker.getByLabel('Shared start name')).toHaveCount(0);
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
  await expect(page.getByRole('status').filter({ hasText: 'Added 2 categories from presets.' })).toHaveText(
    'Added 2 categories from presets. Each is marked for review.',
  );
  await expect(page.getByRole('button', { name: 'Add from presets' })).toBeFocused();
  await expect(addPresets).toHaveAttribute('aria-expanded', 'false');
  const schedule = page.locator('.cat-table');
  await expect(schedule).toContainText('Masters 35+ 3/4');
  await expect(schedule).toContainText('Masters 50+ 3/4');
  await expect(schedule.getByRole('rowheader', { name: 'Masters' })).toBeVisible();
  const separate = schedule.locator('.cat-row', { hasText: 'Masters 35+ 3/4' });
  await expect(separate).toContainText('Review copy');
  await expect(separate).toContainText('M35-34');
  await expect(separate).toContainText('No start time');
  await expect(separate).toContainText('Not set');
  await expect(separate).toContainText('Free');
  await expect(separate).toContainText('no limit');
  await expect(separate).not.toContainText('Shared start:');

  // Adding the same presets again leaves them out and says so.
  await page.getByRole('button', { name: 'Add from presets' }).click();
  await picker.getByRole('checkbox', { name: 'Masters 35+ 3/4' }).check();
  await expect(picker.getByRole('status')).toHaveText('Adds 0 categories. Already in this race, left out: Masters 35+ 3/4.');
  await expect(picker.getByRole('button', { name: /^Add/ })).toBeDisabled();
  await picker.getByRole('button', { name: 'Cancel' }).click();
  // Closing the picker puts focus back on the button that opened it.
  await expect(page.getByRole('button', { name: 'Add from presets' })).toBeFocused();
  await expect(addPresets).toHaveAttribute('aria-expanded', 'false');

  // Criterium: one shared start, each still its own category.
  await page.goto(`/#/events/${created.id}/race/${crit.id}`);
  await page.getByRole('button', { name: 'Add from presets' }).click();
  await picker.getByRole('checkbox', { name: 'Masters 35+ 3/4' }).check();
  await picker.getByRole('checkbox', { name: 'Masters 50+ 3/4' }).check();
  await picker.getByRole('radio', { name: 'One shared start, each category scored separately' }).check();
  await expect(picker.getByRole('button', { name: 'Add 2 categories' })).toBeDisabled();
  await picker.getByLabel('Shared start name').fill('   ');
  await expect(picker.getByRole('button', { name: 'Add 2 categories' })).toBeDisabled();
  await picker.getByLabel('Shared start name').fill('Masters 35+/50+ 3/4');
  await expect(picker.getByRole('button', { name: 'Add 2 categories' })).toBeEnabled();
  await picker.getByRole('button', { name: 'Add 2 categories' }).click();
  await expect(page.locator('.cat-row', { hasText: 'Masters 35+ 3/4' })).toContainText('Shared start: Masters 35+/50+ 3/4');
  await expect(page.locator('.cat-row', { hasText: 'Masters 50+ 3/4' })).toContainText('Shared start: Masters 35+/50+ 3/4');
  const group = page.getByRole('article', { name: 'Masters 35+/50+ 3/4' });
  await group.getByRole('button', { name: 'Edit' }).click();
  const limit = group.getByRole('textbox', { name: 'Field limit', exact: true });
  await limit.fill('40');
  await limit.blur();
  await expect(limit).toHaveValue('40');
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });
  // The shared start shows one combined capacity, and each category keeps its own classification.
  await expect(group.getByRole('img', { name: '0 of 40 places taken, 40 left (shared field limit).' })).toBeVisible();
  await expect(group.locator('.tally__legend')).toContainText('M35-34');
  await expect(group.locator('.tally__legend')).toContainText('M50-34');
  await expect(group.locator('.tagchip', { hasText: 'Masters 35+ 3/4' })).toContainText('M35-34');
  await expect(group.locator('.tagchip', { hasText: 'Masters 50+ 3/4' })).toContainText('M50-34');
  await expect(page.locator('.cat-row', { hasText: 'Masters 35+ 3/4' })).toContainText('M35-34');
  await expect(page.locator('.cat-row', { hasText: 'Masters 50+ 3/4' })).toContainText('M50-34');
  await expect(page.locator('.cat-row', { hasText: 'Masters 35+ 3/4' })).toContainText('40 left');
  await expect(page.locator('.cat-row', { hasText: 'Masters 50+ 3/4' })).toContainText('40 left');

  const { config } = (await (await page.request.get(`/api/events/${created.id}`)).json()) as { config: Config };
  const inRace = (id: string) => config.categories.filter((c) => c.raceId === id);
  const names = ['Masters 35+ 3/4', 'Masters 50+ 3/4'];
  const startOf = (c: { startGroupId: string | null }) => config.startGroups.find((s) => s.id === c.startGroupId);
  // Road race: both categories saved, each in its own existing start.
  expect(inRace(rr.id).map((c) => c.name).sort()).toEqual(names);
  expect(inRace(rr.id).every((c) => startOf(c))).toBe(true);
  expect(new Set(inRace(rr.id).map((c) => c.startGroupId)).size).toBe(2);
  expect(inRace(rr.id).every((category) => startOf(category)?.fieldLimit === null)).toBe(true);
  const roadCodes = inRace(rr.id).map((category) => category.classifications[0]?.code);
  expect(roadCodes.every(Boolean)).toBe(true);
  expect(new Set(roadCodes).size).toBe(2);
  // Criterium: both categories saved, both in the one named shared start.
  expect(inRace(crit.id).map((c) => c.name).sort()).toEqual(names);
  expect(inRace(crit.id).map((c) => startOf(c)?.name)).toEqual(['Masters 35+/50+ 3/4', 'Masters 35+/50+ 3/4']);
  expect(new Set(inRace(crit.id).map((c) => c.startGroupId)).size).toBe(1);
  expect(startOf(inRace(crit.id)[0])?.fieldLimit).toBe(40);
  const classifications = inRace(crit.id).map((category) => category.classifications[0]?.code);
  expect(classifications.every(Boolean)).toBe(true);
  expect(new Set(classifications).size).toBe(2);
  expect(config.categories.every((c) => c.needsReview)).toBe(true);
});

test('closing the preset picker adds nothing, and one added preset blocks publishing until reviewed', async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: `Preset Close ${Date.now()}` } })).json();
  const created = await (
    await page.request.post(`/api/organizations/${org.id}/events`, {
      data: { name: 'Preset Close', template: 'weekend', startDate: '2027-05-08', timeZone: 'America/Los_Angeles', venue: '' },
    })
  ).json();
  const road = (created.config as Config).races[0];
  await page.goto(`/#/events/${created.id}/race/${road.id}`);

  const open = page.getByRole('button', { name: 'Add from presets' });
  await open.click();
  const picker = page.getByRole('region', { name: 'Add categories from presets' });
  const junior = picker.getByRole('checkbox', { name: 'Junior boys 15-16' });
  await junior.check();
  await expect(picker.getByRole('status')).toHaveText('Adds 1 category.');
  await expect(picker.getByRole('button', { name: 'Add 1 category' })).toBeEnabled();
  await junior.uncheck();
  await expect(picker.getByRole('status')).toHaveText('Choose one or more presets.');
  await expect(picker.getByRole('button', { name: /^Add/ })).toBeDisabled();

  // Cancel drops a selection that would have been added.
  await junior.check();
  await picker.getByRole('button', { name: 'Cancel' }).click();
  await expect(open).toBeFocused();
  await expect(open).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText('No categories in this race yet.')).toBeVisible();

  // The same button closes the picker without adding.
  await open.click();
  await picker.getByRole('checkbox', { name: 'Junior boys 15-16' }).check();
  await open.click();
  await expect(open).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText('No categories in this race yet.')).toBeVisible();

  await open.click();
  await picker.getByRole('checkbox', { name: 'Junior boys 15-16' }).check();
  await picker.getByRole('button', { name: 'Add 1 category' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Added 1 category from presets.' })).toHaveText(
    'Added 1 category from presets. Each is marked for review.',
  );
  const row = page.locator('.cat-row', { hasText: 'Junior boys 15-16' });
  await expect(row).toContainText('Review copy');
  await expect(row).toContainText('Guardian');
  await expect(row).toContainText('No start time');
  await expect(row).toContainText('Not set');
  await expect(row).toContainText('Free');
  await expect(row).toContainText('no limit');
  await expect(page.getByRole('rowheader', { name: 'Juniors' })).toBeVisible();
  await row.getByRole('button', { name: 'Junior boys 15-16', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Category editor' })).toContainText(
    'Added from the Berkeley Omnium example (2026 season). Confirm eligibility, price, length, field limit and registration window for this event.',
  );
  await expect(page.getByRole('button', { name: 'I have reviewed this copy' })).toBeVisible();
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });

  const { config } = (await (await page.request.get(`/api/events/${created.id}`)).json()) as { config: Config };
  expect(config.categories.map((c) => c.name)).toEqual(['Junior boys 15-16']);
  expect(config.categories[0]?.needsReview).toBe(true);
  expect(config.categories[0]?.raceId).toBe(road.id);
  expect(config.startGroups.find((s) => s.id === config.categories[0]?.startGroupId)?.name).toBe('Junior boys 15-16');

  await page.goto(`/#/events/${created.id}/publish`);
  await expect(page.getByRole('heading', { name: 'Review and publish' })).toBeVisible();
  await expect(page.locator('#main').getByRole('button', { name: /Junior boys 15-16: Added from the Berkeley Omnium example \(2026 season\)/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish version 1' })).toBeDisabled();
});

test('a weekend can use different collegiate, junior, and women’s presets on each day', async ({ page }) => {
  const org = await page.request.post('/api/organizations', { data: { name: 'Fictional Preset Weekend' } });
  expect(org.status(), await org.text()).toBe(201);
  const { id: organizationId } = await org.json() as { id: string };
  const draft = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Fictional Preset Weekend', template: 'weekend', startDate: '2027-05-01', timeZone: 'America/Los_Angeles', venue: '' },
  });
  expect(draft.status(), await draft.text()).toBe(201);
  const { id: eventId, config } = await draft.json() as { id: string; config: Config };
  const [road, criterium] = config.races;
  const selections = [
    { raceId: road.id, names: ['Collegiate men A', 'Junior girls 15-16', "Women's Long Race"] },
    { raceId: criterium.id, names: ["Women's Collegiate C/D", 'Junior 15-16', "Women's 4/Novice"] },
  ];

  for (const { raceId, names } of selections) {
    await page.goto(`/#/events/${eventId}/race/${raceId}`);
    await page.getByRole('button', { name: 'Add from presets' }).click();
    const picker = page.getByRole('region', { name: 'Add categories from presets' });
    for (const name of names) {
      await picker.getByRole('checkbox', { name, exact: true }).check();
    }
    await picker.getByRole('button', { name: 'Add 3 categories' }).click();
    for (const name of names) {
      await expect(page.locator('.cat-row').filter({ hasText: name })).toBeVisible();
    }
    await expect(page.locator('.save')).toContainText('All changes saved');
  }

  const updated = await page.request.get(`/api/events/${eventId}`);
  expect(updated.status(), await updated.text()).toBe(200);
  const { config: saved } = await updated.json() as { config: Config };
  for (const { raceId, names } of selections) {
    const categories = saved.categories.filter((category) => category.raceId === raceId);
    expect(categories.map((category) => category.name).sort()).toEqual([...names].sort());
    expect(categories.every((category) => category.needsReview)).toBe(true);
  }
});
