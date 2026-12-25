import { describe, expect, it } from 'vitest';
import { as, DEFAULT_TEST_ORGANIZER, fakeAuth } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { openDb } from '../src/server/db';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';

/* Rider transfer to another person: offer and cancel (owner decisions, December 4, 2026). */

const RIDER = { firstName: 'Test', lastName: 'Rider', email: 'test.rider@example.test', team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Test Contact', phone: '555-555-0199' } };
const RECIPIENT = 'next.rider@example.test';
type Status = { offer: { id: string; recipientEmail: string; token: string; expiresAt: string } | null; canOffer: boolean; reasons: string[] };

async function setup(opts: { enabled?: boolean; timingCodes?: string[]; refundRules?: EventConfig['registration']['refundRules'] } = {}) {
  let now = new Date('2027-03-01T18:00:00Z');
  const databaseUrl = await testDatabaseUrl();
  const { app } = await testApp({ databaseUrl, now: () => now, holdMinutes: 10 });
  const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json() as { eventId: string };
  const url = `/api/events/${eventId}`;
  const edit = async (change: (c: EventConfig) => void) => {
    const ev = (await app.inject({ method: 'GET', url })).json() as { config: EventConfig; revision: number };
    const config = structuredClone(ev.config);
    change(config);
    expect((await app.inject({ method: 'PUT', url: `${url}/config`, payload: { revision: ev.revision, config } })).statusCode).toBe(200);
    expect((await publishReviewed(app, url, { acknowledgeWarnings: true, acknowledgeImpact: true, waiverChangeReason: 'Fictional addendum update' })).statusCode).toBe(200);
  };
  await edit((c) => {
    c.registration.riderTransfersEnabled = opts.enabled ?? true;
    if (opts.refundRules) c.registration.refundRules = opts.refundRules;
  });
  const ev = (await app.inject({ method: 'GET', url })).json() as { config: EventConfig };
  const cat = ev.config.categories.find((c) => c.timingCode === 'RR-M35-34')!;
  const categoryIds = (opts.timingCodes ?? [cat.timingCode]).map((code) => ev.config.categories.find((c) => c.timingCode === code)!.id);
  const waiver = { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Test Rider', signerRole: 'rider' };
  const placed = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId: 'transfer-req-0001', categoryIds, rider: RIDER, waiver } });
  expect(placed.statusCode).toBe(201);
  const orderId = (placed.json() as { id: string }).id;
  const pay = () => app.inject({ method: 'POST', url: `/api/orders/${orderId}/payment`, payload: { attemptId: `transfer-pay-${orderId}`, outcome: 'success' } });
  const transferUrl = `/api/rider/orders/${orderId}/transfer`;
  const status = async (headers?: Record<string, string>) => (await app.inject({ method: 'GET', url: transferUrl, headers })).json() as Status;
  const offer = (body: Record<string, unknown> = { recipientEmail: RECIPIENT, acknowledgeHandover: true }, headers?: Record<string, string>) =>
    app.inject({ method: 'POST', url: transferUrl, payload: body, headers });
  const cancel = (offerId: string) => app.inject({ method: 'POST', url: `${transferUrl}/${offerId}/cancel` });
  return { app, databaseUrl, eventId, orderId, cat, edit, pay, status, offer, cancel, transferUrl, advanceDays: (d: number) => (now = new Date(now.getTime() + d * 86_400_000)) };
}

/** The publication an offer page shows, which acceptance must name. */
async function liveVersion(app: { inject: (o: { method: 'GET'; url: string }) => Promise<{ json: () => unknown }> }, eventId: string) {
  return ((await app.inject({ method: 'GET', url: `/api/events/${eventId}` })).json() as { publishedVersion: number }).publishedVersion;
}

describe('rider transfer offers', () => {
  it('stays off unless the event allows it', async () => {
    const s = await setup({ enabled: false });
    expect((await s.pay()).statusCode).toBe(200);
    expect(await s.status()).toMatchObject({ offer: null, canOffer: false, reasons: [expect.stringContaining('does not allow transfers')] });
    expect((await s.offer()).statusCode).toBe(409);
  });

  it('offers a paid registration to one named rider, once, until cancelled or expired', async () => {
    const s = await setup();
    // Unpaid: nothing to hand over yet.
    expect((await s.offer()).statusCode).toBe(409);
    expect((await s.pay()).statusCode).toBe(200);
    expect(await s.status()).toMatchObject({ offer: null, canOffer: true, reasons: [] });

    expect((await s.offer({ recipientEmail: RECIPIENT })).statusCode).toBe(400); // no acknowledgement
    expect((await s.offer({ recipientEmail: 'not-an-email', acknowledgeHandover: true })).statusCode).toBe(400);
    const made = await s.offer({ recipientEmail: '  Next.Rider@Example.test ', acknowledgeHandover: true });
    expect(made.statusCode).toBe(201);
    const offer = made.json() as NonNullable<Status['offer']>;
    expect(offer).toMatchObject({ recipientEmail: RECIPIENT, token: expect.any(String) });
    expect(offer.expiresAt).toBe('2027-03-08T18:00:00.000Z');
    expect((await s.offer()).statusCode).toBe(409); // one open offer
    expect(await s.status()).toMatchObject({ offer: { id: offer.id }, canOffer: false });

    // Someone else cannot see or act on it, and learns nothing about the order.
    const stranger = as('stranger@example.test');
    expect((await s.app.inject({ method: 'GET', url: s.transferUrl, headers: stranger })).statusCode).toBe(404);
    expect((await s.offer(undefined, stranger)).statusCode).toBe(404);

    expect((await s.cancel(offer.id)).json()).toEqual({ cancelled: true });
    expect((await s.status()).offer).toBeNull();
    expect((await s.cancel('rt_unknown')).statusCode).toBe(404);

    // A new offer gets a new link, and a repeated cancel of the old one leaves it open.
    const again = (await s.offer()).json() as NonNullable<Status['offer']>;
    expect(again.token).not.toBe(offer.token);
    expect((await s.cancel(offer.id)).json()).toEqual({ cancelled: true });
    expect((await s.status()).offer).toMatchObject({ id: again.id });
    // After seven days it lapses and another can be made.
    s.advanceDays(7);
    expect(await s.status()).toMatchObject({ offer: null, canOffer: true });
    expect((await s.offer()).statusCode).toBe(201);
  });

  it('refuses your own email, a checked-in rider, a locked start list and a closed registration window', async () => {
    const s = await setup();
    expect((await s.pay()).statusCode).toBe(200);
    expect((await s.offer({ recipientEmail: DEFAULT_TEST_ORGANIZER, acknowledgeHandover: true })).statusCode).toBe(422);

    const db = openDb(s.databaseUrl);
    try {
      await db.run(`INSERT INTO check_ins (id, event_id, order_id, day_id, checked_in_at) SELECT 'ci_transfer_test', $1, $2, (config_json -> 'days' -> 0 ->> 'id'), now() FROM event_versions WHERE event_id = $1 ORDER BY version DESC LIMIT 1`, [s.eventId, s.orderId]);
      expect(await s.status()).toMatchObject({ canOffer: false, reasons: [expect.stringContaining('checked in')] });
      await db.run('DELETE FROM check_ins WHERE order_id = $1', [s.orderId]);
      await db.run(`INSERT INTO start_list_locks (id, event_id, race_id, snapshot_version, locked_at) VALUES ('sl_transfer_test', $1, $2, 1, '2027-03-01T18:00:00.000Z')`, [s.eventId, s.cat.raceId]);
      expect((await s.offer()).statusCode).toBe(409);
      await db.run('DELETE FROM start_list_locks WHERE event_id = $1', [s.eventId]);
      await db.run(`INSERT INTO rider_links (order_id, event_id, rider_key, linked_at) VALUES ($1, $2, $1, '2027-03-01T18:00:00Z')`, [s.orderId, s.eventId]);
      expect(await s.status()).toMatchObject({ canOffer: false, reasons: [expect.stringContaining('same rider')] });
      await db.run('DELETE FROM rider_links WHERE order_id = $1', [s.orderId]);
      // An order bought with a discount code stays with its buyer.
      await db.run(`INSERT INTO coupons (id, event_id, code, kind, percent, category_ids, created_at, updated_at)
        VALUES ('cp_transfer_test', $1, 'FICTIONTRANSFER', 'percent', 10, '[]', now(), now())`, [s.eventId]);
      await db.run(`UPDATE orders SET coupon_id = 'cp_transfer_test' WHERE id = $1`, [s.orderId]);
      expect(await s.status()).toMatchObject({ canOffer: false, reasons: [expect.stringContaining('discount code')] });
      await db.run('UPDATE orders SET coupon_id = NULL WHERE id = $1', [s.orderId]);
    } finally {
      await db.close();
    }

    await s.edit((c) => {
      c.registration.demoIgnoreWindows = false;
      c.categories.find((x) => x.id === s.cat.id)!.registration.closesAt = '2027-03-01T08:00';
    });
    const closed = await s.offer();
    expect(closed.statusCode).toBe(409);
    expect(closed.json().error).toContain('Registration has closed');
  });

  it('needs sign-in and a well-formed link, and shows the recipient only the reviewed fields', async () => {
    const s = await setup();
    expect((await s.pay()).statusCode).toBe(200);
    const offer = (await s.offer()).json() as NonNullable<Status['offer']>;
    const lookup = (token: string) => s.app.inject({ method: 'GET', url: `/api/rider/transfers/${token}`, headers: as(RECIPIENT.toUpperCase()) });

    // The shared test app signs unmarked requests in, so the signed-out check uses an app without that default.
    const { app: signedOutApp } = await testApp({ databaseUrl: s.databaseUrl, auth: fakeAuth() });
    const signedOut = await signedOutApp.inject({ method: 'GET', url: `/api/rider/transfers/${offer.token}` });
    expect(signedOut.statusCode).toBe(401);
    expect(signedOut.json().error).toBe('Sign in to continue.');

    expect((await lookup('too-short-token')).statusCode).toBe(400);
    expect((await lookup('x'.repeat(65))).statusCode).toBe(400);
    expect((await lookup('missing-transfer-token-value')).statusCode).toBe(404);

    const open = await lookup(offer.token);
    expect(open.statusCode, open.body).toBe(200);
    expect(open.headers['cache-control']).toBe('no-store');
    const event = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}` })).json() as { config: EventConfig; publishedVersion: number };
    // An exact match, so a new field cannot reach the recipient without a decision here.
    expect(open.json()).toEqual({
      status: 'open', eventId: s.eventId, eventName: event.config.event.name, expiresAt: offer.expiresAt,
      categories: [{ id: s.cat.id, name: s.cat.name }],
      waiverVersion: event.config.registration.waiverVersion, publishedVersion: event.publishedVersion,
    });
  });

  it('stops showing an entry the organizer withdrew while the offer is open', async () => {
    const s = await setup({ timingCodes: ['RR-M35-34', 'CR-M35-34'] });
    expect((await s.pay()).statusCode).toBe(200);
    const offer = (await s.offer()).json() as NonNullable<Status['offer']>;
    const shown = async () => {
      const view = (await s.app.inject({ method: 'GET', url: `/api/rider/transfers/${offer.token}`, headers: as(RECIPIENT) })).json() as { status: string; categories: { id: string }[] };
      return { status: view.status, categories: view.categories.map((c) => c.id).sort() };
    };
    const order = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}` })).json() as { entries: { id: string; categoryId: string }[] };
    expect(await shown()).toEqual({ status: 'open', categories: order.entries.map((e) => e.categoryId).sort() });

    const other = order.entries.find((e) => e.categoryId !== s.cat.id)!;
    const withdrawn = await s.app.inject({ method: 'POST', url: `/api/order-entries/${other.id}/withdraw`, payload: { reason: 'Fictional withdrawal' } });
    expect(withdrawn.statusCode, withdrawn.body).toBe(200);
    expect(await shown()).toEqual({ status: 'open', categories: [s.cat.id] });
  });

  it('stores acceptance only with the publication and terms, and numbers offers in order', async () => {
    const s = await setup();
    expect((await s.pay()).statusCode).toBe(200);
    const first = (await s.offer()).json() as NonNullable<Status['offer']>;
    expect((await s.cancel(first.id)).statusCode).toBe(200);
    const second = (await s.offer()).json() as NonNullable<Status['offer']>;
    const db = openDb(s.databaseUrl);
    try {
      const record = (id: string) => db.get<{ seq: string }>('SELECT seq::text AS seq, accepted_at, accepted_version, accepted_terms_json, previous_json FROM rider_transfers WHERE id = $1', [id]);
      const open = await record(second.id);
      expect(open).toMatchObject({ accepted_at: null, accepted_version: null, accepted_terms_json: null, previous_json: null });
      expect(BigInt(open!.seq) > BigInt((await record(first.id))!.seq)).toBe(true);

      const at = `accepted_at = now(), previous_json = '{}'::jsonb`;
      const terms = `accepted_terms_json = '{}'::jsonb`;
      const refuse = async (changes: string[]) => {
        for (const change of changes) {
          await expect(db.run(`UPDATE rider_transfers SET ${change} WHERE id = $1`, [second.id]), change)
            .rejects.toMatchObject({ code: '23514', constraint: 'rider_transfers_accepted_terms' });
        }
      };
      await refuse(['accepted_version = 1', terms, at, `${at}, accepted_version = 1`, `${at}, ${terms}`]);
      expect(await record(second.id)).toEqual(open);

      expect(await db.run(`UPDATE rider_transfers SET ${at}, ${terms}, accepted_version = 1 WHERE id = $1`, [second.id])).toBe(1);
      await refuse(['accepted_version = NULL', 'accepted_terms_json = NULL']);
    } finally { await db.close(); }

    // Once accepted, the sender has no open offer to see and can no longer cancel it.
    expect((await s.status()).offer).toBeNull();
    const late = await s.cancel(second.id);
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('The other rider already accepted this transfer.');
  });

  it('hands the paid order to the named rider with their own details and a new waiver', async () => {
    const s = await setup();
    expect((await s.pay()).statusCode).toBe(200);
    const before = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}` })).json() as { checkInCode: string };
    const offer = (await s.offer()).json() as NonNullable<Status['offer']>;
    const recipient = as(RECIPIENT);
    const link = `/api/rider/transfers/${offer.token}`;

    // Only the named email can open the link, and anyone else gets 404 whatever they send.
    expect((await s.app.inject({ method: 'GET', url: link, headers: as('stranger@example.test') })).statusCode).toBe(404);
    expect((await s.app.inject({ method: 'POST', url: `${link}/accept`, headers: as('stranger@example.test'), payload: { junk: true } })).statusCode).toBe(404);
    expect((await s.app.inject({ method: 'GET', url: link })).statusCode).toBe(404); // the sender is not the recipient
    const view = (await s.app.inject({ method: 'GET', url: link, headers: recipient })).json();
    expect(view).toMatchObject({ status: 'open', eventId: s.eventId, categories: [{ id: s.cat.id }] });
    expect(JSON.stringify(view)).not.toContain('Test Rider');

    const ev = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}` })).json() as { config: EventConfig };
    const next = { ...RIDER, firstName: 'Next', lastName: 'Rider', email: RECIPIENT, racingAge: 45 };
    const waiver = { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Next Rider', signerRole: 'rider' };
    const accept = async (payload: Record<string, unknown>) => s.app.inject({ method: 'POST', url: `${link}/accept`, headers: recipient, payload: { categoryIds: [s.cat.id], reviewedVersion: await liveVersion(s.app, s.eventId), ...payload } });

    // Their own eligibility, adulthood and signature are checked first; nothing changes on a refusal.
    expect((await accept({ rider: { ...next, racingAge: 25 }, waiver })).statusCode).toBe(422);
    expect((await accept({ rider: { ...next, racingAge: 16, guardian: { name: 'Guardian Rider', email: '', phone: '555-555-0100' } }, waiver })).statusCode).toBe(422);
    expect((await accept({ rider: next, waiver: { ...waiver, signatureName: 'Someone Else' } })).statusCode).toBe(422);
    expect((await accept({ rider: next, waiver: { ...waiver, version: 'old' } })).statusCode).toBe(409);
    expect((await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}` })).statusCode).toBe(200);

    const earlier = openDb(s.databaseUrl);
    try {
      await earlier.run(`INSERT INTO entry_changes (id, event_id, order_id, entry_id, kind, from_category_id, amount_paid_cents, reason, created_at)
        SELECT 'ec_before_transfer', $1, $2, id, 'transfer', category_id, 0, 'Fictional note about the first rider', '2027-03-01T17:30:00Z' FROM order_entries WHERE order_id = $2 LIMIT 1`, [s.eventId, s.orderId]);
      await earlier.run(`INSERT INTO rider_corrections (id, event_id, order_id, changes_json, cleared_reviews_json, reason, corrected_by, created_at)
        VALUES ('rc_before_transfer', $1, $2, $3, '[]', 'Fictional earlier fix', NULL, '2027-03-01T17:00:00Z')`, [s.eventId, s.orderId, JSON.stringify([{ field: 'phone', before: '555-555-0101', after: '555-555-0102' }])]);
    } finally {
      await earlier.close();
    }
    // They take it over as themselves, with the email they signed in with.
    expect((await accept({ rider: { ...next, email: 'someone.else@example.test' }, waiver })).statusCode).toBe(422);
    // A racing age is required, so nobody of unknown age is recorded as an adult taking over.
    expect((await accept({ rider: { ...next, racingAge: null }, waiver })).statusCode).toBe(400);
    // The recipient may not race twice in one category, counting an ordinary order they placed for themselves.
    // Booked for them by another account, with their email as the rider's.
    const own = await s.app.inject({ method: 'POST', url: `/api/rider/events/${s.eventId}/orders`, headers: as('teammate@example.test'), payload: { clientRequestId: 'transfer-own-0001', categoryIds: [s.cat.id], rider: next, waiver } });
    expect(own.statusCode, own.body).toBe(201);
    const twice = await accept({ rider: next, waiver });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error).toContain('already have an entry');
    expect((await s.app.inject({ method: 'POST', url: `/api/orders/${(own.json() as { id: string }).id}/cancel`, headers: as('teammate@example.test') })).statusCode).toBe(200);
    // A publication other than the one on the offer page is refused.
    expect((await accept({ rider: next, waiver, reviewedVersion: 999 })).statusCode).toBe(409);
    // A category list other than the one on the offer is refused.
    const stale = await accept({ rider: next, waiver, categoryIds: ['cat_other'] });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toContain('changed since you opened');
    const done = await accept({ rider: next, waiver });
    expect(done.statusCode, done.body).toBe(200);
    expect((await accept({ rider: next, waiver })).json()).toEqual(done.json()); // a repeat answers the same

    // The order now belongs to the recipient: the sender loses it, the check-in code changes, the payment does not.
    // The sender is also this event's organizer in tests, so a rider-only route shows the loss: 403, not the old 200.
    expect((await s.app.inject({ method: 'GET', url: s.transferUrl })).statusCode).toBe(403);
    const after = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}`, headers: recipient })).json() as { status: string; checkInCode: string; totalCents: number; rider: { firstName: string } };
    expect(after).toMatchObject({ status: 'confirmed', rider: { firstName: 'Next' } });
    expect(after.checkInCode).not.toBe(before.checkInCode);
    expect((await s.app.inject({ method: 'GET', url: link, headers: recipient })).json()).toMatchObject({ status: 'accepted', categories: [] });

    const db = openDb(s.databaseUrl);
    try {
      // The organizer correction of the previous rider (made before acceptance) stays stored but is not shown with the order any more.
      const shown = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}`, headers: recipient })).json() as { corrections: unknown[] };
      expect(shown.corrections).toEqual([]);
      // No order view shows it, the organizer's included; the stored row stays for the audit.
      const audit = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}` })).json() as { corrections: unknown[] };
      expect(audit.corrections).toEqual([]);
      // An earlier category-change reason is blanked in the view and kept in the transfer record.
      expect(JSON.stringify(shown)).not.toContain('Fictional note about the first rider');
      const listed = (await s.app.inject({ method: 'GET', url: '/api/rider/registrations', headers: recipient })).json() as { id: string; corrections: unknown[] }[];
      expect(listed.find((o) => o.id === s.orderId)?.corrections).toEqual([]);
      expect(await db.get('SELECT 1 FROM rider_corrections WHERE id = $1', ['rc_before_transfer'])).toBeTruthy();
      const record = await db.get<{ previous_json: { rider_json: { firstName: string }; check_in_code: string; corrections: unknown[]; entryChanges: unknown[] } }>('SELECT previous_json FROM rider_transfers WHERE id = $1', [offer.id]);
      expect(record?.previous_json).toMatchObject({ rider_json: { firstName: 'Test' }, check_in_code: before.checkInCode, corrections: [{ id: 'rc_before_transfer', reason: 'Fictional earlier fix' }], entryChanges: [{ id: 'ec_before_transfer', reason: 'Fictional note about the first rider' }] });
      const reviewed = await db.all<{ license_reviewed: boolean }>('SELECT license_reviewed FROM order_entries WHERE order_id = $1', [s.orderId]);
      expect(reviewed.every((e) => !e.license_reviewed)).toBe(true);
    } finally {
      await db.close();
    }

    // No further payment is recorded against a handed-over order.
    expect((await s.app.inject({ method: 'POST', url: `/api/orders/${s.orderId}/payment`, headers: recipient, payload: { attemptId: 'after-transfer-pay', outcome: 'success' } })).statusCode).toBe(409);
    // Organizers see the accepted transfer with what it replaced; the recipient cannot.
    const audit = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}/rider-transfers` })).json() as { id: string; previous: { corrections: { id: string }[] } }[];
    expect(audit).toMatchObject([{ id: offer.id, recipientEmail: RECIPIENT, previous: { rider_json: { firstName: 'Test' }, corrections: [{ id: 'rc_before_transfer' }] } }]);
    // As in staff order views, the previous rider's emergency contact is not shown.
    expect(JSON.stringify(audit)).not.toContain('Test Contact');
    expect((await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}/rider-transfers`, headers: recipient })).statusCode).toBe(404);
    // A second handover archives only what the first one did not.
    const third = 'third.rider@example.test';
    const again = await s.app.inject({ method: 'POST', url: s.transferUrl, headers: recipient, payload: { recipientEmail: third, acknowledgeHandover: true } });
    expect(again.statusCode, again.body).toBe(201);
    const thirdRider = { ...next, firstName: 'Third', email: third };
    const thirdDone = await s.app.inject({ method: 'POST', url: `/api/rider/transfers/${(again.json() as { token: string }).token}/accept`, headers: as(third),
      payload: { rider: thirdRider, waiver: { ...waiver, signatureName: 'Third Rider' }, categoryIds: [s.cat.id], reviewedVersion: await liveVersion(s.app, s.eventId) } });
    expect(thirdDone.statusCode, thirdDone.body).toBe(200);
    const audits = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}/rider-transfers` })).json() as { previous: { rider_json: { firstName: string }; corrections: unknown[]; entryChanges: unknown[] } }[];
    expect(audits).toHaveLength(2);
    expect(audits[0].previous).toMatchObject({ rider_json: { firstName: 'Next' }, corrections: [], entryChanges: [] });
    expect(audits[1].previous).toMatchObject({ rider_json: { firstName: 'Test' }, corrections: [{ id: 'rc_before_transfer' }] });
    const thirdHeaders = as(third);
    // Money stays with whoever paid: the transferred entry is never returned as credit.
    const entryId = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}`, headers: thirdHeaders })).json().entries[0].id as string;
    expect((await s.app.inject({ method: 'POST', url: `/api/order-entries/${entryId}/withdraw`, payload: { reason: 'Fictional withdrawal' } })).statusCode).toBe(200);
    const credit = await s.app.inject({ method: 'POST', url: `/api/events/${s.eventId}/demo-withdrawal-credits`, payload: { requestId: 'transfer-credit-1', entryId, expiresAt: '2028-03-01T00:00:00Z', reason: 'Fictional credit' } });
    expect(credit.statusCode, credit.body).toBe(409);
    expect(credit.json().error).toContain('transferred');
  });

  it('refuses a cancelled or expired offer', async () => {
    const s = await setup();
    expect((await s.pay()).statusCode).toBe(200);
    const first = (await s.offer()).json() as NonNullable<Status['offer']>;
    await s.cancel(first.id);
    const recipient = as(RECIPIENT);
    const accept = (token: string) => s.app.inject({ method: 'POST', url: `/api/rider/transfers/${token}/accept`, headers: recipient, payload: { rider: RIDER, waiver: {} } });
    expect((await s.app.inject({ method: 'GET', url: `/api/rider/transfers/${first.token}`, headers: recipient })).json()).toMatchObject({ status: 'cancelled', categories: [] });
    expect((await accept(first.token)).statusCode).toBe(400); // the body is checked before the offer
    const second = (await s.offer()).json() as NonNullable<Status['offer']>;
    // If the order changed hands after the offer was made, the offer can no longer hand it over.
    const db = openDb(s.databaseUrl);
    try {
      const owner = await db.get<{ account_id: string }>('SELECT account_id FROM orders WHERE id = $1', [s.orderId]);
      await db.run(`UPDATE orders SET account_id = (SELECT id FROM accounts WHERE id <> $2 LIMIT 1) WHERE id = $1`, [s.orderId, owner!.account_id]);
      const ev = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}` })).json() as { config: EventConfig };
      const waiver = { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Next Rider', signerRole: 'rider' };
      const moved = await s.app.inject({ method: 'POST', url: `/api/rider/transfers/${second.token}/accept`, headers: recipient, payload: { rider: { ...RIDER, firstName: 'Next', email: RECIPIENT }, waiver, categoryIds: [s.cat.id], reviewedVersion: await liveVersion(s.app, s.eventId) } });
      expect(moved.statusCode, moved.body).toBe(409);
      expect(moved.json().error).toContain('changed hands');
      // The link shows nothing more of the order once it has changed hands.
      expect((await s.app.inject({ method: 'GET', url: `/api/rider/transfers/${second.token}`, headers: recipient })).json()).toMatchObject({ status: 'cancelled', categories: [] });
      await db.run('UPDATE orders SET account_id = $2 WHERE id = $1', [s.orderId, owner!.account_id]);
    } finally {
      await db.close();
    }
    s.advanceDays(8);
    expect((await s.app.inject({ method: 'GET', url: `/api/rider/transfers/${second.token}`, headers: recipient })).json()).toMatchObject({ status: 'expired' });
  });

  it('makes the recipient accept each category addendum themselves', async () => {
    const s = await setup();
    const addendum = { title: 'Fictional course terms', text: 'Ride the fictional course with care.' };
    await s.edit((c) => void (c.categories.find((x) => x.id === s.cat.id)!.addendum = addendum));
    const ev = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}` })).json() as { config: EventConfig };
    const waiver = { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Next Rider', signerRole: 'rider' };
    // The sender's own order accepted the addendum when it was placed.
    const db = openDb(s.databaseUrl);
    try {
      await db.run(`UPDATE orders SET extras_json = $2 WHERE id = $1`, [s.orderId, JSON.stringify({ answers: {}, addenda: [s.cat.id] })]);
    } finally {
      await db.close();
    }
    expect((await s.pay()).statusCode).toBe(200);
    const offer = (await s.offer()).json() as NonNullable<Status['offer']>;
    const accept = async (extras?: unknown) => s.app.inject({ method: 'POST', url: `/api/rider/transfers/${offer.token}/accept`, headers: as(RECIPIENT), payload: { rider: { ...RIDER, firstName: 'Next', email: RECIPIENT }, waiver, extras, categoryIds: [s.cat.id], reviewedVersion: await liveVersion(s.app, s.eventId) } });
    const missing = await accept();
    expect(missing.statusCode).toBe(422);
    expect(missing.json().error).toContain('Fictional course terms');
    // The addendum changes after the original sale; the recipient accepts the current terms.
    const renamed = { title: 'Fictional course terms, revised', text: addendum.text };
    await s.edit((c) => void (c.categories.find((x) => x.id === s.cat.id)!.addendum = renamed));
    const latest = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}` })).json() as { config: EventConfig };
    waiver.version = latest.config.registration.waiverVersion;
    const done = await accept({ addenda: [s.cat.id], acceptedTerms: [{ categoryId: s.cat.id, ...renamed }] });
    expect(done.statusCode, done.body).toBe(200);
    // The receipt names the terms the recipient accepted, not the original sale's.
    const receipt = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}`, headers: as(RECIPIENT) })).json() as { addenda: { title: string }[] };
    expect(receipt.addenda).toEqual([{ categoryId: s.cat.id, title: renamed.title }]);
    const after = openDb(s.databaseUrl);
    try {
      expect((await after.get<{ extras_json: { addenda: string[] } }>('SELECT extras_json FROM orders WHERE id = $1', [s.orderId]))?.extras_json.addenda).toEqual([s.cat.id]);
      // The exact terms and their publication are kept with the transfer; the order keeps the publication it was sold under.
      const record = await after.get<{ accepted_version: number; accepted_terms_json: unknown }>('SELECT accepted_version, accepted_terms_json FROM rider_transfers WHERE id = $1', [offer.id]);
      const live = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}` })).json() as { publishedVersion: number };
      expect(record).toEqual({ accepted_version: live.publishedVersion, accepted_terms_json: { waiverVersion: waiver.version, addenda: [{ categoryId: s.cat.id, ...renamed }] } });
    } finally {
      await after.close();
    }
  });

  it('does not offer a credit-only withdrawal on a handed-over registration', async () => {
    const s = await setup({ refundRules: REFUND_TEMPLATES.credit_only.rules });
    expect((await s.pay()).statusCode).toBe(200);
    const offer = (await s.offer()).json() as NonNullable<Status['offer']>;
    const ev = (await s.app.inject({ method: 'GET', url: `/api/events/${s.eventId}` })).json() as { config: EventConfig };
    const waiver = { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Next Rider', signerRole: 'rider' };
    const recipient = as(RECIPIENT);
    const done = await s.app.inject({ method: 'POST', url: `/api/rider/transfers/${offer.token}/accept`, headers: recipient, payload: { rider: { ...RIDER, firstName: 'Next', email: RECIPIENT }, waiver, categoryIds: [s.cat.id], reviewedVersion: await liveVersion(s.app, s.eventId) } });
    expect(done.statusCode, done.body).toBe(200);
    const entryId = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}`, headers: recipient })).json().entries[0].id as string;
    const preview = await s.app.inject({ method: 'GET', url: `/api/rider/order-entries/${entryId}/withdrawal`, headers: recipient });
    expect(preview.statusCode).toBe(409);
    expect(preview.json().error).toContain('cannot receive');
    // A category change returns no money, so it stays available.
    expect((await s.app.inject({ method: 'GET', url: `/api/rider/order-entries/${entryId}/transfer-options`, headers: recipient })).statusCode).toBe(200);
  });

  it('refuses to transfer a registration with a withdrawal request on record, even a declined one', async () => {
    const s = await setup();
    expect((await s.pay()).statusCode).toBe(200);
    const entryId = (await s.app.inject({ method: 'GET', url: `/api/orders/${s.orderId}` })).json().entries[0].id as string;
    const terms = (await s.app.inject({ method: 'GET', url: `/api/rider/order-entries/${entryId}/withdrawal` })).json() as { preview: { entitlement: { returnAs: string; amountCents: number } | null } };
    const request = { clientRequestId: 'withdraw-before-transfer', reason: 'Fictional reason', expectedCategoryId: s.cat.id,
      expectedReturnAs: terms.preview.entitlement?.returnAs ?? null, expectedAmountCents: terms.preview.entitlement?.amountCents ?? null };
    const sent = await s.app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, payload: request });
    expect(sent.statusCode, sent.body).toBe(201);
    expect((await s.app.inject({ method: 'POST', url: `/api/events/${s.eventId}/withdrawal-requests/${(sent.json() as { id: string }).id}/decline`, payload: { reason: 'Private organizer note' } })).statusCode).toBe(200);
    // Its history names the rider who asked; a handover would reattribute it.
    const refused = await s.offer();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain('request on record');
  });
});
