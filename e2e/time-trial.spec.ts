// @covers src/shared/timeTrial.ts
// @covers src/shared/schema.ts
// @covers src/shared/validation.ts
// @covers src/web/Builder.tsx
// @covers src/web/FieldBoard.tsx
// @covers src/web/CategoryEditor.tsx
// @covers src/web/Publish.tsx
// @covers src/server/app.ts
import { configFromTemplate, newCategory } from '../src/shared/factory';
import type { Category, EventConfig, StartGroup } from '../src/shared/schema';
import { timeTrialStartTimes } from '../src/shared/timeTrial';
import { expect, test, type Page } from './fixtures';

// Individual time trials (owner decisions, November 29, 2026). The race type and the seconds between riders are stored
// on the draft. The schedule screen labels a time trial, and publishing stays blocked until every time-trial start
// group has an interval. The start list that will show each rider's time is not on a screen yet, so the order rule is
// checked here against the shared function that screen will use.

const INTERVAL = 'needs the seconds between riders (10 to 300) for the time trial.';
const DISTANCE = 'is a time trial; set its distance.';

type Saved = { id: string; revision: number; config: EventConfig; issues: { message: string }[] };

async function createDraft(page: Page, name: string): Promise<Saved> {
  const org = await (await page.request.post('/api/organizations', { data: { name: `${name} ${Date.now()}` } })).json();
  const created = await page.request.post(`/api/organizations/${org.id}/events`, {
    data: { name, template: 'road_race', startDate: '2027-04-16', timeZone: 'America/Los_Angeles', venue: '' },
  });
  expect(created.ok()).toBe(true);
  return created.json();
}

/** One named start group and one category, so the draft can be published apart from time-trial rules. */
function addOpenField(config: EventConfig, length: Category['length']) {
  const race = config.races[0];
  const group: StartGroup = { id: 'sg-open', raceId: race.id, name: 'Open', startTime: '09:00', stagingTime: null, fieldLimit: null };
  config.startGroups.push(group);
  const category = newCategory(config, race.id);
  category.name = 'Category 3';
  category.timingCode = 'TT3';
  category.startGroupId = group.id;
  category.classifications = [{ code: 'TT3', label: 'Category 3' }];
  category.length = length;
  config.categories.push(category);
  return { race, group, category };
}

async function save(page: Page, event: Saved, config: EventConfig): Promise<Saved> {
  const res = await page.request.put(`/api/events/${event.id}/config`, { data: { config, revision: event.revision } });
  expect(res.ok()).toBe(true);
  return res.json();
}

test('a time trial is labeled, blocks publishing without a rider interval, and publishes once the interval and distance are set', { tag: '@smoke' }, async ({ page }) => {
  let event = await createDraft(page, 'Friday time trial');
  const { race } = addOpenField(event.config, { kind: 'duration', minutes: 20, plusLaps: null });
  race.discipline = 'time_trial';
  race.name = 'Friday time trial';
  event = await save(page, event, event.config);

  await page.goto(`/#/events/${event.id}/race/${race.id}`);
  await expect(page.getByRole('heading', { name: 'Friday time trial', level: 2 })).toBeVisible();
  await expect(page.locator('.race-head__course')).toContainText('Time trial');
  await expect(page.getByRole('article', { name: 'Open' })).toContainText(INTERVAL);
  await page.getByRole('button', { name: 'Category 3', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Problems in this category' })).toContainText(DISTANCE);

  await page.goto(`/#/events/${event.id}/publish`);
  const publish = page.getByRole('button', { name: 'Publish version 1' });
  await expect(publish).toBeDisabled();
  // The publish checklist and the side checks both list the same interval error.
  await expect(page.getByText(INTERVAL)).toHaveCount(2);
  await expect(page.getByText('Fix the errors above to publish.')).toBeVisible();
  await expect(page.getByLabel(/I have reviewed the/)).toBeDisabled();

  const group = event.config.startGroups[0];
  group.intervalSeconds = 30;
  event.config.categories[0].length = { kind: 'distance', distance: 10, unit: 'mi', laps: null, partialFinalLap: false };
  event = await save(page, event, event.config);
  expect(event.config.races[0].discipline).toBe('time_trial');
  expect(event.config.startGroups[0].intervalSeconds).toBe(30);

  // Hash routing keeps the open draft in memory, so reload to read the saved interval.
  await page.reload();
  await page.goto(`/#/events/${event.id}/race/${race.id}`);
  await expect(page.locator('.race-head__course')).toContainText('Time trial');
  await expect(page.getByRole('article', { name: 'Open' })).not.toContainText('seconds between riders');
  await page.getByRole('button', { name: 'Category 3', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Problems in this category' })).not.toContainText('set its distance');

  await page.goto(`/#/events/${event.id}/publish`);
  await expect(page.getByText('seconds between riders')).toHaveCount(0);
  await expect(page.getByText('set its distance')).toHaveCount(0);
  const acknowledge = page.getByLabel(/I have reviewed the/);
  await expect(acknowledge).toBeEnabled();
  await acknowledge.check();
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(page.locator('.publish-box .note')).toContainText('Published as version 1');
});

test('a start interval must be from 10 to 300 seconds, and a road race does not ask for one', async ({ page }) => {
  let event = await createDraft(page, 'Interval bounds');
  const { race } = addOpenField(event.config, { kind: 'distance', distance: 10, unit: 'km', laps: null, partialFinalLap: false });
  race.discipline = 'time_trial';
  event.config.startGroups[0].intervalSeconds = 30;
  event = await save(page, event, event.config);

  for (const intervalSeconds of [9, 301, 10.5]) {
    const rejected = await page.request.put(`/api/events/${event.id}/config`, {
      data: {
        revision: event.revision,
        config: { ...event.config, startGroups: [{ ...event.config.startGroups[0], intervalSeconds }] },
      },
    });
    expect(rejected.status()).toBe(400);
    const body = await rejected.json();
    expect(body.error).toBe('Some fields are not valid.');
    expect(body.details).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'config.startGroups.0.intervalSeconds' })]));
    const stored = (await (await page.request.get(`/api/events/${event.id}`)).json()) as Saved;
    expect(stored.revision).toBe(event.revision);
    expect(stored.config.startGroups[0].intervalSeconds).toBe(30);
  }

  for (const intervalSeconds of [10, 300]) {
    event = await save(page, event, { ...event.config, startGroups: [{ ...event.config.startGroups[0], intervalSeconds }] });
    expect(event.config.startGroups[0].intervalSeconds).toBe(intervalSeconds);
  }

  const road = await createDraft(page, 'Road race interval');
  addOpenField(road.config, { kind: 'duration', minutes: 40, plusLaps: null });
  const savedRoad = await save(page, road, road.config);
  expect(savedRoad.issues.map((issue) => issue.message).join('\n')).not.toContain('seconds between riders');
  expect(savedRoad.issues.map((issue) => issue.message).join('\n')).not.toContain('set its distance');
  await page.goto(`/#/events/${savedRoad.id}/race/${savedRoad.config.races[0].id}`);
  await expect(page.locator('.race-head__course')).toContainText('Road race');
  await expect(page.locator('.race-head__course')).not.toContainText('Time trial');
  await expect(page.getByText('seconds between riders')).toHaveCount(0);
  await page.getByRole('button', { name: 'Category 3', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Problems in this category' })).not.toContainText('set its distance');
});

test('riders go one at a time, and a later group keeps its configured start', { tag: '@smoke' }, () => {
  const config = configFromTemplate({ name: 'Friday TT', template: 'road_race', startDate: '2027-04-16', timeZone: 'America/Los_Angeles', venue: '' });
  const race = config.races[0];
  race.discipline = 'time_trial';
  const juniors: StartGroup = { id: 'sg-a-juniors', raceId: race.id, name: 'Juniors', startTime: '09:00', stagingTime: null, fieldLimit: null, intervalSeconds: 30 };
  const seniors: StartGroup = { id: 'sg-b-seniors', raceId: race.id, name: 'Seniors', startTime: '10:00', stagingTime: null, fieldLimit: null, intervalSeconds: 60 };
  config.startGroups.push(juniors, seniors);
  const category = (name: string, sortOrder: number, startGroupId: string) => {
    const created: Category = { ...newCategory(config, race.id), name, sortOrder, startGroupId, length: { kind: 'distance', distance: 10, unit: 'mi', laps: null, partialFinalLap: false } };
    config.categories.push(created);
    return created;
  };
  const j15 = category('J15', 0, juniors.id);
  const j17 = category('J17', 1, juniors.id);
  const elite = category('E3', 2, seniors.id);

  const spaced = timeTrialStartTimes(config, race.id, [
    { entryId: 'e-j17-early', categoryId: j17.id, registeredAt: '2027-03-01T10:00:00Z' },
    { entryId: 'e-j15-late', categoryId: j15.id, registeredAt: '2027-03-05T10:00:00Z' },
    { entryId: 'e-j15-early', categoryId: j15.id, registeredAt: '2027-03-02T10:00:00Z' },
    { entryId: 'e-elite-2', categoryId: elite.id, registeredAt: '2027-03-04T10:00:00Z' },
    { entryId: 'e-elite-1', categoryId: elite.id, registeredAt: '2027-03-03T10:00:00Z' },
  ]).times;
  expect(spaced.get('e-j15-early')).toBe('09:00:00');
  expect(spaced.get('e-j15-late')).toBe('09:00:30');
  expect(spaced.get('e-j17-early')).toBe('09:01:00');
  expect(spaced.get('e-elite-1')).toBe('10:00:00');
  expect(spaced.get('e-elite-2')).toBe('10:01:00');

  // The same instant written two ways ties; the earlier instant wins even with an offset.
  const order = timeTrialStartTimes(config, race.id, [
    { entryId: 'later', categoryId: j15.id, registeredAt: '2027-03-01T10:00:00.500Z' },
    { entryId: 'earlier', categoryId: j15.id, registeredAt: '2027-03-01T02:00:00-08:00' },
  ]).times;
  expect([order.get('earlier'), order.get('later')]).toEqual(['09:00:00', '09:00:30']);

  // Both groups set to 09:00: seniors follow one juniors' interval after the juniors' last rider.
  seniors.startTime = '09:00';
  const both = timeTrialStartTimes(config, race.id, [
    { entryId: 'j-a', categoryId: j15.id, registeredAt: '2027-03-01T10:00:00Z' },
    { entryId: 'j-b', categoryId: j15.id, registeredAt: '2027-03-02T10:00:00Z' },
    { entryId: 's-a', categoryId: elite.id, registeredAt: '2027-03-01T10:00:00Z' },
  ]).times;
  expect(new Set(both.values()).size).toBe(3);
  expect(both.get('s-a')).toBe('09:01:00');

  // A later configured start holds once the previous group has finished.
  seniors.startTime = '09:02';
  expect(timeTrialStartTimes(config, race.id, [
    { entryId: 'j-a', categoryId: j15.id, registeredAt: '2027-03-01T10:00:00Z' },
    { entryId: 's-a', categoryId: elite.id, registeredAt: '2027-03-01T10:00:00Z' },
  ]).times.get('s-a')).toBe('09:02:00');

  juniors.startTime = '23:59';
  juniors.intervalSeconds = 60;
  const late = timeTrialStartTimes(config, race.id, [
    { entryId: 'first', categoryId: j15.id, registeredAt: '2027-03-01T10:00:00Z' },
    { entryId: 'second', categoryId: j15.id, registeredAt: '2027-03-02T10:00:00Z' },
  ]);
  expect(late.times.get('first')).toBe('23:59:00');
  expect(late.times.has('second')).toBe(false);
  expect(late.pastMidnight).toEqual(['second']);

  juniors.intervalSeconds = null;
  expect(timeTrialStartTimes(config, race.id, [{ entryId: 'e1', categoryId: j15.id, registeredAt: '2027-03-01T10:00:00Z' }]).times.size).toBe(0);
  juniors.intervalSeconds = 30;
  race.discipline = 'road_race';
  expect(timeTrialStartTimes(config, race.id, [{ entryId: 'e1', categoryId: j15.id, registeredAt: '2027-03-01T10:00:00Z' }]).times.size).toBe(0);
});
