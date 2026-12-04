// @covers src/server/omniumNominations.ts
// @covers src/shared/pricing.ts
// @covers src/server/orders.ts
import type { EventConfig } from '../src/shared/schema';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

/**
 * Template exercise T09 (docs/case-studies/organizer-templates/README.md): an award (overall participation) is tied
 * only to approved component races. Buying more or fewer races cannot silently change award eligibility, and a
 * selection outside the approved cross-day combinations is refused rather than nominated.
 */

const rider = (firstName: string) => ({
  firstName, lastName: 'Fictional', email: `${firstName.toLowerCase()}-t09@example.test`, team: '', racingAge: 52,
  licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
  emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
});

async function awardEvent(page: Page) {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const { config, revision } = await (await page.request.get(eventUrl)).json() as { config: EventConfig; revision: number };
  const id = (code: string) => config.categories.find((category) => category.timingCode === code)!.id;
  const approved = [id('RR-M35-34'), id('CR-M35-34')];
  config.registration.bundles[0].categoryCombinations = [approved];
  const saved = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const bundle = config.registration.bundles[0];
  expect(bundle.omnium).toBeTruthy();
  const order = (key: string, categoryIds: string[], bundleIntent: string | null) => page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `t09-${key}-${eventId}`.slice(0, 64), categoryIds, ...(bundleIntent ? { bundleIntent } : {}), rider: rider(key),
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: `${key} Fictional`, signerRole: 'rider' },
  } });
  return { eventUrl, id, approved, bundleId: bundle.id, order };
}

test('an award follows only the approved component races (T09)', async ({ page }) => {
  const { eventUrl, id, approved, bundleId, order } = await awardEvent(page);

  // The approved combination is nominated for the award.
  const exact = await order('Exact', approved, bundleId);
  expect(exact.status(), await exact.text()).toBe(201);
  expect((await exact.json()).quote.bundle.omnium).toMatchObject({ categoryIds: approved, status: 'needs_review' });

  // More races: an extra standalone entry does not widen the award to that race.
  const more = await order('More', [...approved, id('RR-M50-34')], bundleId);
  expect(more.status(), await more.text()).toBe(201);
  expect((await more.json()).quote.bundle.omnium.categoryIds).toEqual(approved);

  // Fewer races: the package cannot be requested, and buying the race alone carries no award.
  const fewer = await order('Fewer', [approved[0]], bundleId);
  expect(fewer.status()).toBe(422);
  expect((await fewer.json()).error).toContain('needs an entry in every included race');
  const alone = await order('Alone', [approved[0]], null);
  expect(alone.status(), await alone.text()).toBe(201);
  expect((await alone.json()).quote.bundle).toBeNull();

  // A cross-day selection outside the approved combination is refused, never nominated.
  const unapproved = await order('Unapproved', [id('RR-M50-34'), approved[1]], bundleId);
  expect(unapproved.status()).toBe(422);
  expect((await unapproved.json()).error).toContain('does not apply to these entries');

  // Nothing was held for the refused requests: only the exact and extra-race orders carry nominations.
  const orders = await (await page.request.get(`${eventUrl}/orders`)).json() as { rider: { firstName: string }; quote: { bundle: { omnium?: unknown } | null } }[];
  expect(orders.map((row) => row.rider.firstName).sort()).toEqual(['Alone', 'Exact', 'More']);
  expect(orders.filter((row) => row.quote.bundle?.omnium).map((row) => row.rider.firstName).sort()).toEqual(['Exact', 'More']);
});
