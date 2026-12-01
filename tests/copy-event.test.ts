import { describe, expect, it } from 'vitest';
import { copyEventConfig } from '../src/shared/copyEvent';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

// Copying an event as its next edition (product.md "Reusable organizer templates"): fresh ids, remapped references,
// season values for review, and nothing about riders, payments or signatures.

function idsOf(c: EventConfig): string[] {
  return [
    ...c.days, ...c.races, ...c.displayGroups, ...c.startGroups, ...c.categories, ...c.capacityPools, ...c.registration.bundles,
    ...c.categories.flatMap((cat) => cat.questions ?? []),
  ].map((x) => x.id);
}

describe('copying an event as its next edition', () => {
  it('gives every part a fresh id, keeps every reference inside the copy, and lists season values for review', async () => {
    const { app } = await testApp();
    const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string }>();
    const { config } = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig }>();

    // A race and a category that share an id still get different fresh ids, each reference resolving to its own kind.
    {
      const shared = structuredClone(config);
      const raceId = shared.races[0].id;
      const cat = shared.categories.find((c) => c.raceId !== raceId)!;
      shared.categories = shared.categories.map((c) => (c === cat ? { ...c, id: raceId } : c));
      const out = copyEventConfig(shared, { eventId, version: 1, eventName: 'x' }, 'x', '2027-01-05T12:00:00.000Z');
      const newRace = out.races[0].id;
      const newCat = out.categories[shared.categories.indexOf(shared.categories.find((c) => c.id === raceId)!)];
      expect(newCat.id).not.toBe(newRace);
      expect(out.categories.filter((c) => c.raceId === newRace).length).toBe(shared.categories.filter((c) => c.raceId === raceId).length);
    }
    // Ordinary text equal to an id is left alone: only id fields and references are rewritten.
    config.categories[0].description = config.categories[1].id;
    const sourceBundle = config.registration.bundles[0];
    sourceBundle.categoryCombinations = [sourceBundle.raceIds.map((raceId) => config.categories.find((c) => c.raceId === raceId)!.id)];
    const copy = copyEventConfig(config, { eventId, version: 3, eventName: config.event.name }, 'Next season', '2027-01-05T12:00:00.000Z');
    expect(copy.categories[0].description).toBe(config.categories[1].id);
    copy.categories[0].description = '';
    const before = new Set(idsOf(config));
    const after = idsOf(copy);
    expect(after).toHaveLength(before.size);
    expect(after.some((id) => before.has(id))).toBe(false);
    // No string anywhere in the copy still names a part of the source event.
    expect([...before].some((id) => JSON.stringify(copy).includes(`"${id}"`))).toBe(false);

    const has = (list: { id: string }[], id: string | null) => id === null || list.some((x) => x.id === id);
    for (const r of copy.races) expect(has(copy.days, r.dayId)).toBe(true);
    for (const s of copy.startGroups) expect(has(copy.races, s.raceId)).toBe(true);
    for (const c of copy.categories) {
      expect(has(copy.races, c.raceId)).toBe(true);
      expect(has(copy.startGroups, c.startGroupId)).toBe(true);
      expect(has(copy.displayGroups, c.displayGroupId)).toBe(true);
      expect(c.registration).toEqual({ opensAt: null, closesAt: null });
    }
    for (const p of copy.capacityPools) {
      expect(p.memberCategoryIds.every((id) => has(copy.categories, id))).toBe(true);
      expect(p.memberStartGroupIds.every((id) => has(copy.startGroups, id))).toBe(true);
    }
    for (const b of copy.registration.bundles) expect(b.raceIds.every((id) => has(copy.races, id))).toBe(true);
    const copiedCombination = copy.registration.bundles[0].categoryCombinations![0];
    expect(copiedCombination).toEqual(sourceBundle.categoryCombinations[0].map((id) => copy.categories[config.categories.findIndex((c) => c.id === id)].id));

    expect(copy.event.name).toBe('Next season');
    expect(copyEventConfig({ ...config, event: { ...config.event, researchOnly: true } }, { eventId, version: 1, eventName: 'x' }, 'x', 'x').event.researchOnly).toBeUndefined();
    expect(copy.event.copiedFrom).toMatchObject({ eventId, version: 3, eventName: config.event.name, copiedAt: '2027-01-05T12:00:00.000Z' });
    expect(copy.event.copiedFrom!.review.join(' ')).toMatch(/dates.*Registration windows were cleared/s);
    // The source is left as it was.
    expect(idsOf(config)).toEqual([...before]);
  });

  it('creates an unpublished draft with no riders from the published version, for editors only', async () => {
    const { app } = await testApp();
    const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string; organizationId: string }>();
    await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true });
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/check-in-demo-riders` })).statusCode).toBeLessThan(300);
    expect((await app.inject({ url: `/api/events/${eventId}/orders` })).json<unknown[]>().length).toBeGreaterThan(0);
    const source = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig }>();

    const copied = await app.inject({ method: 'POST', url: `/api/events/${eventId}/copy`, payload: { name: 'Valley Weekend 2027' } });
    expect(copied.statusCode, copied.body).toBe(201);
    const draft = copied.json<{ id: string; organizationId: string; revision: number; publishedVersion: number | null; config: EventConfig }>();
    expect(draft.id).not.toBe(eventId);
    expect(draft.organizationId).toBe(organizationId);
    expect(draft.publishedVersion).toBeNull();
    expect(draft.config.event.name).toBe('Valley Weekend 2027');
    expect(draft.config.event.copiedFrom).toMatchObject({ eventId, version: 1 });
    expect(draft.config.categories).toHaveLength(source.config.categories.length);
    // Nothing about riders, entries or payments comes along.
    expect((await app.inject({ url: `/api/events/${draft.id}/orders` })).json()).toEqual([]);

    const url = `/api/events/${draft.id}`;
    const flags = { acknowledgeWarnings: true, acknowledgeCopiedReview: true };
    const refused = await publishReviewed(app, url, { acknowledgeWarnings: true });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toContain('copied setup checklist');
    const config = structuredClone(draft.config);
    delete config.event.copiedFrom;
    const saved = await app.inject({ method: 'PUT', url: `${url}/config`, payload: { revision: draft.revision, config } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().config.event.copiedFrom).toEqual(draft.config.event.copiedFrom);
    const stale = await app.inject({ method: 'POST', url: `${url}/publish`, payload: {
      ...flags, reviewed: { revision: draft.revision, publishedVersion: null },
    } });
    expect(stale.statusCode).toBe(409);
    expect((await publishReviewed(app, url, { acknowledgeWarnings: true })).statusCode).toBe(422);
    expect((await publishReviewed(app, url, flags)).statusCode).toBe(200);
    expect((await publishReviewed(app, url, { acknowledgeWarnings: true })).statusCode).toBe(200);

    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/copy`, payload: { name: '' } })).statusCode).toBe(400);
    // A role that cannot edit events cannot copy one; someone with no role learns nothing.
    const volunteer = 'copy.volunteer@example.test';
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: volunteer, role: 'check_in_volunteer' } })).statusCode).toBeLessThan(300);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/copy`, headers: as(volunteer), payload: { name: 'Nope' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/copy`, headers: as('outsider@example.test'), payload: { name: 'Nope' } })).statusCode).toBe(404);
  });
});
