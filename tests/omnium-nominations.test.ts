import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/shared/csv';
import type { EventConfig } from '../src/shared/schema';
import { as } from './support/auth';
import { testApp } from './support/db';
import { publishReviewed } from './support/publish';

// Omnium nominations (product.md "Omnium and stage-race setup"): a package buyer is nominated, an organizer accepts or
// declines with a reason, the review stays its own record, and a later entry change flags it without changing it.

const RIDER = { firstName: 'Test', lastName: 'Rider', email: 'rider@example.test', team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Test Contact', phone: '555-555-0199' } };
type Nomination = { orderId: string; orderNumber: string; code: string; entriesActive: boolean; review: { decision: string; reason: string } | null; history: unknown[] };

describe('omnium nomination review', () => {
  it('lists paid nominations, records accept and decline with reasons, and flags a later withdrawal without changing the review', async () => {
    const { app } = await testApp({ now: () => new Date('2027-03-15T18:00:00Z') });
    const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo/berkeley-omnium' })).json<{ eventId: string; organizationId: string }>();
    const { config } = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig }>();
    expect((await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true })).statusCode).toBe(200);
    const id = (code: string) => config.categories.find((c) => c.timingCode === code)!.id;
    const waiver = { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Test Rider', signerRole: 'rider' };
    const place = async (clientRequestId: string, categoryIds: string[], bundleIntent?: string) => {
      const held = (await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId, categoryIds, rider: RIDER, waiver, ...(bundleIntent ? { bundleIntent } : {}) } })).json<{ id: string; entries: { id: string }[] }>();
      expect((await app.inject({ method: 'POST', url: `/api/orders/${held.id}/payment`, payload: { attemptId: `${clientRequestId}-pay`, outcome: 'success' } })).statusCode).toBe(200);
      return held;
    };
    const nominated = await place('omnium-package', [id('RR-M35-34'), id('CR-M35-34')], config.registration.bundles[0].id);
    const single = await place('single-race', [id('RR-E3')]);
    const url = `/api/events/${eventId}/omnium-nominations`;

    const listed = (await app.inject({ url })).json<Nomination[]>();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ orderId: nominated.id, code: 'BERKELEY-OMNIUM', entriesActive: true, review: null, history: [] });

    const review = (orderId: string, decision: string, reason: string, headers?: Record<string, string>) =>
      app.inject({ method: 'POST', url: `${url}/${orderId}/review`, headers, payload: { decision, reason } });
    const accepted = await review(nominated.id, 'accepted', 'Both races entered in the masters field');
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json<Nomination[]>()[0].review).toMatchObject({ decision: 'accepted', reason: 'Both races entered in the masters field' });
    expect((await review(nominated.id, 'declined', 'no')).statusCode).toBe(400);
    expect((await review(nominated.id, 'maybe', 'Not a decision')).statusCode).toBe(400);
    // Two emoji are two characters, not four: refused as too short with 400, never a server error.
    expect((await review(nominated.id, 'declined', '🚴🚴')).statusCode).toBe(400);
    expect((await review(nominated.id, 'declined', '🚴'.repeat(301))).statusCode).toBe(400);
    // An order without a nomination has nothing to review, and neither does an unpaid hold of the package.
    expect((await review(single.id, 'accepted', 'Not nominated')).statusCode).toBe(409);
    const unpaidRes = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId: 'unpaid-package', categoryIds: [id('RR-M50-34'), id('CR-M50-34')], rider: { ...RIDER, firstName: 'Other', email: 'other.rider@example.test', racingAge: 55 }, waiver: { ...waiver, signatureName: 'Other Rider' }, bundleIntent: config.registration.bundles[0].id } });
    expect(unpaidRes.statusCode, unpaidRes.body).toBe(201);
    const unpaid = unpaidRes.json<{ id: string }>();
    expect((await review(unpaid.id, 'accepted', 'Not paid yet')).statusCode).toBe(409);
    expect((await app.inject({ url })).json<Nomination[]>().map((n) => n.orderId)).toEqual([nominated.id]);

    // Withdrawing a nominated entry flags the nomination for another look; the accepted review stays as recorded.
    expect((await app.inject({ method: 'POST', url: `/api/order-entries/${nominated.entries[1].id}/withdraw`, payload: { reason: 'Fictional withdrawal for the test' } })).statusCode).toBeLessThan(300);
    const flagged = (await app.inject({ url })).json<Nomination[]>()[0];
    expect(flagged).toMatchObject({ entriesActive: false, review: { decision: 'accepted' } });
    // A later decision supersedes it, and the history keeps both.
    const declined = (await review(nominated.id, 'declined', 'Withdrew from the criterium')).json<Nomination[]>()[0];
    expect(declined.review).toMatchObject({ decision: 'declined' });
    expect(declined.history).toHaveLength(2);

    // Only owners and registration managers review nominations.
    const volunteer = 'nom.volunteer@example.test';
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: volunteer, role: 'check_in_volunteer' } })).statusCode).toBeLessThan(300);
    expect((await app.inject({ url, headers: as(volunteer) })).statusCode).toBe(403);
    expect((await review(nominated.id, 'accepted', 'Volunteer attempt', as(volunteer))).statusCode).toBe(403);
    expect((await app.inject({ url, headers: as('outsider@example.test') })).statusCode).toBe(404);
  });

  it('reopens a review only when a nominated entry changes after it', async () => {
    // A ticking clock, so each step happens after the one before.
    let tick = Date.parse('2027-03-15T18:00:00Z');
    let frozen = false;
    const { app } = await testApp({ now: () => new Date(frozen ? tick : (tick += 1000)) });
    const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo/berkeley-omnium' })).json<{ eventId: string }>();
    const { config } = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig }>();
    expect((await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true })).statusCode).toBe(200);
    const id = (code: string) => config.categories.find((c) => c.timingCode === code)!.id;
    const waiver = { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Test Rider', signerRole: 'rider' };
    // The package plus a second criterium entry that is not part of the nomination.
    const held = (await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId: 'package-plus-extra', categoryIds: [id('RR-M35-34'), id('CR-M35-34'), id('CR-M35-123')], rider: RIDER, waiver, bundleIntent: config.registration.bundles[0].id } })).json<{ id: string; entries: { id: string; categoryId: string }[] }>();
    expect((await app.inject({ method: 'POST', url: `/api/orders/${held.id}/payment`, payload: { attemptId: 'package-plus-extra-pay', outcome: 'success' } })).statusCode).toBe(200);
    const url = `/api/events/${eventId}/omnium-nominations`;
    const current = async () => (await app.inject({ url })).json<(Nomination & { needsReview: boolean })[]>()[0];
    expect((await current()).needsReview).toBe(true);
    // From here the clock stands still, so the review and the withdrawals below share one instant: a tie asks for another look.
    frozen = true;
    expect((await app.inject({ method: 'POST', url: `${url}/${held.id}/review`, payload: { decision: 'accepted', reason: 'Both races entered' } })).statusCode).toBe(200);
    expect((await current()).needsReview).toBe(false);

    const withdraw = (categoryId: string) => app.inject({ method: 'POST', url: `/api/order-entries/${held.entries.find((e) => e.categoryId === categoryId)!.id}/withdraw`, payload: { reason: 'Fictional withdrawal for the test' } });
    // The extra entry is not nominated: withdrawing it does not reopen the review.
    expect((await withdraw(id('CR-M35-123'))).statusCode).toBeLessThan(300);
    expect(await current()).toMatchObject({ entriesActive: true, needsReview: false });
    // A nominated entry withdrawn after the review reopens it, until it is reviewed again.
    expect((await withdraw(id('CR-M35-34'))).statusCode).toBeLessThan(300);
    expect(await current()).toMatchObject({ entriesActive: false, needsReview: true });
    frozen = false;
    expect((await app.inject({ method: 'POST', url: `${url}/${held.id}/review`, payload: { decision: 'declined', reason: 'Withdrew from the criterium' } })).statusCode).toBe(200);
    expect(await current()).toMatchObject({ entriesActive: false, needsReview: false });
  });

  it('puts the omnium code in the timer export only for an accepted nomination\u2019s nominated entries', async () => {
    const { app } = await testApp({ now: () => new Date('2027-03-15T18:00:00Z') });
    const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo/berkeley-omnium' })).json<{ eventId: string }>();
    const { config } = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig }>();
    expect((await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true })).statusCode).toBe(200);
    const id = (code: string) => config.categories.find((c) => c.timingCode === code)!.id;
    const waiver = { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Test Rider', signerRole: 'rider' };
    const held = (await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId: 'export-package', categoryIds: [id('RR-M35-34'), id('CR-M35-34')], rider: RIDER, waiver, bundleIntent: config.registration.bundles[0].id } })).json<{ id: string; entries: { id: string }[] }>();
    expect((await app.inject({ method: 'POST', url: `/api/orders/${held.id}/payment`, payload: { attemptId: 'export-package-pay', outcome: 'success' } })).statusCode).toBe(200);
    const other = (await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId: 'export-single', categoryIds: [id('RR-E3')], rider: { ...RIDER, firstName: 'Solo', email: 'solo@example.test' }, waiver: { ...waiver, signatureName: 'Solo Rider' } } })).json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: `/api/orders/${other.id}/payment`, payload: { attemptId: 'export-single-pay', outcome: 'success' } })).statusCode).toBe(200);

    const roadRace = config.races.find((r) => r.discipline === 'road_race')!.id;
    const overall = async () => {
      const [header, ...rows] = parseCsv((await app.inject({ url: `/api/events/${eventId}/start-lists/${roadRace}/csv` })).body);
      return rows.map((r) => [r[header.indexOf('first_name')], r[header.indexOf('overall_code')]]).sort();
    };
    // Awaiting review: nobody carries the code yet.
    expect(await overall()).toEqual([['Solo', ''], ['Test', '']]);
    const url = `/api/events/${eventId}/omnium-nominations/${held.id}/review`;
    expect((await app.inject({ method: 'POST', url, payload: { decision: 'accepted', reason: 'Both races entered' } })).statusCode).toBe(200);
    expect(await overall()).toEqual([['Solo', ''], ['Test', 'BERKELEY-OMNIUM']]);
    // A later decline takes it out again.
    expect((await app.inject({ method: 'POST', url, payload: { decision: 'declined', reason: 'Changed after review' } })).statusCode).toBe(200);
    expect(await overall()).toEqual([['Solo', ''], ['Test', '']]);
  });
});
