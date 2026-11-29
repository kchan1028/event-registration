// @covers src/web/StartLists.tsx
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('an organizer moves a time-trial rider earlier before locking, and the order is fixed after the lock', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const current = await (await page.request.get(eventUrl)).json();
  const config = structuredClone(current.config);
  const race = config.races.find((r: { discipline: string }) => r.discipline === 'road_race');
  race.discipline = 'time_trial';
  for (const g of config.startGroups.filter((s: { raceId: string }) => s.raceId === race.id)) g.intervalSeconds = 30;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config, revision: current.revision } })).ok()).toBe(true);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  expect((await page.request.post(`${eventUrl}/check-in-demo-riders`)).ok()).toBe(true);

  // A start group with at least two riders, in its current order.
  const overview = await (await page.request.get(`${eventUrl}/start-lists`)).json();
  const rows = overview.races.find((r: { raceId: string }) => r.raceId === race.id).rows as { entryId: string; startGroupId: string; firstName: string; lastName: string; startTime: string }[];
  const groupId = rows.map((r) => r.startGroupId).find((g, _, all) => all.filter((x) => x === g).length >= 2)!;
  const group = rows.filter((r) => r.startGroupId === groupId);
  const [first, second] = group;

  await page.goto(`/#/events/${eventId}/startlists`);
  await page.getByRole('radiogroup', { name: 'Race' }).getByRole('radio', { name: race.name }).check();
  await expect(page.getByText('Move a rider earlier or later within their start group before you lock')).toBeVisible();
  await expect(page.getByRole('button', { name: `Move ${first.firstName} ${first.lastName} earlier` })).toBeDisabled();
  await page.getByRole('button', { name: `Move ${second.firstName} ${second.lastName} earlier` }).click();

  // The second rider now has the first start time, and the first rider the second.
  await expect.poll(async () => {
    const latest = await (await page.request.get(`${eventUrl}/start-lists`)).json();
    const now = latest.races.find((r: { raceId: string }) => r.raceId === race.id).rows.filter((r: { startGroupId: string }) => r.startGroupId === groupId);
    return now.slice(0, 2).map((r: { entryId: string; startTime: string }) => [r.entryId, r.startTime]);
  }).toEqual([[second.entryId, first.startTime], [first.entryId, second.startTime]]);
  expect((await new AxeBuilder({ page }).include('.sl-table').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);

  // After the lock the buttons are gone and the page says the order is fixed.
  await page.getByRole('button', { name: 'Lock start list' }).click();
  await expect(page.getByText('the start order is fixed now that the list is locked')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Move .* earlier$/ })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
