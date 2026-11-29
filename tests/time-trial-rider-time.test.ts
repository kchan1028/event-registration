import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/shared/csv';
import type { EventConfig } from '../src/shared/schema';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

// Riders see their own time-trial start time only after the start list is locked (owner decision, November 29, 2026).

type Order = { id: string; entries: { id: string; raceId: string; timeTrial: boolean; startListLocked: boolean; startTime: string | null }[] };

describe('time-trial start time on the order', () => {
  it('shows no time before the lock, then the locked time; a mass-start race keeps its group time', async () => {
    const { app } = await testApp();
    const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string }>();
    const current = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig; revision: number }>();
    const config = structuredClone(current.config);
    const race = config.races.find((r) => r.discipline === 'road_race')!;
    race.discipline = 'time_trial';
    for (const g of config.startGroups.filter((s) => s.raceId === race.id)) g.intervalSeconds = 30;
    expect((await app.inject({ method: 'PUT', url: `/api/events/${eventId}/config`, payload: { config, revision: current.revision } })).statusCode).toBe(200);
    expect((await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/check-in-demo-riders` })).statusCode).toBeLessThan(300);

    const orders = (await app.inject({ url: `/api/events/${eventId}/orders` })).json<Order[]>();
    const order = orders.find((o) => o.entries.some((e) => e.raceId === race.id))!;
    const ttEntry = () => order.entries.find((e) => e.raceId === race.id)!;
    const read = async () => (await app.inject({ url: `/api/orders/${order.id}` })).json<Order>();

    // Before the lock: a time trial, with no time yet.
    expect((await read()).entries.find((e) => e.id === ttEntry().id)).toMatchObject({ timeTrial: true, startListLocked: false, startTime: null });

    // After the lock: the time sent in the locked start list.
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/start-lists/${race.id}/lock` })).statusCode).toBeLessThan(300);
    const [header, ...rows] = parseCsv((await app.inject({ url: `/api/events/${eventId}/start-lists/${race.id}/csv` })).body);
    const sent = rows.find((r) => r[header.indexOf('entry_id')] === ttEntry().id)![header.indexOf('start_time')];
    expect(sent).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect((await read()).entries.find((e) => e.id === ttEntry().id)).toMatchObject({ timeTrial: true, startListLocked: true, startTime: sent });

    // A criterium entry keeps its start group's time, as before.
    const crit = config.races.find((r) => r.discipline === 'criterium')!;
    const critOrder = orders.find((o) => o.entries.some((e) => e.raceId === crit.id))!;
    const critEntry = (await app.inject({ url: `/api/orders/${critOrder.id}` })).json<Order>().entries.find((e) => e.raceId === crit.id)!;
    expect(critEntry.timeTrial).toBe(false);
    expect(critEntry.startTime).toMatch(/^\d{2}:\d{2}$/);
  });
});
