import { newId } from '../shared/factory';
import type { Quote } from '../shared/pricing';
import type { Db } from './db';
import { eventLock, HttpError } from './repo';

/**
 * Omnium (overall) nominations and the organizer's review of them (product.md "Omnium and stage-race setup"). A rider
 * who buys a package with a podium nomination is nominated, never automatically admitted: an owner or registration
 * manager accepts or declines each nomination with a reason. The review is its own record, separate from payment and
 * race readiness, and is never changed by a later entry change; instead the list says when a nominated race entry is
 * no longer active, so the organizer can look again. No points or results are calculated.
 */
export type NominationDecision = 'accepted' | 'declined';

export interface NominationReview {
  decision: NominationDecision;
  reason: string;
  reviewedBy: string;
  reviewedAt: string;
}

export interface OmniumNomination {
  orderId: string;
  orderNumber: string;
  riderName: string;
  code: string;
  label: string;
  /** Every nominated race entry is still held or confirmed. */
  entriesActive: boolean;
  /** No review yet, or a nominated entry changed after the latest review, so an organizer should review it. */
  needsReview: boolean;
  /** The current review, or null while it awaits one. */
  review: NominationReview | null;
  /** Every review, oldest first. */
  history: NominationReview[];
}

interface ListedOrder {
  id: string;
  orderNumber: string;
  status: string;
  rider: { firstName: string; lastName: string };
  quote: Quote;
  entries: { categoryId: string; status: string }[];
}

type ReviewRow = { order_id: string; decision: NominationDecision; reason: string; email: string; reviewed_at: string };

export function createOmniumNominations(db: Db, clock: () => Date) {
  return {
    /** Confirmed orders whose package carries a nomination, with their reviews. */
    async list(eventId: string, orders: ListedOrder[]): Promise<OmniumNomination[]> {
      const nominated = orders.filter((o) => o.status === 'confirmed' && o.quote.bundle?.omnium);
      if (nominated.length === 0) return [];
      const rows = await db.all<ReviewRow>(
        `SELECT r.order_id, r.decision, r.reason, a.email, r.reviewed_at FROM omnium_nomination_reviews r
         JOIN accounts a ON a.id = r.reviewed_by JOIN orders o ON o.id = r.order_id
         WHERE o.event_id = $1 ORDER BY r.seq`,
        [eventId],
      );
      // Withdrawals and transfers, to tell a review made before a change to a nominated entry from one made after it.
      const changes = await db.all<{ order_id: string; from_category_id: string; created_at: string }>(
        `SELECT order_id, from_category_id, created_at FROM entry_changes WHERE event_id = $1`, [eventId],
      );
      return nominated.map((o) => {
        const omnium = o.quote.bundle!.omnium!;
        const history = rows.filter((r) => r.order_id === o.id).map((r) => ({ decision: r.decision, reason: r.reason, reviewedBy: r.email, reviewedAt: r.reviewed_at }));
        const active = (categoryId: string) => o.entries.some((e) => e.categoryId === categoryId && (e.status === 'confirmed' || e.status === 'held'));
        const entriesActive = omnium.categoryIds.every(active);
        const latest = history.at(-1) ?? null;
        // Only changes to the nominated entries count; an unrelated entry on the same order does not reopen the review.
        const nominatedChanges = changes.filter((c) => c.order_id === o.id && omnium.categoryIds.includes(c.from_category_id)).map((c) => new Date(c.created_at).getTime());
        const lastChange = nominatedChanges.length ? Math.max(...nominatedChanges) : undefined;
        return {
          orderId: o.id,
          orderNumber: o.orderNumber,
          riderName: `${o.rider.firstName} ${o.rider.lastName}`.trim(),
          code: omnium.code,
          label: omnium.label,
          entriesActive,
          // A change at the same instant as the latest review counts as after it, so a tie asks for another look.
          needsReview: !latest || (!entriesActive && lastChange !== undefined && lastChange >= new Date(latest.reviewedAt).getTime()),
          review: latest,
          history,
        };
      });
    },

    /**
     * Records a review of one order's nomination. `authorize` rechecks the organizer's role under the event lock, and
     * `nominations` is the same list the screen shows, read under that lock, so only a nomination it lists can be reviewed.
     */
    async review(eventId: string, orderId: string, decision: NominationDecision, reason: string, accountId: string, authorize: () => Promise<unknown>, nominations: () => Promise<OmniumNomination[]>) {
      await db.transaction(async () => {
        await db.lock(eventLock(eventId));
        await authorize();
        const order = await db.get<{ id: string }>(`SELECT id FROM orders WHERE id = $1 AND event_id = $2`, [orderId, eventId]);
        if (!order) throw new HttpError(404, 'Order not found.');
        if (!(await nominations()).some((n) => n.orderId === orderId)) throw new HttpError(409, 'This order has no omnium nomination that can be reviewed: it needs a paid, live order bought with a nominating package.');
        await db.run(
          `INSERT INTO omnium_nomination_reviews (id, order_id, decision, reason, reviewed_by, reviewed_at) VALUES ($1, $2, $3, $4, $5, $6)`,
          [newId('nomrev'), orderId, decision, reason, accountId, clock().toISOString()],
        );
      });
    },
  };
}
