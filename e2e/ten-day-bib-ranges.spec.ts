// @covers src/shared/checkin.ts
// @covers src/shared/schema.ts
// @covers src/server/checkin.ts
// @covers src/web/CheckIn.tsx
import { addDays } from '../src/shared/factory';
import type { EventConfig } from '../src/shared/schema';
import { expect, test } from './fixtures';

test('a ten-day program can save one bib range per race day', { tag: '@smoke' }, async ({ page }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Fictional Ten Day Bibs' } });
  expect(organization.status()).toBe(201);
  const { id: organizationId } = await organization.json() as { id: string };
  const made = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Fictional Ten Day Bibs', template: 'criterium', startDate: '2027-04-27', timeZone: 'America/Los_Angeles' },
  });
  expect(made.status()).toBe(201);
  const { id: eventId } = await made.json() as { id: string };
  const eventUrl = `/api/events/${eventId}`;
  const current = await (await page.request.get(eventUrl)).json() as { config: EventConfig; revision: number };
  const start = current.config.days[0].date;
  current.config.days = [
    { ...current.config.days[0], label: 'Day 1' },
    ...Array.from({ length: 9 }, (_, index) => ({
      id: `day_ten_${index + 2}`,
      date: addDays(start, index + 1),
      label: `Day ${index + 2}`,
    })),
  ];
  const savedDays = await page.request.put(`${eventUrl}/config`, { data: { config: current.config, revision: current.revision } });
  expect(savedDays.status()).toBe(200);

  await page.goto(`/#/events/${eventId}/check-in`);
  const raceDays = page.getByRole('radiogroup', { name: 'Race day' });
  await expect(raceDays.getByRole('radio')).toHaveCount(10);
  await expect(raceDays).toContainText('Day 10');

  await page.getByRole('button', { name: 'Bib ranges', exact: true }).click();
  const form = page.getByRole('form', { name: 'Bib ranges', exact: true });
  await form.getByRole('radio', { name: 'New bib each day' }).check();
  await expect(form.locator('.ci-bibs__range')).toHaveCount(10);
  for (let n = 1; n <= 10; n++) {
    const row = form.locator('.ci-bibs__range').filter({ has: page.getByText(`Day ${n}`, { exact: true }) });
    await row.getByRole('textbox', { name: 'First', exact: true }).fill(String(n * 100));
    await row.getByRole('textbox', { name: 'Last', exact: true }).fill(String(n * 100 + 49));
  }
  await form.getByRole('button', { name: 'Save bib ranges', exact: true }).click();
  await expect(form.getByText('Saved', { exact: true })).toBeVisible();

  const list = await (await page.request.get(`/api/events/${eventId}/check-in`)).json() as {
    days: { id: string; label: string }[];
    settings: { scope: string; ranges: { scope: string; first: number; last: number }[] };
  };
  expect(list.days.map((day) => day.label)).toEqual(Array.from({ length: 10 }, (_, index) => `Day ${index + 1}`));
  expect(list.settings.scope).toBe('day');
  expect(list.settings.ranges).toEqual(list.days.map((day, index) => ({
    scope: day.id,
    first: (index + 1) * 100,
    last: (index + 1) * 100 + 49,
  })));

  await page.reload();
  await page.getByRole('button', { name: 'Bib ranges', exact: true }).click();
  const reloaded = page.getByRole('form', { name: 'Bib ranges', exact: true });
  await expect(reloaded.getByRole('radio', { name: 'New bib each day' })).toBeChecked();
  const day10 = reloaded.locator('.ci-bibs__range').filter({ has: page.getByText('Day 10', { exact: true }) });
  await expect(day10.getByRole('textbox', { name: 'First', exact: true })).toHaveValue('1000');
  await expect(day10.getByRole('textbox', { name: 'Last', exact: true })).toHaveValue('1049');

  const refused = await page.request.put(`${eventUrl}/bib-settings`, {
    data: {
      scope: 'day',
      ranges: [
        ...list.settings.ranges,
        { scope: 'day_extra', first: 1100, last: 1149 },
      ],
    },
  });
  expect(refused.status()).toBe(400);
});
