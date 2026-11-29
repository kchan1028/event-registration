import { expect, it } from 'vitest';
import { buildBerkeleyOmniumEvent } from '../src/shared/berkeleyOmnium';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

it('compares confirmed orders by local calendar day and restricts the comparison to the same organization', async () => {
  let now = '2026-03-04T07:55:00.000Z';
  const { app } = await testApp({ now: () => new Date(now) });
  const org = (await app.inject({ method: 'POST', url: '/api/organizations', payload: { name: 'Pace Test Velo' } })).json<{ id: string }>();

  async function event(year: number, organizationId = org.id) {
    const startDate = `${year}-05-01`;
    const { config } = buildBerkeleyOmniumEvent();
    config.event.name = `Fictional Spring Race ${year}`;
    config.days[0].date = startDate;
    config.days[1].date = `${year}-05-02`;
    const created = await app.inject({
      method: 'POST', url: `/api/organizations/${organizationId}/events`,
      payload: { name: config.event.name, template: 'weekend', startDate, timeZone: config.event.timeZone, venue: '' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { id, revision } = created.json<{ id: string; revision: number }>();
    const url = `/api/events/${id}`;
    const saved = await app.inject({ method: 'PUT', url: `${url}/config`, payload: { config, revision } });
    expect(saved.statusCode, saved.body).toBe(200);
    const published = await publishReviewed(app, url, { acknowledgeWarnings: true });
    expect(published.statusCode, published.body).toBe(200);
    return { id, url, config };
  }

  async function order(target: Awaited<ReturnType<typeof event>>, name: string, pay: boolean) {
    const held = await app.inject({
      method: 'POST', url: `/api/rider/events/${target.id}/orders`,
      payload: {
        categoryIds: [target.config.categories.find((category) => category.timingCode === 'RR-M35-34')!.id],
        clientRequestId: `pace-${name}`,
        rider: {
          firstName: name, lastName: 'Example', email: `${name.toLowerCase()}@example.test`,
          team: '', racingAge: 40, licenseType: 'annual', licenseCategory: '3', competitionClass: 'men',
          collegiateDivision: null, guardian: null,
          emergencyContact: { name: 'Pat Example', phone: '202-555-0188' },
        },
        waiver: { version: target.config.registration.waiverVersion, read: true, agreed: true, signatureName: `${name} Example`, signerRole: 'rider' },
      },
    });
    expect(held.statusCode, held.body).toBe(201);
    if (!pay) return null;
    const { id } = held.json<{ id: string }>();
    const paid = await app.inject({ method: 'POST', url: `/api/orders/${id}/payment`, payload: { attemptId: `pace-pay-${name}`, outcome: 'success' } });
    expect(paid.statusCode, paid.body).toBe(200);
    return paid.json<{ entries: { id: string }[] }>().entries[0].id;
  }

  const prior = await event(2026);
  const priorEntryId = await order(prior, 'Prior', true);
  now = '2027-03-04T07:55:00.000Z';
  const current = await event(2027);
  await order(current, 'Early', true);
  now = '2027-03-04T08:05:00.000Z';
  await order(current, 'Late', true);
  await order(current, 'Held', false);

  const withdrawal = await app.inject({
    method: 'POST', url: `/api/order-entries/${priorEntryId}/withdraw`, payload: { reason: 'Fictional schedule change' },
  });
  expect(withdrawal.statusCode, withdrawal.body).toBe(200);
  const path = `${current.url}/registration-pace`;
  const response = await app.inject({ url: `${path}?priorEventId=${prior.id}` });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toMatchObject({
    generatedAt: now,
    current: { id: current.id, demo: true, firstDay: '2027-05-01', days: [
      { dayOffset: -59, confirmedOrders: 1, cumulativeConfirmedOrders: 1 },
      { dayOffset: -58, confirmedOrders: 1, cumulativeConfirmedOrders: 2 },
    ] },
    prior: { id: prior.id, days: [{ dayOffset: -59, confirmedOrders: 1, cumulativeConfirmedOrders: 1 }] },
  });
  expect(response.body).not.toContain('@example.test');
  const options = await app.inject({ url: `${path}/options` });
  expect(options.statusCode, options.body).toBe(200);
  expect(options.json()).toEqual([{ id: prior.id, name: 'Fictional Spring Race 2026', firstDay: '2026-05-01', demo: true }]);

  const outsider = as('outsider@pace.test');
  expect((await app.inject({ url: `${path}?priorEventId=${prior.id}`, headers: outsider })).statusCode).toBe(404);
  const other = (await app.inject({ method: 'POST', url: '/api/organizations', payload: { name: 'Other Pace Test Velo' } })).json<{ id: string }>();
  const unrelated = await event(2026, other.id);
  expect((await app.inject({ url: `${path}?priorEventId=${unrelated.id}` })).statusCode).toBe(404);
  expect((await app.inject({ url: `${path}?priorEventId=${current.id}` })).statusCode).toBe(400);
});
