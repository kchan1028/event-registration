import { describe, expect, it } from 'vitest';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

/* Named Registrations views: private to one account and event, entry filters only, access checked on every request. */

describe('saved registration views', () => {
  it("saves, replaces by name, lists only the caller's own views, and refuses search text and other accounts", async () => {
    const { app } = await testApp();
    const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string; organizationId: string }>();
    await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true });
    const url = `/api/events/${eventId}/saved-views`;

    expect((await app.inject({ url })).json()).toEqual([]);
    const saved = await app.inject({ method: 'POST', url, payload: { name: 'Withdrawn', filter: { entryStatus: 'withdrawn' } } });
    expect(saved.statusCode, saved.body).toBe(200);
    const first = saved.json<{ savedId: string; views: { id: string }[] }>();
    expect(first.views).toEqual([expect.objectContaining({ id: first.savedId, name: 'Withdrawn', filter: { entryStatus: 'withdrawn' } })]);
    // The same name (any case) replaces the filters instead of adding a second view.
    const again = (await app.inject({ method: 'POST', url, payload: { name: 'withdrawn', filter: { entryStatus: 'cancelled', missingWaiver: true } } })).json<{ savedId: string; views: { id: string; filter: unknown }[] }>();
    // Replacing keeps the same view, so the returned id is unchanged.
    expect(again.savedId).toBe(first.savedId);
    const replaced = again.views;
    expect(replaced).toHaveLength(1);
    expect(replaced[0].filter).toEqual({ entryStatus: 'cancelled', missingWaiver: true });

    // Search text is not a filter a view can hold.
    expect((await app.inject({ method: 'POST', url, payload: { name: 'Search', filter: { q: 'rider@example.test' } } })).statusCode).toBe(400);
    // A view keeps a row order, but a sort alone is not a view, and an unknown sort is refused.
    const sorted = (await app.inject({ method: 'POST', url, payload: { name: 'By name', filter: { entryStatus: 'active', sort: 'name' } } })).json<{ views: { name: string; filter: unknown }[] }>();
    expect(sorted.views.find((v) => v.name === 'By name')?.filter).toEqual({ entryStatus: 'active', sort: 'name' });
    expect((await app.inject({ method: 'POST', url, payload: { name: 'Only sort', filter: { sort: 'name' } } })).statusCode).toBe(400);
    // A package alone is a filter, so it can be saved as a view.
    expect((await app.inject({ method: 'POST', url, payload: { name: 'Packages', filter: { bundle: 'any' } } })).statusCode).toBe(200);
    // A view keeps its download columns; an unknown column is refused.
    const narrow = (await app.inject({ method: 'POST', url, payload: { name: 'By name', filter: { entryStatus: 'active', sort: 'name', columns: ['last_name', 'category'] } } })).json<{ views: { name: string; filter: unknown }[] }>();
    expect(narrow.views.find((v) => v.name === 'By name')?.filter).toEqual({ entryStatus: 'active', sort: 'name', columns: ['last_name', 'category'] });
    expect((await app.inject({ method: 'POST', url, payload: { name: 'Bad column', filter: { entryStatus: 'active', columns: ['emergency_contact'] } } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url, payload: { name: 'Bad sort', filter: { entryStatus: 'active', sort: 'random' } } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url, payload: { name: '', filter: {} } })).statusCode).toBe(400);
    // A view with no filters would show every registration and could not be told apart from no view.
    expect((await app.inject({ method: 'POST', url, payload: { name: 'Everything', filter: {} } })).statusCode).toBe(400);

    // Another manager sees only their own views and cannot delete this one.
    const manager = 'views.manager@example.test';
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: manager, role: 'registration_manager' } })).statusCode).toBeLessThan(300);
    expect((await app.inject({ url, headers: as(manager) })).json()).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${replaced[0].id}`, headers: as(manager) })).statusCode).toBe(404);
    // Someone with no access to the event gets nothing.
    expect((await app.inject({ url, headers: as('outsider@example.test') })).statusCode).toBe(404);

    expect((await app.inject({ method: 'DELETE', url: `${url}/${replaced[0].id}` })).json<{ name: string }[]>().map((v) => v.name)).toEqual(['By name', 'Packages']);
  });

  it('shares a portable view across the organization and keeps it out of other organizations', async () => {
    const { app } = await testApp();
    const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string; organizationId: string }>();
    const event = (template: string, org = organizationId) => app.inject({ method: 'POST', url: `/api/organizations/${org}/events`, payload: { name: `Fictional ${template}`, template, startDate: '2027-04-04', timeZone: 'America/Los_Angeles' } });
    const sibling = (await event('road_race')).json<{ id: string }>().id;
    const outsideOrg = (await app.inject({ method: 'POST', url: '/api/organizations', payload: { name: 'Fictional Outside Club' } })).json<{ id: string }>().id;
    const outside = (await event('road_race', outsideOrg)).json<{ id: string }>().id;
    const views = (id: string) => `/api/events/${id}/saved-views`;

    // A filter naming one event's category cannot be shared across events.
    expect((await app.inject({ method: 'POST', url: views(eventId), payload: { name: 'One category', filter: { categoryId: 'cat_x' }, scope: 'organization' } })).statusCode).toBe(422);
    const shared = await app.inject({ method: 'POST', url: views(eventId), payload: { name: 'Needs license review', filter: { needsLicenseReview: true, sort: 'name' }, scope: 'organization' } });
    expect(shared.statusCode, shared.body).toBe(200);
    const sharedId = shared.json<{ savedId: string }>().savedId;
    expect((await app.inject({ url: views(sibling) })).json()).toEqual([expect.objectContaining({ id: sharedId, scope: 'organization', filter: { needsLicenseReview: true, sort: 'name' } })]);
    expect((await app.inject({ url: views(outside) })).json()).toEqual([]);
    // Another organizer in the organization does not see this account's view.
    expect((await app.inject({ url: views(sibling), headers: as('other-manager@example.test') })).statusCode).not.toBe(200);
    // Deleting it from any event of the organization removes it everywhere.
    expect((await app.inject({ method: 'DELETE', url: `${views(sibling)}/${sharedId}` })).json()).toEqual([]);
    expect((await app.inject({ url: views(eventId) })).json()).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `${views(outside)}/${sharedId}` })).statusCode).toBe(404);
  });
});
