import { z } from 'zod';
import { proportionalEntryRefund } from '../shared/creditAllocation';
import { newId } from '../shared/factory';
import { todayIn, type Quote } from '../shared/pricing';
import { refundPolicyEntitlement } from '../shared/refundPolicy';
import { ACTIVE_REFUND_STATUSES } from '../shared/refunds';
import { restoreDemoCredit } from './creditRestoration';
import type { Db } from './db';
import { paidLine } from './orders';
import { eventLock, HttpError, type Repo } from './repo';

const refundBody = z.object({
  entryId: z.string().min(1).max(64),
  requestId: z.string().trim().min(1).max(120),
  amountCents: z.number().int().positive().max(1_000_000),
  reason: z.string().trim().min(1).max(500),
}).strict();

type FundedEntry = {
  order_id: string;
  category_id: string;
  original_category_id: string | null;
  published_version: number;
  quote_json: Quote;
  credit_id: string;
  reserved_cents: number;
  withdrawn_at: string;
};

export async function refundMixedDemoEntry(db: Db, repo: Repo, eventId: string, actor: string, raw: unknown, now: Date) {
  const input = refundBody.parse(raw);
  return db.transaction(async () => {
    await db.lock(eventLock(eventId));
    const entry = await db.get<FundedEntry>(`
      SELECT e.order_id, e.category_id, e.original_category_id, o.published_version, o.quote_json,
             r.credit_id, r.reserved_cents, e.withdrawn_at
      FROM rider_credit_reservations r
      JOIN order_entries e ON e.id = r.entry_id
      JOIN orders o ON o.id = e.order_id
      WHERE e.id = $1 AND e.event_id = $2 AND e.status = 'withdrawn' AND o.status = 'confirmed'
        AND r.redeemed_at IS NOT NULL
    `, [input.entryId, eventId]);
    if (!entry) throw new HttpError(404, 'No withdrawn credit-funded entry was found for this event.');
    const line = paidLine(entry.quote_json, entry);
    if (!line || entry.reserved_cents >= line.totalCents) throw new HttpError(422, 'This return requires an entry paid with both cash and credit.');
    await db.lock(`refunds:${entry.order_id}`);
    await db.lock(`credit:${entry.credit_id}`);
    const previous = await db.get<{ entry_id: string; cash_cents: number; credit_cents: number; reason: string }>(`
      SELECT entry_id, cash_cents, credit_cents, reason FROM demo_credit_refunds
      WHERE credit_id = $1 AND request_id = $2
    `, [entry.credit_id, input.requestId]);
    if (previous) {
      if (previous.entry_id !== input.entryId || previous.cash_cents + previous.credit_cents !== input.amountCents || previous.reason !== input.reason) {
        throw new HttpError(409, 'This return request ID was used with different details.');
      }
      return { cashCents: previous.cash_cents, creditCents: previous.credit_cents, reused: true };
    }

    const config = await repo.getVersion(eventId, entry.published_version);
    const entitlement = refundPolicyEntitlement(
      config.registration.refundRules, config.days.map((day) => day.date).sort()[0],
      // Judge the accepted policy on the day the rider withdrew, not the day finance processes the return.
      todayIn(config.event.timeZone, new Date(entry.withdrawn_at)), line.totalCents, 'withdrawal',
    );
    if (entitlement?.returnAs !== 'cash') throw new HttpError(422, 'The accepted withdrawal policy does not authorize a return to the original payment sources.');
    const returned = await db.get<{ prior_cash: string; prior_credit: string }>(`
      SELECT COALESCE(SUM(cash_cents), 0)::text AS prior_cash, COALESCE(SUM(credit_cents), 0)::text AS prior_credit
      FROM demo_credit_refunds WHERE entry_id = $1
    `, [input.entryId]);
    const priorCashCents = Number(returned?.prior_cash ?? 0);
    const priorCreditCents = Number(returned?.prior_credit ?? 0);
    const recorded = await db.get<{ cash: string; credit: string; unallocated: boolean }>(`
      SELECT
        COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE entry_id = $1 AND status = ANY($3)), 0)::text AS cash,
        COALESCE((SELECT SUM(restored_cents) FROM rider_credit_restorations WHERE entry_id = $1), 0)::text AS credit,
        EXISTS (SELECT 1 FROM refunds WHERE order_id = $2 AND entry_id IS NULL AND status = ANY($3)) AS unallocated
    `, [input.entryId, entry.order_id, ACTIVE_REFUND_STATUSES]);
    if (recorded?.unallocated || Number(recorded?.cash ?? 0) !== priorCashCents || Number(recorded?.credit ?? 0) !== priorCreditCents) {
      throw new HttpError(409, 'Reconcile earlier returns before processing a split refund.');
    }
    if (priorCashCents + priorCreditCents + input.amountCents > entitlement.amountCents) {
      throw new HttpError(422, 'The requested refund exceeds the remaining accepted amount.');
    }
    const split = proportionalEntryRefund({
      entryCents: line.totalCents, originalCreditCents: entry.reserved_cents, priorCashCents, priorCreditCents, amountCents: input.amountCents,
    });
    if (split.cashCents < 0 || split.creditCents < 0 || priorCashCents + split.cashCents > line.totalCents - entry.reserved_cents
      || priorCreditCents + split.creditCents > entry.reserved_cents) throw new HttpError(409, 'The stored funding allocation needs reconciliation.');

    const paid = await db.get(`
      SELECT 1 FROM payment_attempts p
      JOIN orders o ON o.id = p.order_id
      WHERE p.order_id = $1 AND p.provider = 'simulated' AND p.provider_ref IS NULL AND p.outcome = 'success' AND p.result_status = 'confirmed'
        AND p.amount_cents = o.total_cents - (
          SELECT COALESCE(SUM(r.reserved_cents), 0)
          FROM rider_credit_reservations r
          JOIN order_entries e ON e.id = r.entry_id
          WHERE e.order_id = o.id AND r.redeemed_at IS NOT NULL
        )
      LIMIT 1
    `, [entry.order_id]);
    if (!paid) throw new HttpError(409, 'No confirmed simulated payment was found for this order.');
    const cashId = split.cashCents > 0 ? newId('ref') : null;
    const restorationId = split.creditCents > 0 ? newId('restore') : null;
    const at = now.toISOString();
    if (cashId) await db.run(`
      INSERT INTO refunds (id, order_id, entry_id, provider, amount_cents, reason, status, requested_by, created_at, updated_at, request_json)
      VALUES ($1, $2, $3, 'simulated', $4, $5, 'succeeded', $6, $7, $7, $8)
    `, [cashId, entry.order_id, input.entryId, split.cashCents, input.reason, actor, at, JSON.stringify({ kind: 'demo_mixed_return' })]);
    if (restorationId) await restoreDemoCredit(db, {
      creditId: entry.credit_id, entryId: input.entryId, requestId: restorationId, cents: split.creditCents, actorAccountId: actor,
    }, now);
    await db.run(`
      INSERT INTO demo_credit_refunds (credit_id, entry_id, request_id, issued_by_account_id, requested_at, reason,
        cash_cents, credit_cents, cash_refund_id, credit_restoration_request_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `, [entry.credit_id, input.entryId, input.requestId, actor, at, input.reason, split.cashCents, split.creditCents, cashId, restorationId]);
    return { ...split, reused: false };
  });
}
