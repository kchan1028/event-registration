import { expect, it } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { isRealDate, isTimeZone } from '../src/shared/calendar';
import { couponInputSchema } from '../src/shared/coupons';
import { testApp } from './support/db';

type Payload = { id: string; revision: number; config: EventConfig };

async function setup() {
  const { app, repo } = await testApp();
  const org = (await app.inject({ method: 'POST', url: '/api/organizations', payload: { name: 'Example Club' } })).json() as { id: string };
  const create = (change: object) => app.inject({
    method: 'POST',
    url: `/api/organizations/${org.id}/events`,
    payload: { name: 'Example Race', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles', ...change },
  });
  const event = (await create({})).json() as Payload;
  const save = (config: unknown, revision = event.revision) => app.inject({ method: 'PUT', url: `/api/events/${event.id}/config`, payload: { revision, config } });
  return { app, repo, org, create, event, save };
}

it('knows which dates and time zones exist', () => {
  for (const date of ['2028-02-29', '2027-12-31']) expect(isRealDate(date), date).toBe(true);
  for (const date of ['2027-02-29', '2027-02-30', '2027-04-31', '2027-13-01', '2027-00-10', '2027-01-00', '0000-01-01', '2027-1-1', '']) expect(isRealDate(date), date).toBe(false);
  for (const zone of ['America/Los_Angeles', 'America/Argentina/Buenos_Aires', 'UTC', 'EST5EDT', 'PST8PDT', 'Etc/GMT+8']) expect(isTimeZone(zone), zone).toBe(true);
  for (const zone of ['Mars/Olympus', '+05:00', '-08:00', '0800', 'America/Los_Angeles ', '']) expect(isTimeZone(zone), zone).toBe(false);
});

it('refuses a new event on a date or in a time zone that does not exist', async () => {
  const { app, create } = await setup();
  const date = await create({ startDate: '2027-02-30' });
  expect(date.statusCode).toBe(400);
  expect(date.json().details).toEqual([{ path: 'startDate', message: 'Enter a date that exists.' }]);
  const zone = await create({ timeZone: 'Mars/Olympus' });
  expect(zone.statusCode).toBe(400);
  expect(zone.json().details).toEqual([{ path: 'timeZone', message: 'Choose a time zone from the list.' }]);
  await app.close();
});

it('names every date and time zone that does not exist when a draft is saved, and stores nothing', async () => {
  const { app } = await testApp();
  const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json() as { eventId: string };
  const event = (await app.inject({ method: 'GET', url: `/api/events/${eventId}` })).json() as Payload;
  const config = structuredClone(event.config);
  config.event.timeZone = 'Mars/Olympus';
  config.days[0].date = '2027-06-31';
  config.categories[0].registration = { opensAt: '2027-02-30T08:00', closesAt: '2027-04-31T08:00' };
  config.categories[0].pricing.priceChanges = [{ effectiveFrom: '2027-05-01', cents: 100 }, { effectiveFrom: '2027-05-32', cents: 200 }];
  const refused = await app.inject({ method: 'PUT', url: `/api/events/${eventId}/config`, payload: { revision: event.revision, config } });
  expect(refused.statusCode).toBe(400);
  expect((refused.json().details as { path: string }[]).map((d) => d.path)).toEqual([
    'config.event.timeZone',
    'config.days.0.date',
    'config.categories.0.registration.opensAt',
    'config.categories.0.registration.closesAt',
    'config.categories.0.pricing.priceChanges.1.effectiveFrom',
  ]);
  const stored = (await app.inject({ method: 'GET', url: `/api/events/${event.id}` })).json() as Payload;
  expect(stored.revision).toBe(event.revision);
  expect(stored.config).toEqual(event.config);
  await app.close();
});

it('still opens a draft stored with a date that does not exist, so it can be corrected', async () => {
  const { app, repo, event, save } = await setup();
  const config = structuredClone(event.config);
  config.days[0].date = '2027-02-30';
  await repo.saveDraft(event.id, event.revision, config);
  const opened = await app.inject({ method: 'GET', url: `/api/events/${event.id}` });
  expect(opened.statusCode).toBe(200);
  const draft = opened.json() as Payload;
  expect(draft.config.days[0].date).toBe('2027-02-30');
  draft.config.days[0].date = '2027-02-28';
  expect((await save(draft.config, draft.revision)).statusCode).toBe(200);
  await app.close();
});

it('refuses a coupon that starts or ends on a date that does not exist', () => {
  const coupon = { kind: 'fixed', code: 'SPRING', amountCents: 500, categoryIds: [], validFrom: null, validUntil: null, maxRedemptions: null, maxPerRider: null };
  expect(couponInputSchema.safeParse({ ...coupon, validFrom: '2027-02-28T08:00' }).success).toBe(true);
  for (const field of ['validFrom', 'validUntil']) {
    const issues = couponInputSchema.safeParse({ ...coupon, [field]: '2027-02-30T08:00' }).error!.issues;
    expect(issues.map((i) => [i.path[0], i.message])).toEqual([[field, 'Enter a date that exists.']]);
  }
});

it('answers a hidden character with a reason, not a server error', async () => {
  const { app, event, save } = await setup();
  const organization = await app.inject({ method: 'POST', url: '/api/organizations', payload: { name: 'Hidden\u0000Club' } });
  const config = structuredClone(event.config);
  config.event.venue = 'Main\u0000Street';
  for (const refused of [organization, await save(config)]) {
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toContain('hidden character');
  }
  // The refused save left the draft as it was, and the next one works.
  config.event.venue = 'Main Street';
  expect((await save(config)).statusCode).toBe(200);
  await app.close();
});
