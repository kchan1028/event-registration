import { describe, expect, it } from 'vitest';
import { as, DEFAULT_TEST_ORGANIZER } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { openDb } from '../src/server/db';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

/* Rider transfer to another person: offer and cancel (owner decisions, December 4, 2026). */

const RIDER = { firstName: 'Test', lastName: 'Rider', email: 'test.rider@example.test', team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Test Contact', phone: '555-555-0199' } };
const RECIPIENT = 'next.rider@example.test';
type Status = { offer: { id: string; recipientEmail: string; token: string; expiresAt: string } | null; canOffer: boolean; reasons: string[] };

async function setup(opts: { enabled?: boolean } = {}) {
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
    expect((await publishReviewed(app, url, { acknowledgeWarnings: true, acknowledgeImpact: true })).statusCode).toBe(200);
  };
  await edit((c) => void (c.registration.riderTransfersEnabled = opts.enabled ?? true));
  const ev = (await app.inject({ method: 'GET', url })).json() as { config: EventConfig };
  const cat = ev.config.categories.find((c) => c.timingCode === 'RR-M35-34')!;
  const waiver = { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Test Rider', signerRole: 'rider' };
  const placed = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId: 'transfer-req-0001', categoryIds: [cat.id], rider: RIDER, waiver } });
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
});
