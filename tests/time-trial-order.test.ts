import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/shared/csv';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

// An organizer's own time-trial start order (owner decision, November 29, 2026: the default can be changed before lock).

describe('time-trial start order', () => {
  it('saves an organizer order for a start group, refuses bad lists, and keeps it to start-list roles', async () => {
    const { app } = await testApp();
    const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string; organizationId: string }>();
    const current = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig; revision: number }>();
    const config = structuredClone(current.config);
    const race = config.races.find((r) => r.discipline === 'road_race')!;
    race.discipline = 'time_trial';
    for (const g of config.startGroups.filter((s) => s.raceId === race.id)) g.intervalSeconds = 30;
    expect((await app.inject({ method: 'PUT', url: `/api/events/${eventId}/config`, payload: { config, revision: current.revision } })).statusCode).toBe(200);
    expect((await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/check-in-demo-riders` })).statusCode).toBeLessThan(300);

    const csvUrl = `/api/events/${eventId}/start-lists/${race.id}/csv`;
    const rowsOf = async () => {
      const [header, ...rows] = parseCsv((await app.inject({ url: csvUrl })).body);
      return rows.map((r) => ({ entryId: r[header.indexOf('entry_id')], group: r[header.indexOf('start_group')], time: r[header.indexOf('start_time')] }));
    };
    const before = await rowsOf();
    // A start group with at least two riders.
    // At least three riders, so one can withdraw and the order checks below still compare two or more.
    const groupName = before.map((r) => r.group).find((g, _, all) => all.filter((x) => x === g).length >= 3)!;
    const group = config.startGroups.find((g) => g.raceId === race.id && g.name === groupName)!;
    const inGroup = before.filter((r) => r.group === groupName);
    const reversed = [...inGroup].reverse().map((r) => r.entryId);

    const url = `/api/events/${eventId}/start-lists/${race.id}/time-trial-order`;
    const saved = await app.inject({ method: 'PUT', url, payload: { startGroupId: group.id, entryIds: reversed } });
    expect(saved.statusCode, saved.body).toBe(200);
    const after = (await rowsOf()).filter((r) => r.group === groupName);
    // The same times, now given in the organizer's order.
    expect(after.map((r) => r.entryId)).toEqual(reversed);
    expect(after.map((r) => r.time)).toEqual(inGroup.map((r) => r.time));

    // A screen that still shows the old order cannot overwrite the new one.
    const stale = await app.inject({ method: 'PUT', url, payload: { startGroupId: group.id, entryIds: inGroup.map((r) => r.entryId), expectedOrder: inGroup.map((r) => r.entryId) } });
    expect(stale.statusCode).toBe(409);
    expect((await rowsOf()).filter((r) => r.group === groupName).map((r) => r.entryId)).toEqual(reversed);
    // The current order as expected is accepted.
    expect((await app.inject({ method: 'PUT', url, payload: { startGroupId: group.id, entryIds: reversed, expectedOrder: reversed } })).statusCode).toBe(200);

    // A screen that still lists a rider who has since withdrawn gets 409 (reload), not a validation error.
    const leaving = reversed[reversed.length - 1];
    expect((await app.inject({ method: 'POST', url: `/api/order-entries/${leaving}/withdraw`, payload: { reason: 'Fictional withdrawal for the order test' } })).statusCode).toBeLessThan(300);
    expect((await app.inject({ method: 'PUT', url, payload: { startGroupId: group.id, entryIds: reversed, expectedOrder: reversed } })).statusCode).toBe(409);
    reversed.pop();

    // Refused: a rider twice, a rider not in this group, a mass-start race.
    expect((await app.inject({ method: 'PUT', url, payload: { startGroupId: group.id, entryIds: [reversed[0], reversed[0]] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url, payload: { startGroupId: group.id, entryIds: ['oe_not_in_group'] } })).statusCode).toBe(400);
    const crit = config.races.find((r) => r.discipline === 'criterium')!;
    const critGroup = config.startGroups.find((g) => g.raceId === crit.id)!;
    expect((await app.inject({ method: 'PUT', url: `/api/events/${eventId}/start-lists/${crit.id}/time-trial-order`, payload: { startGroupId: critGroup.id, entryIds: [] } })).statusCode).toBe(409);

    // Once the start list is locked, the order is fixed: riders have the locked times.
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/start-lists/${race.id}/lock` })).statusCode).toBeLessThan(300);
    const locked = await app.inject({ method: 'PUT', url, payload: { startGroupId: group.id, entryIds: [...reversed].reverse() } });
    expect(locked.statusCode).toBe(409);
    expect((await rowsOf()).filter((r) => r.group === groupName).map((r) => r.entryId)).toEqual(reversed);

    // A rider who registers after the lock goes at the end of the group; locked riders keep their times.
    const lockedRows = (await rowsOf()).filter((r) => r.group === groupName);
    const cat = config.categories.find((c) => c.startGroupId === group.id && c.status === 'active' && !c.eligibility.guardianRequired)!;
    const path = cat.eligibility.paths[0];
    const age = path?.minAge ?? (path?.maxAge !== null && path?.maxAge !== undefined ? path.maxAge : 40);
    const late = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: {
      clientRequestId: 'late-tt-rider', categoryIds: [cat.id],
      rider: { firstName: 'Late', lastName: 'Rider', email: 'late.rider@example.test', team: '', racingAge: age, licenseCategory: path?.licenseCategories[0] ?? '3', licenseType: 'annual', competitionClass: path?.genderClass === 'women' ? 'women' : 'men', collegiateDivision: path?.collegiateDivisions[0] ?? null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' } },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Late Rider', signerRole: 'rider' },
    } });
    expect(late.statusCode, late.body).toBe(201);
    expect((await app.inject({ method: 'POST', url: `/api/orders/${late.json<{ id: string }>().id}/payment`, payload: { attemptId: 'late-tt-pay', outcome: 'success' } })).statusCode).toBe(200);
    const withLate = (await rowsOf()).filter((r) => r.group === groupName);
    expect(withLate.slice(0, lockedRows.length)).toEqual(lockedRows);
    expect(withLate).toHaveLength(lockedRows.length + 1);

    // A check-in volunteer cannot change start lists.
    const volunteer = 'order.volunteer@example.test';
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: volunteer, role: 'check_in_volunteer' } })).statusCode).toBeLessThan(300);
    expect((await app.inject({ method: 'PUT', url, headers: as(volunteer), payload: { startGroupId: group.id, entryIds: reversed } })).statusCode).toBe(403);
  });
});
