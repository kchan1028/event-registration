import type { Db } from './db';
import { HttpError } from './repo';

/** Record the return of previously redeemed credit. The original credit controls expiry. */
export async function restoreDemoCredit(db: Db, input: {
  creditId: string;
  entryId: string;
  requestId: string;
  cents: number;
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
      INSERT INTO rider_credit_restorations (credit_id, entry_id, request_id, restored_cents, restored_at)
      VALUES ($1, $2, $3, $4, $5)
    `, [input.creditId, input.entryId, input.requestId, input.cents, now.toISOString()]);
    return { restoredCents: input.cents, reused: false };
  });
}
