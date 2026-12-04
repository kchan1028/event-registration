import { z } from 'zod';
import { refundPolicyEntitlement } from '../shared/refundPolicy';
import { todayIn, type Quote } from '../shared/pricing';
import type { Db } from './db';
import { paidLine } from './orders';
import { eventLock, HttpError, type Repo } from './repo';

/** Record the return of previously redeemed credit. The original credit controls expiry. */
export async function restoreDemoCredit(db: Db, input: {
  creditId: string;
  entryId: string;
  requestId: string;
  cents: number;
  actorAccountId: string;
}, now: Date) {
  if (!Number.isInteger(input.cents) || input.cents <= 0) throw new HttpError(422, 'Enter a positive credit amount in cents.');
  return db.transaction(async () => {
    await db.lock(`credit:${input.creditId}`);
    const previous = await db.get<{ entry_id: string; restored_cents: number }>(`
      SELECT entry_id, restored_cents FROM rider_credit_restorations
      WHERE credit_id = $1 AND request_id = $2
    `, [input.creditId, input.requestId]);
    if (previous) {
      if (previous.entry_id !== input.entryId || previous.restored_cents !== input.cents) {
        throw new HttpError(409, 'This restoration request ID was used with different details.');
      }
      return { restoredCents: previous.restored_cents, reused: true };
    }
    const redeemed = await db.get<{ reserved_cents: number; restored_cents: string }>(`
      SELECT r.reserved_cents, COALESCE(SUM(s.restored_cents), 0)::text AS restored_cents
      FROM rider_credit_reservations r
      LEFT JOIN rider_credit_restorations s ON s.credit_id = r.credit_id AND s.entry_id = r.entry_id
      WHERE r.credit_id = $1 AND r.entry_id = $2 AND r.redeemed_at <= $3
      GROUP BY r.reserved_cents
    `, [input.creditId, input.entryId, now.toISOString()]);
    if (!redeemed || input.cents > redeemed.reserved_cents - Number(redeemed.restored_cents)) {
      throw new HttpError(422, 'The restoration exceeds the credit redeemed for this entry.');
    }
    await db.run(`
      INSERT INTO rider_credit_restorations (credit_id, entry_id, request_id, restored_cents, restored_at, restored_by_account_id)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [input.creditId, input.entryId, input.requestId, input.cents, now.toISOString(), input.actorAccountId]);
    return { restoredCents: input.cents, reused: false };
  });
}

const returnBody = z.object({ entryId: z.string().min(1).max(64), requestId: z.string().trim().min(1).max(120) }).strict();

export async function returnDemoEntryCredit(db: Db, repo: Repo, eventId: string, actorAccountId: string, raw: unknown, now: Date) {
  const { entryId, requestId } = returnBody.parse(raw);
  return db.transaction(async () => {
    await db.lock(eventLock(eventId));
    const entry = await db.get<{
      credit_id: string; reserved_cents: number; category_id: string; original_category_id: string | null;
      published_version: number; quote_json: Quote; withdrawn_at: string;
    }>(`
      SELECT r.credit_id, r.reserved_cents, e.category_id, e.original_category_id, o.published_version, o.quote_json, e.withdrawn_at
      FROM rider_credit_reservations r
      JOIN order_entries e ON e.id = r.entry_id
      JOIN orders o ON o.id = e.order_id
      WHERE e.id = $1 AND e.event_id = $2 AND e.status = 'withdrawn'
        AND o.status = 'confirmed' AND r.redeemed_at IS NOT NULL
    `, [entryId, eventId]);
    if (!entry) throw new HttpError(404, 'No withdrawn credit-funded entry was found for this event.');
    const accepted = paidLine(entry.quote_json, entry);
    if (!accepted || entry.reserved_cents !== accepted.totalCents) {
      throw new HttpError(422, 'This return is available only when credit paid the entire entry.');
    }
    const prior = await db.get<{ restored_cents: number }>('SELECT restored_cents FROM rider_credit_restorations WHERE credit_id = $1 AND request_id = $2', [entry.credit_id, requestId]);
    if (!prior) {
      const config = await repo.getVersion(eventId, entry.published_version);
      const firstDay = config.days.map((day) => day.date).sort()[0];
      const entitlement = refundPolicyEntitlement(
        // Judge the accepted policy on the day the rider withdrew, not the day finance processes the return.
        config.registration.refundRules, firstDay, todayIn(config.event.timeZone, new Date(entry.withdrawn_at)), accepted.totalCents, 'withdrawal',
      );
      if (entitlement?.returnAs !== 'credit' || entitlement.amountCents !== accepted.totalCents) {
        throw new HttpError(422, 'The accepted refund policy does not provide a full credit return for this withdrawal.');
      }
    }
    // Return what is still unrestored on this entry; a retry repeats its original amount so the replay matches.
    const restored = await db.get<{ cents: string }>(
      'SELECT COALESCE(SUM(restored_cents), 0)::text AS cents FROM rider_credit_restorations WHERE credit_id = $1 AND entry_id = $2',
      [entry.credit_id, entryId]);
    const cents = prior ? prior.restored_cents : accepted.totalCents - Number(restored?.cents ?? 0);
    if (cents <= 0) throw new HttpError(409, 'The credit for this entry has already been returned.');
    return restoreDemoCredit(db, { creditId: entry.credit_id, entryId, requestId, cents, actorAccountId }, now);
  });
}
