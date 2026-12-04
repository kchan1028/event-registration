import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { localNow, windowState } from '../shared/checkout';
import { newId } from '../shared/factory';
import type { Db } from './db';
import { orderHasApprovedDeferral } from './deferralSettlement';
import { eventLock, HttpError, type Repo } from './repo';

/**
 * Rider transfer to another person (project-owner decisions, December 4, 2026): when the event allows it, the rider
 * who manages a paid order can hand the whole order to another person without organizer approval. No fee, and no
 * price difference is charged or refunded. Allowed until registration closes for any category the order still has an active entry in.
 * The recipient must sign in with the named email, give their own details and sign a new waiver (acceptance is a
 * separate step). This module offers and cancels the handover; nothing about the order changes until it is accepted.
 */
export const TRANSFER_OFFER_DAYS = 7;

const offerBody = z.object({
  recipientEmail: z.string().trim().toLowerCase().max(254).email('Enter the email address the other rider signs in with.'),
  acknowledgeHandover: z.literal(true, { message: 'Confirm that the other rider takes over this registration.' }),
}).strict();

type OrderRow = { id: string; event_id: string; status: string; junior_profile_id: string | null; has_guardian: boolean };

type OfferRow = { id: string; recipient_email: string; token: string; offered_at: string; expires_at: string };

/** Open offer for the order: not cancelled, not accepted and not expired at `at`. */
const openOffer = (db: Db, orderId: string, at: string) =>
  db.get<OfferRow>(`SELECT id, recipient_email, token, offered_at, expires_at FROM rider_transfers
    WHERE order_id = $1 AND cancelled_at IS NULL AND accepted_at IS NULL AND expires_at > $2`, [orderId, at]);

export function createRiderTransfers(db: Db, repo: Repo, clock: () => Date) {
  const nowIso = () => clock().toISOString();

  /** Why this order cannot be handed to another rider now. Acceptance rechecks the same list. */
  async function blockers(order: OrderRow): Promise<string[]> {
    const { config } = await repo.getPublished(order.event_id);
    if (!config.registration.riderTransfersEnabled) return ['This event does not allow transfers to another rider. Contact the organizer.'];
    const reasons: string[] = [];
    if (order.status !== 'confirmed') reasons.push('Only a paid registration can be transferred.');
    // A deferred place (either side of an approved direct deferral) is settled through its linked orders, not handed on.
    if (await orderHasApprovedDeferral(db, order.id)) reasons.push('This registration is part of a deferral. Contact the organizer.');
    // A junior's registration belongs to a guardian-managed profile; handing it over needs the organizer.
    if (order.junior_profile_id || order.has_guardian) reasons.push('A junior registration cannot be transferred here. Contact the organizer.');
    const entries = await db.all<{ id: string; category_id: string }>(`SELECT id, category_id FROM order_entries WHERE order_id = $1 AND status = 'confirmed'`, [order.id]);
    if (entries.length === 0) reasons.push('This registration has no active entry to transfer.');
    // Only active entries are handed over: a withdrawn or cancelled entry has no place left, so its window does not matter.
    const nowLocal = localNow(config.event.timeZone, clock());
    const categories = entries.map((e) => config.categories.find((c) => c.id === e.category_id));
    if (categories.some((c) => !c || windowState(c, nowLocal) !== 'open')) reasons.push('Registration has closed for a category on this registration, so it can no longer be transferred.');
    if (await db.get('SELECT 1 FROM check_ins WHERE order_id = $1 LIMIT 1', [order.id])) reasons.push('The rider has already checked in.');
    const raceIds = [...new Set(categories.flatMap((c) => (c ? [c.raceId] : [])))];
    if (raceIds.length && await db.get('SELECT 1 FROM start_list_locks WHERE event_id = $1 AND race_id = ANY($2::text[]) LIMIT 1', [order.event_id, raceIds])) {
      reasons.push('A start list for this registration is locked. Contact the organizer.');
    }
    const entryIds = entries.map((e) => e.id);
    if (await db.get(`SELECT 1 FROM withdrawal_requests WHERE order_id = $1 AND status = 'open' LIMIT 1`, [order.id])) {
      reasons.push('There is an open withdrawal or category-change request. Resolve it first.');
    }
    if (entryIds.length && (
      await db.get('SELECT 1 FROM direct_deferral_requests WHERE source_entry_id = ANY($1::text[]) AND declined_at IS NULL AND approved_at IS NULL LIMIT 1', [entryIds]) ||
      await db.get('SELECT 1 FROM credit_deferral_requests WHERE source_entry_id = ANY($1::text[]) AND declined_at IS NULL AND approved_at IS NULL LIMIT 1', [entryIds])
    )) reasons.push('There is an open deferral request. Resolve it first.');
    return reasons;
  }

  const orderRow = (orderId: string) =>
    db.get<OrderRow>(`SELECT id, event_id, status, junior_profile_id, coalesce(jsonb_typeof(rider_json -> 'guardian') = 'object', false) AS has_guardian FROM orders WHERE id = $1`, [orderId]);

  const view = (offer: OfferRow | null | undefined) =>
    offer ? { id: offer.id, recipientEmail: offer.recipient_email, token: offer.token, offeredAt: offer.offered_at, expiresAt: offer.expires_at } : null;

  return {
    /** What the managing rider sees: an open offer, or whether one can be made and why not. */
    async status(orderId: string) {
      const order = await orderRow(orderId);
      if (!order) throw new HttpError(404, 'Order not found.');
      const offer = await openOffer(db, orderId, nowIso());
      const reasons = await blockers(order);
      return { offer: view(offer), canOffer: !offer && reasons.length === 0, reasons };
    },

    /** Offers the order to the person who signs in with `recipientEmail`. One open offer per order. */
    async offer(orderId: string, offeredBy: { id: string; email: string }, input: unknown) {
      const body = offerBody.parse(input);
      if (body.recipientEmail === offeredBy.email.toLowerCase()) throw new HttpError(422, 'Enter the other rider’s email, not your own.');
      return db.transaction(async () => {
        const first = await orderRow(orderId);
        if (!first) throw new HttpError(404, 'Order not found.');
        await db.lock(eventLock(first.event_id));
        const at = nowIso();
        if (await openOffer(db, orderId, at)) throw new HttpError(409, 'This registration already has an open transfer offer. Cancel it first.');
        // Reread under the lock: a payment, refund or withdrawal may have landed since the first read.
        const order = await orderRow(orderId);
        if (!order) throw new HttpError(404, 'Order not found.');
        const reasons = await blockers(order);
        if (reasons.length) throw new HttpError(409, reasons[0], { reasons });
        // An expired offer no longer counts, but still holds the one-open-offer index until it is closed.
        await db.run(`UPDATE rider_transfers SET cancelled_at = $2 WHERE order_id = $1 AND cancelled_at IS NULL AND accepted_at IS NULL`, [orderId, at]);
        const expires = new Date(clock().getTime() + TRANSFER_OFFER_DAYS * 86_400_000).toISOString();
        await db.run(`INSERT INTO rider_transfers (id, event_id, order_id, offered_by, recipient_email, token, offered_at, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [newId('rt'), order.event_id, orderId, offeredBy.id, body.recipientEmail, randomBytes(18).toString('base64url'), at, expires]);
        return view(await openOffer(db, orderId, at));
      });
    },

    /**
     * Withdraws one named offer; its link stops working at once. Naming it means a retried cancel can never close a
     * newer offer made since, and repeating a cancel that already happened answers the same.
     */
    async cancel(orderId: string, offerId: string) {
      return db.transaction(async () => {
        const order = await orderRow(orderId);
        if (!order) throw new HttpError(404, 'Order not found.');
        await db.lock(eventLock(order.event_id));
        const row = await db.get<{ cancelled_at: string | null; accepted_at: string | null }>(
          'SELECT cancelled_at, accepted_at FROM rider_transfers WHERE id = $1 AND order_id = $2', [offerId, orderId]);
        if (!row) throw new HttpError(404, 'Transfer offer not found.');
        if (row.accepted_at) throw new HttpError(409, 'The other rider already accepted this transfer.');
        if (!row.cancelled_at) await db.run('UPDATE rider_transfers SET cancelled_at = $2 WHERE id = $1', [offerId, nowIso()]);
        return { cancelled: true };
      });
    },
  };
}

export type RiderTransfers = ReturnType<typeof createRiderTransfers>;
