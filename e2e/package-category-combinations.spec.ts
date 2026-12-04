// @covers src/shared/pricing.ts
// @covers src/shared/validation.ts
// @covers src/shared/schema.ts
// @covers src/shared/copyEvent.ts
import { configFromTemplate, newCategory, newId } from '../src/shared/factory';
import type { EventConfig } from '../src/shared/schema';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

/**
 * A package may list the category combinations it sells (product.md "Omnium and stage-race setup").
 * Checkout applies that package only to an exact listed combination. A draft can store a bad list;
 * publishing cannot. Copying the event gives the list fresh category ids.
 */

const PACKAGE_CENTS = 13_000;
const ROAD_CENTS = 8_000;
const CRIT_CENTS = 6_000;
const SOLO_CENTS = 7_000;
const PAIR_CENTS = ROAD_CENTS + CRIT_CENTS;
const BUNDLE_NAME = 'Weekend package';

type Category = EventConfig['categories'][number];

const rider = (firstName: string, email: string) => ({
  firstName,
  lastName: 'Fictional',
  email,
  team: '',
  racingAge: 40,
  licenseCategory: '3',
  licenseType: 'annual',
  competitionClass: 'men',
  collegiateDivision: null,
  guardian: null,
  emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
});

function combinationIssue(bundleId: string, index: number) {
  return {
    key: `bundle.${bundleId}.combination.${index}`,
    level: 'error',
    message: `${BUNDLE_NAME} category combination ${index + 1} must contain one category from every included race.`,
    target: { kind: 'event' },
  };
}

async function newWeekend(page: Page) {
  const input = {
    name: `Fictional package mapping ${newId('org')}`,
    template: 'weekend' as const,
    startDate: '2027-06-05',
    timeZone: 'America/Los_Angeles',
    venue: 'Fictional course',
  };
  const org = await page.request.post('/api/organizations', { data: { name: input.name } });
  expect(org.status(), await org.text()).toBe(201);
  const { id: organizationId } = await org.json() as { id: string };
  const draft = await page.request.post(`/api/organizations/${organizationId}/events`, { data: input });
  expect(draft.status(), await draft.text()).toBe(201);
  const { id: eventId, revision } = await draft.json() as { id: string; revision: number };
  const config = configFromTemplate(input);
  config.event.isDemo = true;
  config.registration.waiverText = 'Fictional waiver for automated verification.';
  config.registration.waiverVersion = 'package-map-1';
  config.registration.refundPolicy = 'Fictional refund policy for automated verification.';
  const [road, crit] = config.races;
  const startFor = (raceId: string, name: string) => {
    const id = newId('sg');
    config.startGroups.push({ id, raceId, name, startTime: '09:00', stagingTime: null, fieldLimit: 50, intervalSeconds: null });
    return id;
  };
  const roadStart = startFor(road.id, 'Road start');
  const critStart = startFor(crit.id, 'Criterium start');
  const field = (raceId: string, startGroupId: string, name: string, code: string, price: number): Category => {
    const category = newCategory(config, raceId);
    const built: Category = {
      ...category,
      name,
      timingCode: code,
      startGroupId,
      classifications: [{ code, label: name }],
      length: raceId === road.id
        ? { kind: 'distance', distance: 40, unit: 'mi', laps: null, partialFinalLap: false }
        : category.length,
      pricing: { ...category.pricing, baseCents: price },
    };
    config.categories.push(built);
    return built;
  };
  const roadA = field(road.id, roadStart, 'Road open', 'MAP-RR-A', ROAD_CENTS);
  const roadB = field(road.id, roadStart, 'Road other', 'MAP-RR-B', ROAD_CENTS);
  const roadSolo = field(road.id, roadStart, 'Road standalone', 'MAP-RR-SOLO', SOLO_CENTS);
  const critA = field(crit.id, critStart, 'Crit open', 'MAP-CR-A', CRIT_CENTS);
  const critB = field(crit.id, critStart, 'Crit other', 'MAP-CR-B', CRIT_CENTS);
  const bundleId = newId('bundle');
  config.registration.bundles.push({
    id: bundleId,
    name: BUNDLE_NAME,
    raceIds: [road.id, crit.id],
    categoryCombinations: [[roadA.id, critA.id], [roadB.id, critB.id]],
    discountCents: 0,
    priceCents: PACKAGE_CENTS,
    omnium: { code: 'FICTIONAL-MAP', label: 'Mapped package' },
  });
  return { eventId, eventUrl: `/api/events/${eventId}`, revision, config, bundleId, roadA, roadB, roadSolo, critA, critB };
}

async function saveDraft(page: Page, eventUrl: string, revision: number, config: EventConfig) {
  const saved = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  const text = await saved.text();
  expect(saved.status(), text).toBe(200);
  return (JSON.parse(text) as { revision: number }).revision;
}

function reserve(page: Page, eventId: string, key: string, categoryIds: string[], bundleId?: string) {
  const person = rider(key, `${key}@example.test`);
  return page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `map-${key}`,
    categoryIds,
    ...(bundleId === undefined ? {} : { bundleIntent: bundleId }),
    rider: person,
    waiver: {
      version: 'package-map-1', read: true, agreed: true, signatureName: `${person.firstName} Fictional`, signerRole: 'rider',
    },
  } });
}

async function heldOrder(page: Page, eventId: string, key: string, categoryIds: string[], bundleId?: string) {
  const created = await reserve(page, eventId, key, categoryIds, bundleId);
  const text = await created.text();
  expect(created.status(), text).toBe(201);
  return JSON.parse(text) as {
    id: string;
    totalCents: number;
    quote: { bundle: { id: string; name: string; discountCents: number; omnium?: { categoryIds: string[]; code: string; label: string; status: string } } | null };
  };
}

test('a mapped package applies only to the listed category combinations', { tag: '@smoke' }, async ({ page }) => {
  const draft = await newWeekend(page);
  const revision = await saveDraft(page, draft.eventUrl, draft.revision, draft.config);
  expect(revision).toBeGreaterThan(draft.revision);
  const published = await publishReviewed(page.request, draft.eventUrl, { acknowledgeWarnings: true });
  expect(published.status(), await published.text()).toBe(200);

  const first = [draft.roadA.id, draft.critA.id];
  const second = [draft.roadB.id, draft.critB.id];
  const crossed = [draft.roadA.id, draft.critB.id];
  const chosen = await heldOrder(page, draft.eventId, 'Avery', first, draft.bundleId);
  expect(chosen.totalCents).toBe(PACKAGE_CENTS);
  expect(chosen.quote.bundle).toEqual({
    id: draft.bundleId,
    name: BUNDLE_NAME,
    discountCents: PAIR_CENTS - PACKAGE_CENTS,
    omnium: { code: 'FICTIONAL-MAP', label: 'Mapped package', categoryIds: first, status: 'needs_review' },
  });
  const paid = await page.request.post(`/api/orders/${chosen.id}/payment`, { data: { attemptId: `map-pay-avery-${chosen.id}`, outcome: 'success' } });
  const paidText = await paid.text();
  expect(paid.status(), paidText).toBe(200);
  expect(JSON.parse(paidText).totalCents).toBe(PACKAGE_CENTS);

  const other = await heldOrder(page, draft.eventId, 'Blake', second, draft.bundleId);
  expect(other.totalCents).toBe(PACKAGE_CENTS);
  expect(other.quote.bundle?.omnium?.categoryIds).toEqual(second);

  const automatic = await heldOrder(page, draft.eventId, 'Casey', first);
  expect(automatic.totalCents).toBe(PACKAGE_CENTS);
  expect(automatic.quote.bundle).toEqual({ id: draft.bundleId, name: BUNDLE_NAME, discountCents: PAIR_CENTS - PACKAGE_CENTS });

  const separate = await heldOrder(page, draft.eventId, 'Drew', crossed);
  expect(separate.totalCents).toBe(PAIR_CENTS);
  expect(separate.quote.bundle).toBeNull();

  const refused = await reserve(page, draft.eventId, 'Ellis', crossed, draft.bundleId);
  const refusedText = await refused.text();
  expect(refused.status(), refusedText).toBe(422);
  expect(refusedText).toContain('The selected package does not apply to these entries at their current prices.');
  expect(refusedText).toContain('Nothing was held.');

  const solo = await heldOrder(page, draft.eventId, 'Fran', [draft.roadSolo.id]);
  expect(solo.totalCents).toBe(SOLO_CENTS);
  expect(solo.quote.bundle).toBeNull();
});

test('publishing refuses a package combination that is not one category from each included race', { tag: '@smoke' }, async ({ page }) => {
  const draft = await newWeekend(page);
  const bundle = draft.config.registration.bundles[0];
  bundle.categoryCombinations = [[draft.roadA.id, draft.roadB.id]];
  let revision = await saveDraft(page, draft.eventUrl, draft.revision, draft.config);
  const sameRace = combinationIssue(draft.bundleId, 0);
  const loaded = await (await page.request.get(draft.eventUrl)).json() as { issues: unknown[] };
  expect(loaded.issues.filter((issue) => JSON.stringify(issue).includes('.combination.'))).toEqual([sameRace]);
  const blocked = await publishReviewed(page.request, draft.eventUrl, { acknowledgeWarnings: true });
  const blockedText = await blocked.text();
  expect(blocked.status(), blockedText).toBe(422);
  const blockedBody = JSON.parse(blockedText) as { error: string; details: unknown[] };
  expect(blockedBody.error).toBe('Fix 1 error before publishing.');
  expect(blockedBody.details).toContainEqual(sameRace);

  bundle.categoryCombinations = [[draft.roadA.id, 'cat_missing']];
  revision = await saveDraft(page, draft.eventUrl, revision, draft.config);
  const missing = await publishReviewed(page.request, draft.eventUrl, { acknowledgeWarnings: true });
  const missingText = await missing.text();
  expect(missing.status(), missingText).toBe(422);
  const missingBody = JSON.parse(missingText) as { error: string; details: unknown[] };
  expect(missingBody.error).toBe('Fix 1 error before publishing.');
  expect(missingBody.details).toContainEqual(combinationIssue(draft.bundleId, 0));

  bundle.categoryCombinations = [[draft.roadA.id]];
  const rejected = await page.request.put(`${draft.eventUrl}/config`, { data: { config: draft.config, revision } });
  const rejectedText = await rejected.text();
  expect(rejected.status(), rejectedText).toBe(400);
  const rejectedBody = JSON.parse(rejectedText) as { error: string; details: { path: string }[] };
  expect(rejectedBody.error).toBe('Some fields are not valid.');
  expect(rejectedBody.details).toEqual([
    expect.objectContaining({ path: 'config.registration.bundles.0.categoryCombinations.0' }),
  ]);
  const stored = await (await page.request.get(draft.eventUrl)).json() as { revision: number; config: EventConfig };
  expect(stored.revision).toBe(revision);
  expect(stored.config.registration.bundles[0].categoryCombinations).toEqual([[draft.roadA.id, 'cat_missing']]);
});

test('copying an event remaps package category combinations to the new categories', { tag: '@smoke' }, async ({ page }) => {
  const draft = await newWeekend(page);
  await saveDraft(page, draft.eventUrl, draft.revision, draft.config);
  const published = await publishReviewed(page.request, draft.eventUrl, { acknowledgeWarnings: true });
  expect(published.status(), await published.text()).toBe(200);

  const copied = await page.request.post(`${draft.eventUrl}/copy`, { data: { name: 'Mapped package 2028' } });
  const copiedText = await copied.text();
  expect(copied.status(), copiedText).toBe(201);
  const copy = JSON.parse(copiedText) as { id: string; config: EventConfig };
  const copiedBundle = copy.config.registration.bundles[0];
  const copiedCategory = (code: string) => {
    const category = copy.config.categories.find((row) => row.timingCode === code);
    expect(category, code).toBeTruthy();
    return category!.id;
  };
  const first = [copiedCategory('MAP-RR-A'), copiedCategory('MAP-CR-A')];
  const second = [copiedCategory('MAP-RR-B'), copiedCategory('MAP-CR-B')];
  expect(copiedBundle.categoryCombinations).toEqual([first, second]);
  const sourceIds = new Set([draft.roadA.id, draft.roadB.id, draft.roadSolo.id, draft.critA.id, draft.critB.id]);
  for (const id of copiedBundle.categoryCombinations!.flat()) expect(sourceIds.has(id)).toBe(false);
  expect(copiedBundle.id).not.toBe(draft.bundleId);

  const source = await (await page.request.get(draft.eventUrl)).json() as { config: EventConfig };
  expect(source.config.registration.bundles[0].categoryCombinations).toEqual([
    [draft.roadA.id, draft.critA.id],
    [draft.roadB.id, draft.critB.id],
  ]);

  const copyUrl = `/api/events/${copy.id}`;
  const copyPublished = await publishReviewed(page.request, copyUrl, { acknowledgeWarnings: true, acknowledgeCopiedReview: true });
  expect(copyPublished.status(), await copyPublished.text()).toBe(200);
  const held = await heldOrder(page, copy.id, 'Avery', first, copiedBundle.id);
  expect(held.totalCents).toBe(PACKAGE_CENTS);
  expect(held.quote.bundle?.omnium?.categoryIds).toEqual(first);
  const crossed = await heldOrder(page, copy.id, 'Drew', [first[0], second[1]]);
  expect(crossed.totalCents).toBe(PAIR_CENTS);
  expect(crossed.quote.bundle).toBeNull();
});
