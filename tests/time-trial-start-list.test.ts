import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/shared/csv';
import { formatTime } from '../src/shared/format';
import type { EventConfig } from '../src/shared/schema';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

// A time trial's start list and timer export give each rider their own start time (owner decisions, November 29, 2026).

describe('time-trial start list', () => {
  it('gives each rider in a time trial their own start time, one at a time, in start order', async () => {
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

    const [header, ...rows] = parseCsv((await app.inject({ url: `/api/events/${eventId}/start-lists/${race.id}/csv` })).body);
    const times = rows.map((r) => r[header.indexOf('start_time')]);
    expect(times.length).toBeGreaterThan(1);
    // Every rider has a time with seconds, no two riders share one, and the file is in start order.
    expect(times.every((t) => /^\d{2}:\d{2}:\d{2}$/.test(t))).toBe(true);
    expect(new Set(times).size).toBe(times.length);
    expect(times).toEqual([...times].sort());

    // A mass-start race keeps the group's start time.
    const crit = config.races.find((r) => r.discipline === 'criterium')!;
    const [critHeader, ...critRows] = parseCsv((await app.inject({ url: `/api/events/${eventId}/start-lists/${crit.id}/csv` })).body);
    expect(critRows.every((r) => /^\d{2}:\d{2}$/.test(r[critHeader.indexOf('start_time')]))).toBe(true);
  });

  it('shows seconds only for times that have them', () => {
    expect(formatTime('08:05')).toBe('8:05 AM');
    expect(formatTime('13:05:30')).toBe('1:05:30 PM');
  });
});
