import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { checkExtras, orderExtrasSchema, pruneExtras } from '../shared/categoryExtras';
import { checkSelection, checkSignature, localNow, mayBeMinor, profileOf, riderDetailsSchema, waiverAcceptanceSchema, windowState, type WaiverEvidence } from '../shared/checkout';
import { newId } from '../shared/factory';
import type { Db } from './db';
import { cancellationClosed } from './cancellationClosure';
import { orderHasApprovedDeferral } from './deferralSettlement';
import { omitStaffEmergencyContact } from './emergencyContacts';
import { FAMILY_LOCK } from './juniors';
import { checkInCode } from './orders';
import { eventLock, HttpError, liveEntrySql, type Repo } from './repo';

/**
 * Rider transfer to another person (project-owner decisions, December 4, 2026): when the event allows it, the rider
 * who manages a paid order can hand the whole order to another person without organizer approval. No fee, and no
 * price difference is charged or refunded. Allowed until registration closes for any category the order still has an active entry in.
 * The recipient must sign in with the named email, give their own details and sign a new waiver (acceptance is a
 * separate step). Nothing about the order changes until it is accepted. Acceptance moves the order to the recipient's
 * account and keeps the replaced details in the transfer record; the payment record is untouched, and a transferred
 * order is never turned into new credit (see orderWasTransferred), so money stays with whoever paid.
 */
export const TRANSFER_OFFER_DAYS = 7;

const offerBody = z.object({
  recipientEmail: z.string().trim().toLowerCase().max(254).email('Enter the email address the other rider signs in with.'),
  acknowledgeHandover: z.literal(true, { message: 'Confirm that the other rider takes over this registration.' }),
}).strict();

type OrderRow = { id: string; event_id: string; status: string; account_id: string | null; coupon_id: string | null; junior_profile_id: string | null; has_guardian: boolean };

type OfferRow = { id: string; recipient_email: string; token: string; offered_at: string; expires_at: string };

/** True once the order has been handed to another rider. Credit issuance refuses such an order: money stays with the payer. */
export async function orderWasTransferred(db: Db, orderId: string): Promise<boolean> {
  return Boolean(await db.get('SELECT 1 FROM rider_transfers WHERE order_id = $1 AND accepted_at IS NOT NULL LIMIT 1', [orderId]));
}

const acceptBody = z.object({
  rider: z.unknown(),
  waiver: z.unknown(),
  extras: z.unknown().optional(),
  /** The categories the recipient reviewed on the offer page; they must still be the order's entries. */
  categoryIds: z.array(z.string().max(64)).min(1).max(20),
  /** The publication the offer page showed; a republish since (schedule, race, terms) needs a fresh look. */
  reviewedVersion: z.number().int().positive(),
}).strict();

type AcceptRow = OfferRow & { order_id: string; event_id: string; offered_by: string | null; cancelled_at: string | null; accepted_at: string | null };

type PreviousRecord = Record<string, unknown> & {
  rider_json?: { emergencyContact?: unknown };
  corrections?: { reason: string; changes_json: { field: string; before: string; after: string }[] }[];
};

/** The staff audit hides emergency contacts exactly as staff order views do (omitStaffEmergencyContact). */
function redactPrevious(previous: PreviousRecord): PreviousRecord {
  const shown = omitStaffEmergencyContact({
    rider: previous.rider_json ?? {},
    corrections: (previous.corrections ?? []).map((c) => ({ ...c, changes: c.changes_json })),
  });
  return {
    ...previous,
    rider_json: shown.rider,
    corrections: shown.corrections?.map(({ changes, ...c }) => ({ ...c, changes_json: changes })),
  };
}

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
    // As at checkout: nobody new takes a place in a cancelled event, day or race.
    if (entries.length && await cancellationClosed(db, order.event_id, config, entries.map((e) => e.category_id))) {
      reasons.push('The organizer cancelled this race or day. Contact the organizer.');
    }
    // A coupon's per-rider limit counts this order as the buyer's redemption; a new rider would take that over.
    if (order.coupon_id) reasons.push('This registration used a discount code, so it cannot be transferred. Contact the organizer.');
    // Staff linked this order to another as the same rider (bibs, check-in, capacity); a new rider would inherit that.
    if (await db.get('SELECT 1 FROM rider_links WHERE order_id = $1 OR rider_key = $1 LIMIT 1', [order.id])) {
      reasons.push('The organizer linked this registration to another one for the same rider. Contact the organizer.');
    }
    const raceIds = [...new Set(categories.flatMap((c) => (c ? [c.raceId] : [])))];
    if (raceIds.length && await db.get('SELECT 1 FROM start_list_locks WHERE event_id = $1 AND race_id = ANY($2::text[]) LIMIT 1', [order.event_id, raceIds])) {
      reasons.push('A start list for this registration is locked. Contact the organizer.');
    }
    const entryIds = entries.map((e) => e.id);
    // Any withdrawal or category-change request, even a closed one: its history names the rider who asked, which a
    // handover would reattribute to the new rider.
    if (await db.get(`SELECT 1 FROM withdrawal_requests WHERE order_id = $1 LIMIT 1`, [order.id])) {
      reasons.push('This registration has a withdrawal or category-change request on record. Contact the organizer to transfer it.');
    }
    if (entryIds.length && (
      await db.get('SELECT 1 FROM direct_deferral_requests WHERE source_entry_id = ANY($1::text[]) AND declined_at IS NULL AND approved_at IS NULL LIMIT 1', [entryIds]) ||
      await db.get('SELECT 1 FROM credit_deferral_requests WHERE source_entry_id = ANY($1::text[]) AND declined_at IS NULL AND approved_at IS NULL LIMIT 1', [entryIds])
    )) reasons.push('There is an open deferral request. Resolve it first.');
    return reasons;
  }

  const orderRow = (orderId: string) =>
    db.get<OrderRow>(`SELECT id, event_id, status, account_id, coupon_id, junior_profile_id, coalesce(jsonb_typeof(rider_json -> 'guardian') = 'object', false) AS has_guardian FROM orders WHERE id = $1`, [orderId]);

  const view = (offer: OfferRow | null | undefined) =>
    offer ? { id: offer.id, recipientEmail: offer.recipient_email, token: offer.token, offeredAt: offer.offered_at, expiresAt: offer.expires_at } : null;

  /** The offer behind a link, only for the account signed in with the named email; anyone else learns nothing. */
  async function byToken(token: string, account: { email: string }) {
    const row = await db.get<AcceptRow>(`SELECT id, order_id, event_id, offered_by, recipient_email, token, offered_at, expires_at, cancelled_at, accepted_at
      FROM rider_transfers WHERE token = $1`, [token]);
    if (!row || row.recipient_email !== account.email.toLowerCase()) throw new HttpError(404, 'This transfer offer was not found.');
    return row;
  }

  const offerState = (row: AcceptRow, at: string) =>
    row.accepted_at ? 'accepted' : row.cancelled_at ? 'cancelled' : row.expires_at <= at ? 'expired' : 'open';

  return {
    /** What the recipient sees when opening the link: the event and categories they would take over. No rider details. */
    async recipientView(token: string, account: { email: string }) {
      const first = await byToken(token, account);
      const { config, version } = await repo.getPublished(first.event_id);
      // State and categories from one statement. A used, cancelled or expired link shows nothing more about the order,
      // which may since belong to someone else.
      const at = nowIso();
      const snap = (await db.get<AcceptRow & { categories: string[] | null; same_manager: boolean }>(`SELECT t.id, t.order_id, t.event_id, t.offered_by, t.recipient_email, t.token, t.offered_at, t.expires_at, t.cancelled_at, t.accepted_at,
          CASE WHEN t.cancelled_at IS NULL AND t.accepted_at IS NULL AND t.expires_at > $2 AND o.account_id = t.offered_by
            THEN (SELECT array_agg(e.category_id ORDER BY e.id) FROM order_entries e WHERE e.order_id = t.order_id AND e.status = 'confirmed') END AS categories,
          o.account_id IS NOT DISTINCT FROM t.offered_by AS same_manager
        FROM rider_transfers t JOIN orders o ON o.id = t.order_id WHERE t.id = $1`, [first.id, at]));
      if (!snap) throw new HttpError(404, 'This transfer offer was not found.');
      // An offer from someone who no longer manages the order is void, like a cancelled one.
      const status = snap.same_manager || offerState(snap, at) !== 'open' ? offerState(snap, at) : 'cancelled';
      const row = snap;
      const entries = status === 'open' ? (snap.categories ?? []).map((category_id) => ({ category_id })) : [];
      return {
        status,
        eventId: row.event_id,
        eventName: config.event.name,
        expiresAt: row.expires_at,
        categories: entries.map((e) => ({ id: e.category_id, name: config.categories.find((c) => c.id === e.category_id)?.name ?? 'Removed category' })),
        waiverVersion: config.registration.waiverVersion,
        publishedVersion: version,
      };
    },

    /**
     * The recipient takes over the order with their own details and a new waiver. Every category is rechecked for
     * them, under the event lock, with the same blockers as the offer.
     */
    async accept(token: string, account: { id: string; email: string }, input: unknown) {
      return db.transaction(async () => {
        // Authorize first: any other account gets 404 whatever it sends.
        const first = await byToken(token, account);
        await db.lock(eventLock(first.event_id));
        const row = await byToken(token, account);
        const body = acceptBody.parse(input);
        const rider = riderDetailsSchema.parse(body.rider);
        const waiver = waiverAcceptanceSchema.parse(body.waiver);
        const at = nowIso();
        if (row.accepted_at && (await db.get('SELECT 1 FROM rider_transfers WHERE id = $1 AND accepted_by = $2', [row.id, account.id]))) {
          return { orderId: row.order_id, accepted: true }; // a repeated accept answers the same
        }
        const state = offerState(row, at);
        if (state !== 'open') throw new HttpError(409, `This transfer offer is ${state === 'accepted' ? 'already used' : state}. Ask the rider to send a new one.`);
        const order = await orderRow(row.order_id);
        if (!order) throw new HttpError(404, 'This transfer offer was not found.');
        // Only an offer from the account that still manages the order can hand it over.
        if (!row.offered_by || order.account_id !== row.offered_by) throw new HttpError(409, 'This registration changed hands since the offer was made. Ask the rider to send a new one.');
        const reasons = await blockers(order);
        if (reasons.length) throw new HttpError(409, reasons[0], { reasons });

        const { config, version: liveVersion } = await repo.getPublished(row.event_id);
        if (body.reviewedVersion !== liveVersion) throw new HttpError(409, 'The organizer updated this event since you opened the offer. Review it again before accepting.');
        if (waiver.version !== config.registration.waiverVersion) throw new HttpError(409, 'The waiver changed. Read the current version and accept it again.');
        if (await repo.waiverVersionHasOtherText(row.event_id, config)) throw new HttpError(409, 'Transfers are paused: this waiver version was published with more than one text. Ask the organizer.');
        const categoryIds = (await db.all<{ category_id: string }>(`SELECT category_id FROM order_entries WHERE order_id = $1 AND status = 'confirmed'`, [row.order_id])).map((e) => e.category_id);
        // The recipient agrees to exactly the categories they saw; an organizer change since then needs a new look.
        const reviewed = [...new Set(body.categoryIds)].sort();
        if (reviewed.length !== categoryIds.length || [...categoryIds].sort().some((id, i) => id !== reviewed[i])) {
          throw new HttpError(409, 'The races on this registration changed since you opened the offer. Review them again before accepting.');
        }
        const check = checkSelection(config, categoryIds, profileOf(rider), { nowLocal: localNow(config.event.timeZone, clock()) });
        if (!check.ok) throw new HttpError(422, check.problems[0], check.problems);
        // The recipient takes it over as themselves: the rider email is the one they signed in with.
        if (rider.email.trim().toLowerCase() !== account.email.toLowerCase()) throw new HttpError(422, 'Use the email address you signed in with as the rider email.');
        // Stated outright, though riderDetailsSchema already requires a racing age: the recipient must be a known adult.
        if ((rider.racingAge as number | null) === null || mayBeMinor(rider.racingAge) || check.needsGuardian || rider.guardian) throw new HttpError(422, 'A rider who needs a parent or guardian cannot take over a registration here. Contact the organizer.');
        const signatureProblem = checkSignature(rider, waiver, false);
        if (signatureProblem) throw new HttpError(422, signatureProblem);
        const submitted = orderExtrasSchema.parse(body.extras ?? {});
        // Required questions and each category's waiver addendum, as shown, are the recipient's to answer and accept.
        const extraProblems = checkExtras(config, categoryIds, submitted);
        if (extraProblems.length) throw new HttpError(422, extraProblems[0].message, extraProblems);
        // The recipient may not race twice in one category: any live entry they self-registered, or booked by anyone with
        // their email as the rider's. Orders they only manage for someone else (a junior) carry that person's details.
        // A live checkout hold counts too, or paying for it afterwards would leave two places.
        if (await db.get(`SELECT 1 FROM order_entries oe JOIN orders o ON o.id = oe.order_id
            WHERE (o.self_registration_account_id = $1 OR lower(o.rider_json ->> 'email') = $6) AND o.event_id = $2 AND o.id <> $3 AND ${liveEntrySql('$5')} AND oe.category_id = ANY($4::text[]) LIMIT 1`,
          [account.id, row.event_id, row.order_id, categoryIds, at, account.email.toLowerCase()])) {
          throw new HttpError(409, 'You already have an entry in a category on this registration.');
        }

        const before = await db.get<Record<string, unknown>>(`SELECT rider_json, waiver_json, waiver_evidence_json, extras_json, account_id, self_registration_account_id, adult_history_claim_id, check_in_code FROM orders WHERE id = $1`, [row.order_id]);
        const reviews = await db.all(`SELECT id, license_reviewed, license_review_note, license_reviewed_at FROM order_entries WHERE order_id = $1 ORDER BY id`, [row.order_id]);
        // Corrections so far hold the previous rider's details; order views stop showing them, so organizers keep them here.
        // Records an earlier handover already archived belong to that earlier rider and stay with that transfer.
        const archived = (column: string) => `NOT EXISTS (SELECT 1 FROM rider_transfers p WHERE p.order_id = $1 AND p.previous_json -> '${column}' @> jsonb_build_array(jsonb_build_object('id', x.id)))`;
        const corrections = await db.all(`SELECT id, changes_json, cleared_reviews_json, reason, corrected_by, created_at FROM rider_corrections x WHERE order_id = $1 AND ${archived('corrections')} ORDER BY created_at, seq`, [row.order_id]);
        // Category-change and withdrawal reasons so far may name the previous rider too; order views blank them, so keep them here.
        const entryChanges = await db.all(`SELECT id, entry_id, kind, reason, created_at FROM entry_changes x WHERE order_id = $1 AND ${archived('entryChanges')} ORDER BY created_at, seq`, [row.order_id]);
        const evidence: WaiverEvidence = { signerAccountId: account.id, riderRacingAge: rider.racingAge, acceptedAt: at };
        // As at checkout: an adult self-registration joins the rider's history through their one approved claim, if any.
        await db.lock(FAMILY_LOCK);
        const claims = await db.all<{ id: string }>(`SELECT c.id FROM junior_profile_claims c JOIN junior_profiles j ON j.id = c.junior_profile_id
          WHERE c.rider_account_id = $1 AND j.merged_into_id IS NULL LIMIT 2`, [account.id]);
        const historyClaimId = claims.length === 1 ? claims[0].id : null;
        await db.run(`UPDATE orders SET rider_json = $2, waiver_json = $3, waiver_evidence_json = $4, extras_json = $5, account_id = $6,
            self_registration_account_id = $6, adult_history_claim_id = $9, check_in_code = $7, updated_at = $8 WHERE id = $1`,
          [row.order_id, JSON.stringify(rider), JSON.stringify(waiver), JSON.stringify(evidence), JSON.stringify(pruneExtras(config, categoryIds, submitted)), account.id, checkInCode(), at, historyClaimId]);
        // The organizer's license review was of the previous rider.
        await db.run(`UPDATE order_entries SET license_reviewed = false, license_review_note = NULL, license_reviewed_at = NULL WHERE order_id = $1`, [row.order_id]);
        // The order keeps the publication it was sold under (price and refund rules), so the waiver and addenda the
        // recipient accepted are recorded here with their publication.
        const version = liveVersion;
        await db.run(`UPDATE rider_transfers SET accepted_at = $2, accepted_by = $3, previous_json = $4, accepted_version = $5, accepted_terms_json = $6 WHERE id = $1`,
          [row.id, at, account.id, JSON.stringify({ ...before, entries: reviews, corrections, entryChanges }), version,
            // checkExtras matched each accepted addendum to the publication; store the published terms, not the request's copy.
            JSON.stringify({ waiverVersion: waiver.version, addenda: config.categories
              .filter((c) => categoryIds.includes(c.id) && c.addendum)
              .map((c) => ({ categoryId: c.id, title: c.addendum!.title, text: c.addendum!.text })) })]);
        return { orderId: row.order_id, accepted: true };
      });
    },

    /** Organizer audit: every accepted transfer for the event, newest first, with what it replaced. */
    async listAccepted(eventId: string) {
      const rows = await db.all<{ id: string; order_id: string; recipient_email: string; offered_at: string; accepted_at: string; previous_json: unknown; accepted_version: number; accepted_terms_json: unknown }>(
        `SELECT id, order_id, recipient_email, offered_at, accepted_at, previous_json, accepted_version, accepted_terms_json
         FROM rider_transfers WHERE event_id = $1 AND accepted_at IS NOT NULL ORDER BY accepted_at DESC, seq DESC`, [eventId]);
      return rows.map((r) => ({ id: r.id, orderId: r.order_id, recipientEmail: r.recipient_email, offeredAt: r.offered_at, acceptedAt: r.accepted_at,
        previous: redactPrevious(r.previous_json as PreviousRecord), acceptedVersion: r.accepted_version, acceptedTerms: r.accepted_terms_json }));
    },

    /** What the managing rider sees: an open offer, or whether one can be made and why not. */
    async status(orderId: string, accountId: string) {
      const order = await orderRow(orderId);
      if (!order) throw new HttpError(404, 'Order not found.');
      // Read the offer in the same query that checks the caller manages the order now: it may have changed hands since the route's check.
      const offer = await db.get<OfferRow>(`SELECT t.id, t.recipient_email, t.token, t.offered_at, t.expires_at FROM rider_transfers t JOIN orders o ON o.id = t.order_id
        WHERE t.order_id = $1 AND o.account_id = $2 AND t.cancelled_at IS NULL AND t.accepted_at IS NULL AND t.expires_at > $3`, [orderId, accountId, nowIso()]);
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
        // The route checked access before the lock; the order may have been handed over since.
        if (order.account_id !== offeredBy.id) throw new HttpError(404, 'Order not found.');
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
