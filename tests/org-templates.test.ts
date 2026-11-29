import { describe, expect, it } from 'vitest';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

// Organization templates (product.md "Reusable organizer templates"): frozen snapshots of a published setup, versioned
// by name, used to start new drafts with fresh ids, and visible only to the organization's editors.

type Event = { id: string; revision: number; config: EventConfig };

describe('organization templates', () => {
  it('saves published setups as versions and starts new drafts from them without later changes leaking in', async () => {
    const { app } = await testApp();
    const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string; organizationId: string }>();
    const save = (name: string) => app.inject({ method: 'POST', url: `/api/events/${eventId}/templates`, payload: { name } });

    // Only a published, reviewed setup can be saved.
    expect((await save('Weekend setup')).statusCode).toBe(409);
    await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true });
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/check-in-demo-riders` })).statusCode).toBeLessThan(300);
    const first = (await save('Weekend setup')).json<{ id: string; version: number; sourceVersion: number; season: number }>();
    expect(first).toMatchObject({ version: 1, sourceVersion: 1 });
    expect((await save('')).statusCode).toBe(400);
    expect((await save('Weekend\u0000Setup')).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/copy`, payload: { name: 'Copy\u0000' } })).statusCode).toBe(400);

    // Change the source and publish again; saving the same name (any case) adds version 2.
    const source = (await app.inject({ url: `/api/events/${eventId}` })).json<Event>();
    const originalVenue = source.config.event.venue;
    const edited = structuredClone(source.config);
    edited.event.venue = 'A different venue';
    expect((await app.inject({ method: 'PUT', url: `/api/events/${eventId}/config`, payload: { config: edited, revision: source.revision } })).statusCode).toBe(200);
    await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true, acknowledgeImpact: true });
    const second = (await save('weekend SETUP')).json<{ version: number; sourceVersion: number }>();
    expect(second).toMatchObject({ version: 2, sourceVersion: 2 });
    expect((await app.inject({ url: `/api/organizations/${organizationId}/templates` })).json<{ version: number }[]>().map((t) => t.version)).toEqual([2, 1]);

    // A draft from version 1 has version 1's setup, fresh ids, its template recorded, and no riders.
    const made = await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/templates/${first.id}/events`, payload: { name: 'Valley Weekend 2028' } });
    expect(made.statusCode, made.body).toBe(201);
    const draft = made.json<Event & { publishedVersion: number | null }>();
    expect(draft.publishedVersion).toBeNull();
    expect(draft.config.event.name).toBe('Valley Weekend 2028');
    expect(draft.config.event.venue).toBe(originalVenue);
    expect(draft.config.event.copiedFrom).toMatchObject({ eventId, version: 1, template: { id: first.id, name: 'Weekend setup', version: 1 } });
    const sourceIds = new Set(source.config.categories.map((c) => c.id));
    expect(draft.config.categories.some((c) => sourceIds.has(c.id))).toBe(false);
    expect(draft.config.categories.every((c) => c.registration.opensAt === null)).toBe(true);
    expect((await app.inject({ url: `/api/events/${draft.id}/orders` })).json()).toEqual([]);
    const url = `/api/events/${draft.id}`;
    expect((await publishReviewed(app, url, { acknowledgeWarnings: true })).statusCode).toBe(422);
    expect((await publishReviewed(app, url, { acknowledgeWarnings: true, acknowledgeCopiedReview: true })).statusCode).toBe(200);
  });

  it('keeps templates to the organization’s editors', async () => {
    const { app } = await testApp();
    const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string; organizationId: string }>();
    await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true });
    const template = (await app.inject({ method: 'POST', url: `/api/events/${eventId}/templates`, payload: { name: 'Setup' } })).json<{ id: string }>();

    const volunteer = 'tpl.volunteer@example.test';
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: volunteer, role: 'check_in_volunteer' } })).statusCode).toBeLessThan(300);
    expect((await app.inject({ url: `/api/organizations/${organizationId}/templates`, headers: as(volunteer) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/templates`, headers: as(volunteer), payload: { name: 'Mine' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/templates/${template.id}/events`, headers: as(volunteer), payload: { name: 'Nope' } })).statusCode).toBe(403);

    // Another organization can neither list these templates nor use one by id under its own organization.
    const other = 'tpl.other@example.test';
    const otherOrg = (await app.inject({ method: 'POST', url: '/api/organizations', headers: as(other), payload: { name: 'Hills Velo' } })).json<{ id: string }>();
    expect((await app.inject({ url: `/api/organizations/${organizationId}/templates`, headers: as(other) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${otherOrg.id}/templates/${template.id}/events`, headers: as(other), payload: { name: 'Taken' } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/organizations/${otherOrg.id}/templates`, headers: as(other) })).json()).toEqual([]);
  });
});
