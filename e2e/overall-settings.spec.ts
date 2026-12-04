// @covers src/web/EventSettings.tsx
// @covers src/shared/pricing.ts
// @covers src/shared/schema.ts
import { expect, test, type Page } from './fixtures';
import type { EventConfig } from '../src/shared/schema';

async function programWithRaces(page: Page, count: number) {
  const made = await page.request.post('/api/demo');
  expect(made.status(), await made.text()).toBe(201);
  const { eventId } = await made.json() as { eventId: string };
  const url = `/api/events/${eventId}`;
  const { config, revision } = await (await page.request.get(url)).json() as { config: EventConfig; revision: number };
  for (let i = config.races.length; i < count; i++) {
    config.races.push({ id: `race_extra_${i}`, dayId: config.days[0].id, name: `Extra race ${i}`, discipline: 'criterium', course: '' });
  }
  const saved = await page.request.put(`${url}/config`, { data: { config, revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  return { eventId, url, config };
}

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

test('an organizer can select ten package races from a longer program', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, url, config } = await programWithRaces(page, 11);
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByRole('button', { name: 'Add bundle' }).click();
  const bundle = page.getByRole('group', { name: 'Bundle Weekend entry' });
  const races = page.getByRole('group', { name: 'Races in Weekend entry', exact: true }).last();
  const choices = races.getByRole('checkbox');
  await expect(bundle.getByText('Choose up to 10 races.', { exact: true })).toBeVisible();
  await expect(choices).toHaveCount(11);
  await expect(races.locator('input:checked')).toHaveCount(0);
  for (let i = 0; i < 10; i++) await choices.nth(i).check();
  await expect(choices.nth(10)).toBeDisabled();
  await expect.poll(async () => {
    const draft = await (await page.request.get(url)).json();
    return draft.config.registration.bundles.at(-1).raceIds;
  }).toEqual(config.races.slice(0, 10).map((race) => race.id));
  await choices.nth(0).uncheck();
  await expect(choices.nth(10)).toBeEnabled();
  await choices.nth(10).check();
  await expect.poll(async () => {
    const draft = await (await page.request.get(url)).json();
    return draft.config.registration.bundles.at(-1).raceIds;
  }).toEqual(config.races.slice(1, 11).map((race) => race.id));
});

test('a ten-race program starts a new package with every race selected', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, url, config } = await programWithRaces(page, 10);
  const existingRaceIds = [...config.registration.bundles[0].raceIds];
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByRole('button', { name: 'Add bundle' }).click();
  const races = page.getByRole('group', { name: 'Races in Weekend entry', exact: true }).last();
  const choices = races.getByRole('checkbox');
  await expect(page.getByRole('group', { name: 'Bundle Weekend entry' }).getByText('Choose up to 10 races.', { exact: true })).toBeVisible();
  await expect(choices).toHaveCount(10);
  await expect(races.locator('input:checked')).toHaveCount(10);
  await expect(races.locator('input:disabled')).toHaveCount(0);
  await expect.poll(async () => {
    const draft = await (await page.request.get(url)).json() as { config: EventConfig };
    return {
      existing: draft.config.registration.bundles[0].raceIds,
      added: draft.config.registration.bundles.at(-1)?.raceIds,
    };
  }).toEqual({ existing: existingRaceIds, added: config.races.map((race) => race.id) });
});

test('the draft accepts a ten-race package and refuses an eleventh race', async ({ page }) => {
  const { url, config } = await programWithRaces(page, 11);
  const loaded = await (await page.request.get(url)).json() as { config: EventConfig; revision: number };
  const ten = config.races.slice(0, 10).map((race) => race.id);
  loaded.config.registration.bundles[0].raceIds = ten;
  const saved = await page.request.put(`${url}/config`, { data: { config: loaded.config, revision: loaded.revision } });
  const savedText = await saved.text();
  expect(saved.status(), savedText).toBe(200);
  const afterTen = JSON.parse(savedText) as { config: EventConfig; revision: number };
  expect(afterTen.config.registration.bundles[0].raceIds).toEqual(ten);

  afterTen.config.registration.bundles[0].raceIds = config.races.map((race) => race.id);
  const rejected = await page.request.put(`${url}/config`, { data: { config: afterTen.config, revision: afterTen.revision } });
  const rejectedText = await rejected.text();
  expect(rejected.status(), rejectedText).toBe(400);
  expect(rejectedText).toContain('raceIds');
  expect(rejectedText).toContain('10');

  const current = await (await page.request.get(url)).json() as { config: EventConfig };
  expect(current.config.registration.bundles[0].raceIds).toEqual(ten);
});

test('an organizer can save an explicit package category combination and restore unrestricted categories', async ({ page }) => {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const { config } = await (await page.request.get(eventUrl)).json() as { config: import('../src/shared/schema').EventConfig };
  const selected = ['RR-M35-34', 'CR-M35-34'].map((code) => config.categories.find((category) => category.timingCode === code)!);
  await page.goto(`/#/events/${eventId}/setup`);
  const form = page.getByRole('group', { name: 'Package category combinations' });
  const add = form.getByRole('button', { name: 'Add combination' });
  await expect(add).toBeDisabled();
  for (const category of selected) {
    const race = config.races.find((candidate) => candidate.id === category.raceId)!;
    const day = config.days.find((candidate) => candidate.id === race.dayId)!;
    await form.getByRole('combobox', { name: `${race.name} (${day.label})` }).selectOption(category.id);
  }
  await expect(add).toBeEnabled();
  await add.click();
  await expect.poll(async () => (await (await page.request.get(eventUrl)).json()).config.registration.bundles[0].categoryCombinations)
    .toEqual([selected.map((category) => category.id)]);
  await page.reload();
  const allowAll = form.getByRole('button', { name: 'Allow any category combination' });
  await expect(allowAll).toBeVisible();
  await allowAll.click();
  await expect.poll(async () => (await (await page.request.get(eventUrl)).json()).config.registration.bundles[0].categoryCombinations)
    .toBeUndefined();
});

test('an organizer cannot add the same package combination twice and can remove one of several', async ({ page }) => {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const { config } = await (await page.request.get(eventUrl)).json() as { config: EventConfig };
  const byCode = (code: string) => config.categories.find((category) => category.timingCode === code)!;
  const first = [byCode('RR-M35-34'), byCode('CR-M35-34')];
  const second = [byCode('RR-M50-34'), byCode('CR-M50-34')];
  const saved = async () => (await (await page.request.get(eventUrl)).json()).config.registration.bundles[0].categoryCombinations;

  await page.goto(`/#/events/${eventId}/setup`);
  const form = page.getByRole('group', { name: 'Package category combinations' });
  await expect(form).toContainText('Any eligible category in each included race can use this package.');
  const add = form.getByRole('button', { name: 'Add combination' });
  const choose = async (pair: typeof first) => {
    for (const category of pair) {
      const race = config.races.find((candidate) => candidate.id === category.raceId)!;
      const day = config.days.find((candidate) => candidate.id === race.dayId)!;
      await form.getByRole('combobox', { name: `${race.name} (${day.label})` }).selectOption(category.id);
    }
  };

  await choose(first);
  await add.click();
  await expect.poll(saved).toEqual([first.map((c) => c.id)]);
  await expect(form).toContainText('The package applies to these combinations.');
  await choose(first);
  await expect(add).toBeDisabled();
  await choose(second);
  await expect(add).toBeEnabled();
  await add.click();
  await expect.poll(saved).toEqual([first.map((c) => c.id), second.map((c) => c.id)]);

  await expect(form.getByRole('button', { name: 'Allow any category combination' })).toHaveCount(0);
  await form.getByRole('button', { name: 'Remove combination 1' }).click();
  await expect.poll(saved).toEqual([second.map((c) => c.id)]);
  await expect(form.getByRole('listitem')).toHaveCount(1);
  await expect(form.getByRole('listitem')).toContainText(second.map((c) => c.name).join(' · '));
});

test('an organizer can enable and disable rider transfers in event setup', async ({ page }) => {
  const { eventId, url } = await programWithRaces(page, 2);
  await page.goto(`/#/events/${eventId}/setup`);
  const transfers = page.getByRole('checkbox', { name: 'Allow riders to transfer paid registrations to another person' });
  await expect(transfers).not.toBeChecked();

  for (const enabled of [true, false]) {
    await transfers.setChecked(enabled);
    await expect.poll(async () => {
      const { config } = await (await page.request.get(url)).json() as { config: EventConfig };
      return config.registration.riderTransfersEnabled;
    }).toBe(enabled);
    await page.reload();
    await expect(transfers).toBeChecked({ checked: enabled });
  }
});
