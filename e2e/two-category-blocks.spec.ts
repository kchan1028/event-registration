// @covers src/server/app.ts
// @covers src/server/orders.ts
// @covers src/shared/eligibility.ts
// @covers src/shared/checkout.ts
// @covers src/shared/schema.ts
import { addDays, newCategory } from '../src/shared/factory';
import type { EventConfig } from '../src/shared/schema';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('ten dates can publish two independent five-day category and start blocks', { tag: '@smoke' }, async ({ page }) => {
  const org = await page.request.post('/api/organizations', { data: { name: 'Fictional Two-Block Criterium' } });
  expect(org.status(), await org.text()).toBe(201);
  const created = await page.request.post(`/api/organizations/${(await org.json()).id}/events`, {
    data: { name: 'Fictional Two-Block Criterium', template: 'criterium', startDate: '2027-07-16', timeZone: 'America/Chicago' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id, config, revision } = await created.json() as { id: string; config: EventConfig; revision: number };
  const schedule = `/api/events/${id}`;
  const date = config.days[0].date;
  const originalRace = config.races[0];
  config.event.isDemo = true;
  config.registration.waiverVersion = 'fictional-two-block-v1';
  config.registration.waiverText = 'Fictional waiver for local rehearsal only.';
  config.days = Array.from({ length: 10 }, (_, index) => ({
    id: `day_block_${index + 1}`, date: addDays(date, index), label: `Day ${index + 1}`,
  }));
  config.races = config.days.map((day, index) => ({
    ...originalRace, id: `race_block_${index + 1}`, dayId: day.id, name: day.label,
  }));
  config.displayGroups = [];
  config.startGroups = config.races.map((race, index) => ({
    id: `start_block_${index + 1}`, raceId: race.id, name: 'Fictional open start',
    startTime: index < 5 ? '10:00' : '11:00', stagingTime: null, fieldLimit: index < 5 ? 40 : 60,
  }));
  config.categories = config.races.map((race, index) => {
    const item = newCategory(config, race.id);
    const early = index < 5;
    item.name = early ? 'First block Category 2' : 'Second block Categories 2 and 3';
    item.timingCode = `BLOCK-${index + 1}`;
    item.classifications = [{ code: item.timingCode, label: item.name }];
    item.eligibility.paths[0].licenseCategories = early ? ['2'] : ['2', '3'];
    item.startGroupId = config.startGroups[index].id;
    item.pricing.baseCents = early ? 4500 : 5000;
    return item;
  });
  const save = await page.request.put(`${schedule}/config`, { data: { config, revision } });
  expect(save.status(), await save.text()).toBe(200);
  const published = await publishReviewed(page.request, schedule, { acknowledgeWarnings: true });
  expect(published.status(), await published.text()).toBe(200);
  const readPublished = async () => (await (await page.request.get(`/api/public/events/${id}`)).json()).config as EventConfig;
  const before = await readPublished();
  expect(before.categories.map((category) => category.eligibility.paths[0].licenseCategories)).toEqual([
    ...Array.from({ length: 5 }, () => ['2']), ...Array.from({ length: 5 }, () => ['2', '3']),
  ]);
  expect(before.startGroups.map(({ startTime, fieldLimit }) => [startTime, fieldLimit])).toEqual([
    ...Array.from({ length: 5 }, () => ['10:00', 40]), ...Array.from({ length: 5 }, () => ['11:00', 60]),
  ]);
  expect(before.registration.bundles).toEqual([]);
  const edit = await (await page.request.get(schedule)).json() as { config: EventConfig; revision: number };
  edit.config.startGroups[5].startTime = '11:30';
  edit.config.categories[5].pricing.baseCents = 5200;
  const saved = await page.request.put(`${schedule}/config`, { data: edit });
  expect(saved.status(), await saved.text()).toBe(200);
  expect((await publishReviewed(page.request, schedule, { acknowledgeWarnings: true })).status()).toBe(200);
  const after = await readPublished();
  expect(after.categories.slice(0, 5)).toEqual(before.categories.slice(0, 5));
  expect(after.startGroups.slice(0, 5)).toEqual(before.startGroups.slice(0, 5));
  expect(after.categories[5].pricing.baseCents).toBe(5200);
  expect(after.startGroups[5].startTime).toBe('11:30');

  const email = 'fictional-block-rider@example.test';
  const headers = { Authorization: `Bearer test:${email}` };
  const reserve = (categoryId: string, clientRequestId: string) => page.request.post(`/api/rider/events/${id}/orders`, {
    headers,
    data: {
      clientRequestId, categoryIds: [categoryId], selfRegistrationConfirmed: true,
      rider: {
        firstName: 'Fictional', lastName: 'Rider', email, team: '', racingAge: 40,
        licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0180' },
      },
      waiver: { version: after.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  const firstBlock = await reserve(after.categories[0].id, 'fictional-first-block');
  expect(firstBlock.status()).toBe(422);
  expect((await firstBlock.json()).error).toContain('not eligible');
  const secondBlock = await reserve(after.categories[5].id, 'fictional-second-block');
  expect(secondBlock.status(), await secondBlock.text()).toBe(201);
  const held = await secondBlock.json();
  expect(held).toMatchObject({ totalCents: 5200, quote: { bundle: null }, entries: [{ categoryId: after.categories[5].id }] });
  const paid = await page.request.post(`/api/orders/${held.id}/payment`, {
    headers, data: { attemptId: `fictional-block-payment-${held.id}`, outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  expect(await paid.json()).toMatchObject({ status: 'confirmed', entries: [{ categoryId: after.categories[5].id }] });
});
