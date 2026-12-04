import { allocateCredit } from '../shared/creditAllocation';
import type { Quote } from '../shared/pricing';
import type { Db } from './db';
import { eventLock, HttpError } from './repo';

type HeldOrder = {
  organization_id: string;
  self_registration_account_id: string | null;
  status: string;
  hold_expires_at: string;
  quote_json: Quote;
};

type Credit = { issued_cents: number; expires_at: string };

export async function reserveDemoCredit(db: Db, eventId: string, orderId: string, creditId: string, now: Date) {
  const timestamp = now.toISOString();
  return db.transaction(async () => {
    await db.lock(eventLock(eventId));
    await db.lock(`credit:${creditId}`);
    const order = await db.get<HeldOrder>(`
      SELECT e.organization_id, o.self_registration_account_id, o.status, o.hold_expires_at, o.quote_json
      FROM orders o
      JOIN events e ON e.id = o.event_id
      JOIN event_versions v ON v.event_id = o.event_id AND v.version = o.published_version
      WHERE o.id = $1 AND o.event_id = $2 AND v.config_json -> 'event' ->> 'isDemo' = 'true'
    `, [orderId, eventId]);
    if (!order || order.status !== 'held' || order.hold_expires_at <= timestamp) throw new HttpError(409, 'This order has no active demo hold.');
    const credit = await db.get<Credit>(`
      SELECT issued_cents, expires_at FROM rider_credits
      WHERE id = $1 AND organization_id = $2 AND rider_account_id = $3 AND restrictions_json = '{}'::jsonb
    `, [creditId, order.organization_id, order.self_registration_account_id]);
    if (!credit) throw new HttpError(404, 'Credit is unavailable for this order.');
    if (credit.expires_at <= timestamp) throw new HttpError(422, 'This credit has expired.');

    const existing = await db.all<{ credit_id: string; reserved_cents: number; expires_at: string; released_at: string | null }>(`
      SELECT r.credit_id, r.reserved_cents, r.expires_at, r.released_at
      FROM rider_credit_reservations r JOIN order_entries e ON e.id = r.entry_id
      WHERE e.order_id = $1
    `, [orderId]);
    if (existing.length) {
      if (existing.some((row) => row.credit_id !== creditId || row.released_at !== null || row.expires_at <= timestamp)) {
        throw new HttpError(409, 'This order already has a different or inactive credit reservation.');
      }
      const creditCents = existing.reduce((sum, row) => sum + row.reserved_cents, 0);
      return { creditCents, cashCents: order.quote_json.totalCents - creditCents };
    }

    const reserved = await db.get<{ cents: string }>(`
      SELECT (
        COALESCE((SELECT SUM(reserved_cents) FROM rider_credit_reservations
          WHERE credit_id = $1 AND released_at IS NULL AND (redeemed_at IS NOT NULL OR expires_at > $2)), 0)
        - COALESCE((SELECT SUM(restored_cents) FROM rider_credit_restorations WHERE credit_id = $1), 0)
      )::text AS cents
    `, [creditId, timestamp]);
    const entries = await db.all<{ id: string; category_id: string }>(`
      SELECT id, category_id FROM order_entries WHERE order_id = $1 AND status = 'held'
    `, [orderId]);
    const entryByCategory = new Map(entries.map((entry) => [entry.category_id, entry.id]));
    const available = credit.issued_cents - Number(reserved?.cents ?? 0);
    const allocation = allocateCredit(order.quote_json, available, new Set(entryByCategory.keys()));
    if (!allocation.creditCents) throw new HttpError(422, 'There is no eligible credit to reserve.');
    const expiresAt = credit.expires_at < order.hold_expires_at ? credit.expires_at : order.hold_expires_at;
    for (const line of allocation.lines) {
      await db.run(`
        INSERT INTO rider_credit_reservations (credit_id, entry_id, reserved_cents, reserved_at, expires_at)
        VALUES ($1, $2, $3, $4, $5)
      `, [creditId, entryByCategory.get(line.categoryId)!, line.creditCents, timestamp, expiresAt]);
    }
    return { creditCents: allocation.creditCents, cashCents: allocation.cashCents };
  });
}

export async function hasOrderCredit(db: Db, orderId: string, redeemedOnly = false): Promise<boolean> {
  return Boolean(await db.get(`
    SELECT 1 FROM rider_credit_reservations r
    JOIN order_entries e ON e.id = r.entry_id
    WHERE e.order_id = $1 AND (NOT $2::boolean OR r.redeemed_at IS NOT NULL)
    LIMIT 1
  `, [orderId, redeemedOnly]));
}

/** Call inside the transaction that confirms or cancels the order. */
export async function settleDemoCredit(db: Db, eventId: string, orderId: string, action: 'redeem' | 'release', clock: () => Date) {
  return db.transaction(async () => {
    await db.lock(eventLock(eventId));
    const order = await db.get<{ status: string }>('SELECT status FROM orders WHERE id = $1 AND event_id = $2', [orderId, eventId]);
    if (!order) throw new HttpError(404, 'Order not found.');
    // Release only once the order can never be confirmed. A failed or expired hold can still be paid and confirmed,
    // and its reservation already stops counting against the balance when the hold time passes.
    if (action === 'redeem' ? order.status !== 'confirmed' : order.status !== 'cancelled') {
      throw new HttpError(409, 'This order cannot settle a credit reservation in its current state.');
    }
    const credits = await db.all<{ credit_id: string }>(`
      SELECT DISTINCT r.credit_id
      FROM rider_credit_reservations r
      JOIN order_entries e ON e.id = r.entry_id
      WHERE e.order_id = $1
      ORDER BY r.credit_id
    `, [orderId]);
    for (const { credit_id: creditId } of credits) await db.lock(`credit:${creditId}`);
    // Read the time only after the credit locks, so a stalled redemption cannot use a reservation that has since expired.
    const timestamp = clock().toISOString();
    const rows = await db.all<{ reserved_cents: number; expires_at: string; redeemed_at: string | null; released_at: string | null }>(`
      SELECT r.reserved_cents, r.expires_at, r.redeemed_at, r.released_at
      FROM rider_credit_reservations r
      JOIN order_entries e ON e.id = r.entry_id
      WHERE e.order_id = $1
    `, [orderId]);
    if (action === 'redeem') {
      if (rows.some((row) => row.released_at !== null || (row.redeemed_at === null && row.expires_at <= timestamp))) {
        throw new HttpError(409, 'The credit reservation is no longer active.');
      }
      await db.run(`
        UPDATE rider_credit_reservations r SET redeemed_at = $2
        FROM order_entries e WHERE e.id = r.entry_id AND e.order_id = $1 AND r.redeemed_at IS NULL
      `, [orderId, timestamp]);
    } else {
      if (rows.some((row) => row.redeemed_at !== null)) throw new HttpError(409, 'Redeemed credit requires restoration.');
      await db.run(`
        UPDATE rider_credit_reservations r SET released_at = $2
        FROM order_entries e WHERE e.id = r.entry_id AND e.order_id = $1 AND r.released_at IS NULL
      `, [orderId, timestamp]);
    }
    return rows.reduce((sum, row) => sum + row.reserved_cents, 0);
  });
}
