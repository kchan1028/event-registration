// @covers src/server/orgTemplates.ts
// @covers src/server/app.ts
// @covers src/server/db.ts
// @covers src/shared/copyEvent.ts
// @covers src/shared/schema.ts
// @covers src/web/CopyEdition.tsx
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// Saved organization templates (product.md "Reusable organizer templates"): a frozen snapshot of a published setup.
// There is no screen for saving or starting from one yet; these tests drive the API and the draft it creates.

type IdPart = { id: string };
type EventBody = {
  id: string;
  revision: number;
  publishedVersion: number | null;
  config: {
    event: {
      name: string;
      venue: string;
      copiedFrom?: {
        eventId: string;
        version: number | null;
        eventName: string;
        copiedAt: string;
        template?: { id: string; name: string; version: number };
        review: string[];
      };
    };
    ruleSet: { season: number; source: string };
    days: IdPart[];
    races: IdPart[];
    displayGroups: IdPart[];
    startGroups: IdPart[];
    categories: { id: string; registration: { opensAt: string | null; closesAt: string | null }; startGroupId: string | null }[];
    capacityPools: { id: string; memberCategoryIds: string[] }[];
    registration: { bundles: IdPart[] };
  };
};

function sharesId(source: IdPart[], copy: IdPart[]) {
  const ids = new Set(source.map((item) => item.id));
  return copy.some((item) => ids.has(item.id));
}

async function publishedDemo(page: Page) {
  const { eventId, organizationId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const source = await (await page.request.get(eventUrl)).json() as EventBody;
  return { eventId, organizationId, eventUrl, source };
}

test('an organizer saves a published setup and starts a draft with no riders', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, source } = await publishedDemo(page);
  expect((await page.request.post(`${eventUrl}/check-in-demo-riders`)).ok()).toBe(true);
  const sourceOrders = await (await page.request.get(`${eventUrl}/orders`)).json() as unknown[];
  expect(sourceOrders.length).toBeGreaterThan(0);

  const savedResponse = await page.request.post(`${eventUrl}/templates`, { data: { name: 'Weekend setup' } });
  expect(savedResponse.status()).toBe(201);
  const saved = await savedResponse.json();
  expect(saved).toMatchObject({
    name: 'Weekend setup',
    version: 1,
    sourceEventId: eventId,
    sourceVersion: 1,
    season: source.config.ruleSet.season,
    ruleSource: source.config.ruleSet.source,
  });
  expect(saved.id).toMatch(/^tpl_[a-f0-9]{12}$/);
  expect(saved).not.toHaveProperty('config');

  const listed = await (await page.request.get(`/api/organizations/${organizationId}/templates`)).json();
  expect(listed).toEqual([expect.objectContaining({ id: saved.id, version: 1, name: 'Weekend setup' })]);

  const made = await page.request.post(`/api/organizations/${organizationId}/templates/${saved.id}/events`, { data: { name: 'Valley Weekend 2028' } });
  expect(made.status()).toBe(201);
  const draft = await made.json() as EventBody;
  expect(draft.publishedVersion).toBeNull();
  expect(draft.config.event.name).toBe('Valley Weekend 2028');
  expect(draft.config.event.venue).toBe(source.config.event.venue);
  expect(draft.config.event.copiedFrom).toMatchObject({
    eventId,
    version: 1,
    eventName: source.config.event.name,
    template: { id: saved.id, name: 'Weekend setup', version: 1 },
  });
  // Every collection survives the copy, so the id and reference checks below are not passing on empty lists.
  for (const key of ['days', 'races', 'displayGroups', 'startGroups', 'categories', 'capacityPools'] as const) {
    expect(draft.config[key]).toHaveLength(source.config[key].length);
  }
  expect(draft.config.registration.bundles).toHaveLength(source.config.registration.bundles.length);
  expect(draft.config.categories.length).toBeGreaterThan(0);
  expect(draft.config.registration.bundles.length).toBeGreaterThan(0);
  expect(draft.config.event.copiedFrom!.review.length).toBeGreaterThan(0);
  expect(draft.config.categories.every((category) => category.registration.opensAt === null && category.registration.closesAt === null)).toBe(true);
  for (const key of ['days', 'races', 'displayGroups', 'startGroups', 'categories'] as const) {
    expect(sharesId(source.config[key], draft.config[key])).toBe(false);
  }
  expect(sharesId(source.config.capacityPools, draft.config.capacityPools)).toBe(false);
  expect(sharesId(source.config.registration.bundles, draft.config.registration.bundles)).toBe(false);
  const categoryIds = new Set(draft.config.categories.map((category) => category.id));
  const startIds = new Set(draft.config.startGroups.map((group) => group.id));
  expect(draft.config.capacityPools.every((pool) => pool.memberCategoryIds.every((id) => categoryIds.has(id)))).toBe(true);
  expect(draft.config.categories.every((category) => category.startGroupId === null || startIds.has(category.startGroupId))).toBe(true);
  expect(await (await page.request.get(`/api/events/${draft.id}/orders`)).json()).toEqual([]);
  expect((await (await page.request.get(`${eventUrl}/orders`)).json() as unknown[]).length).toBe(sourceOrders.length);

  await page.goto(`/#/events/${draft.id}/setup`);
  const copiedAt = draft.config.event.copiedFrom!.copiedAt;
  const dateText = await page.evaluate((iso) => new Date(iso).toLocaleDateString(), copiedAt);
  const checklist = page.getByRole('region', { name: 'Review this copy before publishing' });
  await expect(checklist).toContainText(`Copied from ${source.config.event.name} (published version 1) on ${dateText}.`);
  await expect(checklist).toContainText('No riders, registrations, payments or signatures were copied.');
  const review = draft.config.event.copiedFrom!.review;
  const items = checklist.getByRole('listitem');
  await expect(items).toHaveCount(review.length);
  for (const [i, line] of review.entries()) await expect(items.nth(i)).toHaveText(line);
  await expect(page.getByLabel('Event name')).toHaveValue('Valley Weekend 2028');
  await expect(page.getByLabel('Venue')).toHaveValue(source.config.event.venue);

  await page.goto(`/#/events/${draft.id}/registrations`);
  await expect(page.getByText('No registrations yet.')).toBeVisible();

  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  const draftLink = page.getByRole('link', { name: /Valley Weekend 2028/ });
  await expect(draftLink).toBeVisible();
  await expect(draftLink).toContainText('Draft');
});

test('a later version of a template does not change a draft started from the first', async ({ page }) => {
  const { eventId, organizationId, eventUrl, source } = await publishedDemo(page);
  const originalVenue = source.config.event.venue;
  const first = await (await page.request.post(`${eventUrl}/templates`, { data: { name: 'Weekend setup' } })).json();
  expect(first.version).toBe(1);

  const edited = structuredClone(source.config);
  edited.event.venue = 'A different venue';
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: edited, revision: source.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true, acknowledgeImpact: true })).status()).toBe(200);
  const second = await (await page.request.post(`${eventUrl}/templates`, { data: { name: 'weekend SETUP' } })).json();
  expect(second).toMatchObject({ version: 2, sourceVersion: 2, name: 'weekend SETUP' });
  expect((await (await page.request.get(`/api/organizations/${organizationId}/templates`)).json() as { version: number }[]).map((template) => template.version)).toEqual([2, 1]);

  const fromFirst = await (await page.request.post(`/api/organizations/${organizationId}/templates/${first.id}/events`, { data: { name: 'From the first version' } })).json() as EventBody;
  expect(fromFirst.config.event.venue).toBe(originalVenue);
  expect(fromFirst.config.event.copiedFrom).toMatchObject({ version: 1, template: { id: first.id, name: 'Weekend setup', version: 1 } });
  const fromSecond = await (await page.request.post(`/api/organizations/${organizationId}/templates/${second.id}/events`, { data: { name: 'From the second version' } })).json() as EventBody;
  expect(fromSecond.config.event.venue).toBe('A different venue');
  expect(fromSecond.config.event.copiedFrom).toMatchObject({ version: 2, template: { id: second.id, name: 'weekend SETUP', version: 2 } });

  await page.goto(`/#/events/${fromFirst.id}/setup`);
  await expect(page.getByLabel('Venue')).toHaveValue(originalVenue);
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toContainText('published version 1');
  await page.goto(`/#/events/${fromSecond.id}/setup`);
  await expect(page.getByLabel('Venue')).toHaveValue('A different venue');
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toContainText('published version 2');
});

test('only an organization\'s editors can save, list, or start from its templates', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl } = await publishedDemo(page);
  const template = await (await page.request.post(`${eventUrl}/templates`, { data: { name: 'Setup' } })).json();

  const volunteer = 'tpl.volunteer@example.test';
  const asVolunteer = { Authorization: `Bearer test:${volunteer}` };
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: volunteer, role: 'check_in_volunteer' } })).ok()).toBe(true);
  const refused = 'Your role in this organization does not allow this.';
  const volunteerList = await page.request.get(`/api/organizations/${organizationId}/templates`, { headers: asVolunteer });
  expect(volunteerList.status()).toBe(403);
  expect(await volunteerList.json()).toEqual({ error: refused });
  const volunteerSave = await page.request.post(`${eventUrl}/templates`, { headers: asVolunteer, data: { name: 'Mine' } });
  expect(volunteerSave.status()).toBe(403);
  expect(await volunteerSave.json()).toEqual({ error: refused });
  const volunteerStart = await page.request.post(`/api/organizations/${organizationId}/templates/${template.id}/events`, { headers: asVolunteer, data: { name: 'Nope' } });
  expect(volunteerStart.status()).toBe(403);
  expect(await volunteerStart.json()).toEqual({ error: refused });

  const other = 'tpl.other@example.test';
  const asOther = { Authorization: `Bearer test:${other}` };
  const otherOrg = await (await page.request.post('/api/organizations', { headers: asOther, data: { name: 'Template Hills' } })).json();
  const otherList = await page.request.get(`/api/organizations/${organizationId}/templates`, { headers: asOther });
  expect(otherList.status()).toBe(404);
  expect(await otherList.json()).toEqual({ error: 'Organization not found.' });
  const otherSave = await page.request.post(`${eventUrl}/templates`, { headers: asOther, data: { name: 'Theirs' } });
  expect(otherSave.status()).toBe(404);
  expect(await otherSave.json()).toEqual({ error: 'Event not found.' });
  const taken = await page.request.post(`/api/organizations/${otherOrg.id}/templates/${template.id}/events`, { headers: asOther, data: { name: 'Taken' } });
  expect(taken.status()).toBe(404);
  expect(await taken.json()).toEqual({ error: 'Template not found.' });
  expect(await (await page.request.get(`/api/organizations/${otherOrg.id}/templates`, { headers: asOther })).json()).toEqual([]);

  const missing = await page.request.post(`/api/organizations/${organizationId}/templates/tpl_missing0001/events`, { data: { name: 'Missing' } });
  expect(missing.status()).toBe(404);
  expect(await missing.json()).toEqual({ error: 'Template not found.' });
  expect((await (await page.request.get(`/api/organizations/${organizationId}/templates`)).json() as { id: string }[]).map((row) => row.id)).toEqual([template.id]);
});

test('a template has to be a published setup, and a hidden character in a name is refused', async ({ page }) => {
  const { eventId, organizationId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const save = (name: string) => page.request.post(`${eventUrl}/templates`, { data: { name } });

  const unpublished = await save('Weekend setup');
  expect(unpublished.status()).toBe(409);
  expect(await unpublished.json()).toEqual({ error: 'Publish the event first, so the template is a reviewed setup.' });

  const copyNul = await page.request.post(`${eventUrl}/copy`, { data: { name: 'Copy\u0000' } });
  expect(copyNul.status()).toBe(400);
  expect(await copyNul.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: 'name', message: 'Remove the hidden character from the name.' }],
  });

  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const blank = await save('   ');
  expect(blank.status()).toBe(400);
  expect(await blank.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: 'name', message: 'Name the template.' }],
  });
  const nul = await save('Weekend\u0000setup');
  expect(nul.status()).toBe(400);
  expect(await nul.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: 'name', message: 'Remove the hidden character from the name.' }],
  });
  expect((await save('x'.repeat(81))).status()).toBe(400);

  const saved = await (await save('Weekend setup')).json();
  const hiddenEvent = await page.request.post(`/api/organizations/${organizationId}/templates/${saved.id}/events`, { data: { name: 'Next\u0000' } });
  expect(hiddenEvent.status()).toBe(400);
  expect(await hiddenEvent.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: 'name', message: 'Remove the hidden character from the name.' }],
  });
  const blankEvent = await page.request.post(`/api/organizations/${organizationId}/templates/${saved.id}/events`, { data: { name: '  ' } });
  expect(blankEvent.status()).toBe(400);
  expect(await blankEvent.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: 'name', message: 'Name the new event.' }],
  });
});
