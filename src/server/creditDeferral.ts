import { z } from 'zod';
import { newId } from '../shared/factory';
import type { Quote } from '../shared/pricing';
import { hasOrderCredit } from './creditReservations';
import type { Db } from './db';
import { orderHasApprovedDeferral } from './deferralSettlement';
import { paidLine, type Orders } from './orders';
import { eventLock, HttpError } from './repo';
import { orderWasTransferred } from './riderTransfers';
import { simulatedPaymentEvidence } from './simulatedPaymentEvidence';

/**
 * Credit-based deferral (project-owner decision, December 4, 2026): when no later place suits the rider, staff can
 * withdraw a confirmed, cash-paid fictional entry and issue the rider credit for its full accepted entry charge. The
 * credit can be spent at the same organization's events, expires 12 months after approval, and reserves no place.
 * The rider must tick an explicit acknowledgement; staff approval is required.
 */
export const CREDIT_DEFERRAL_MONTHS = 12;

/** Twelve calendar months later, clamped to the month's last day (February 29 becomes February 28). */
export function creditDeferralExpiry(from: Date): Date {
  const target = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + CREDIT_DEFERRAL_MONTHS, 1,
    from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  return target;
}

const requestBody = z.object({
  expectedEntryCents: z.number().int().positive(),
  acknowledgeCreditOnly: z.literal(true, { message: 'Confirm that the credit reserves no place in a later event.' }),
}).strict();

type SourceRow = {
  event_id: string; order_id: string; total_cents: number; category_id: string; original_category_id: string | null;
  quote_json: Quote; entry_status: string; order_status: string;
};

async function sourceEntry(db: Db, entryId: string, accountId?: string) {
  return db.get<SourceRow>(`
    SELECT e.event_id, o.id AS order_id, o.total_cents, e.category_id, e.original_category_id, o.quote_json,
      e.status AS entry_status, o.status AS order_status
    FROM order_entries e JOIN orders o ON o.id = e.order_id JOIN accounts a ON a.id = o.self_registration_account_id
    WHERE e.id = $1 AND lower(a.email) LIKE '%.test' AND ($2::text IS NULL OR (o.account_id = $2 AND o.self_registration_account_id = $2))
  `, [entryId, accountId ?? null]);
}

/** Reasons the entry cannot be deferred as credit right now. Approval enforces the same list. */
async function blockers(db: Db, entryId: string, source: SourceRow): Promise<string[]> {
  const reasons: string[] = [];
  if (source.order_status !== 'confirmed' || source.entry_status !== 'confirmed') reasons.push('Only a paid, active entry can be deferred.');
  // A package component needs a review of the remaining entries and overall participation first, which this flow does not do.
  if (source.quote_json.bundle) reasons.push('Entries bought as part of a package need staff review before deferral. Only standalone entries can be deferred as credit.');
  if (await hasOrderCredit(db, source.order_id) || await orderHasApprovedDeferral(db, source.order_id)) {
    reasons.push('This purchase used credit or a deferral. Settle it through that workflow instead.');
  }
  const evidence = await simulatedPaymentEvidence(db, source.order_id, source.total_cents);
  if (!evidence.recordedTotal || evidence.providerEvidence || evidence.hasRefundHistory) reasons.push('Reconcile the original payment first.');
  if (await db.get('SELECT 1 FROM rider_credits WHERE source_entry_id = $1', [entryId])) reasons.push('Credit was already issued for this entry.');
  // Money stays with whoever paid: a registration handed to another rider is never turned into their credit.
  if (await orderWasTransferred(db, source.order_id)) reasons.push('This registration was transferred from another rider, so it cannot be deferred as credit.');
  // Check-ins are per order and race day; only a check-in on this entry's own day blocks it.
  const dayId = paidLine(source.quote_json, source)?.dayId;
  if (dayId && await db.get('SELECT 1 FROM check_ins WHERE order_id = $1 AND day_id = $2 LIMIT 1', [source.order_id, dayId])) {
    reasons.push('The entry has already been checked in.');
  }
  if (await db.get(`SELECT 1 FROM withdrawal_requests WHERE entry_id = $1 AND status = 'open'`, [entryId])) {
    reasons.push('The rider has an open withdrawal or transfer request for this entry. Resolve it first.');
  }
  if (await db.get('SELECT 1 FROM direct_deferral_requests WHERE source_entry_id = $1 AND declined_at IS NULL', [entryId])) {
    reasons.push('The rider has a direct deferral request for this entry.');
  }
  return reasons;
}

/** Whether this entry can be deferred as credit now, and the credit it would carry. Request and status share it. */
async function eligibility(db: Db, entryId: string, source: SourceRow): Promise<{ charge: number; reasons: string[] }> {
  const enabled = await db.get<{ on: boolean }>(`
    SELECT (v.config_json -> 'registration' ->> 'directDeferralsEnabled')::boolean AS on
    FROM orders o JOIN event_versions v ON v.event_id = o.event_id AND v.version = o.published_version
    WHERE o.id = $1 AND v.config_json -> 'event' ->> 'isDemo' = 'true'
  `, [source.order_id]);
  const charge = paidLine(source.quote_json, source)?.totalCents ?? 0;
  const reasons: string[] = [];
  if (!enabled?.on) reasons.push('This purchase did not allow deferral.');
  if (charge <= 0) reasons.push('This entry has no paid amount to defer.');
  reasons.push(...await blockers(db, entryId, source));
  return { charge, reasons };
}

export async function requestCreditDeferral(db: Db, accountId: string, entryId: string, raw: unknown, now: Date) {
  const input = requestBody.parse(raw);
  return db.transaction(async () => {
    const found = await sourceEntry(db, entryId, accountId);
    if (!found) throw new HttpError(404, 'Entry not found.');
    await db.lock(eventLock(found.event_id));
    // The order may have changed hands (a transfer) while this request waited for the lock.
    const source = await sourceEntry(db, entryId, accountId);
    if (!source) throw new HttpError(404, 'Entry not found.');
    const { charge, reasons } = await eligibility(db, entryId, source);
    if (reasons.length) throw new HttpError(409, reasons[0]);
    if (charge !== input.expectedEntryCents) throw new HttpError(409, 'The entry amount changed. Review it before requesting credit.');
    const id = newId('creditdefer');
    const at = now.toISOString();
    const inserted = await db.run(`
      INSERT INTO credit_deferral_requests (id, source_event_id, source_entry_id, requested_by, entry_cents, acknowledged_at, requested_at)
      VALUES ($1, $2, $3, $4, $5, $6, $6) ON CONFLICT (source_entry_id) DO NOTHING
    `, [id, source.event_id, entryId, accountId, charge, at]);
    if (!inserted) throw new HttpError(409, 'A credit deferral request already exists for this entry.');
    return { id, status: 'requested' as const, entryCents: charge };
  });
}

export async function riderCreditDeferral(db: Db, accountId: string, entryId: string) {
  const row = await db.get<{ id: string; requested_at: string; declined_at: string | null; approved_at: string | null; credit_id: string | null; expires_at: string | null; entry_cents: number }>(`
    SELECT d.id, d.requested_at, d.declined_at, d.approved_at, d.credit_id, c.expires_at, d.entry_cents
    FROM credit_deferral_requests d LEFT JOIN rider_credits c ON c.id = d.credit_id
    WHERE d.source_entry_id = $1 AND d.requested_by = $2
  `, [entryId, accountId]);
  if (!row) {
    // No request yet: say whether one can be made, so the receipt offers the action only when submission would succeed.
    const source = await sourceEntry(db, entryId, accountId);
    if (!source) throw new HttpError(404, 'Entry not found.');
    const { charge, reasons } = await eligibility(db, entryId, source);
    return { status: 'none' as const, eligible: reasons.length === 0, entryCents: charge, reason: reasons[0] ?? null };
  }
  return {
    id: row.id, status: row.approved_at ? 'approved' : row.declined_at ? 'declined' : 'requested',
    entryCents: row.entry_cents, requestedAt: row.requested_at, decisionAt: row.approved_at ?? row.declined_at,
    creditId: row.credit_id, creditExpiresAt: row.expires_at,
  };
}

export async function listCreditDeferrals(db: Db, eventId: string) {
  return db.all(`
    SELECT id, source_entry_id AS "sourceEntryId", entry_cents AS "entryCents", requested_at AS "requestedAt"
    FROM credit_deferral_requests WHERE source_event_id = $1 AND declined_at IS NULL AND approved_at IS NULL ORDER BY requested_at, id
  `, [eventId]);
}

export async function approveCreditDeferral(db: Db, orders: Orders, eventId: string, requestId: string, staffId: string,
  clock: () => Date, authorize: () => Promise<unknown>) {
  return db.transaction(async () => {
    await db.lock(eventLock(eventId));
    await authorize();
    const request = await db.get<{ source_entry_id: string; requested_by: string; entry_cents: number; declined_at: string | null; credit_id: string | null }>(
      'SELECT source_entry_id, requested_by, entry_cents, declined_at, credit_id FROM credit_deferral_requests WHERE id = $1 AND source_event_id = $2',
      [requestId, eventId]);
    if (!request) throw new HttpError(404, 'Credit deferral request not found.');
    if (request.declined_at) throw new HttpError(409, 'This request was already declined.');
    if (request.credit_id) {
      const credit = (await db.get<{ issued_cents: number; expires_at: string }>('SELECT issued_cents, expires_at FROM rider_credits WHERE id = $1', [request.credit_id]))!;
      return { id: requestId, status: 'approved' as const, creditId: request.credit_id, issuedCents: credit.issued_cents, expiresAt: credit.expires_at };
    }
    const source = await sourceEntry(db, request.source_entry_id);
    if (!source) throw new HttpError(409, 'The original entry is no longer available.');
    await db.lock(`refunds:${source.order_id}`);
    const reasons = await blockers(db, request.source_entry_id, source);
    if (reasons.length) throw new HttpError(409, reasons[0]);
    if ((paidLine(source.quote_json, source)?.totalCents ?? 0) !== request.entry_cents) throw new HttpError(409, 'The entry amount changed. Review the request again.');
    const organization = (await db.get<{ organization_id: string }>('SELECT organization_id FROM events WHERE id = $1', [eventId]))!;
    const now = clock();
    const expires = creditDeferralExpiry(now);
    const creditId = newId('credit');
    await db.run(`
      INSERT INTO rider_credits (id, organization_id, rider_account_id, issued_by_account_id, issue_request_id,
        source_order_id, source_entry_id, issued_cents, currency, issued_at, expires_at, reason, policy_version)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'USD', $9, $10, 'Credit-based deferral', 'local-entry-only-v1')
    `, [creditId, organization.organization_id, request.requested_by, staffId, `credit-deferral-${requestId}`,
      source.order_id, request.source_entry_id, request.entry_cents, now.toISOString(), expires.toISOString()]);
    await orders.withdrawEntry(request.source_entry_id, 'Credit-based deferral');
    await db.run('UPDATE credit_deferral_requests SET approved_by = $3, approved_at = $4, credit_id = $5 WHERE id = $1 AND source_event_id = $2',
      [requestId, eventId, staffId, now.toISOString(), creditId]);
    return { id: requestId, status: 'approved' as const, creditId, issuedCents: request.entry_cents, expiresAt: expires.toISOString() };
  });
}

export async function declineCreditDeferral(db: Db, eventId: string, requestId: string, staffId: string, reason: string, time: string,
  authorize: () => Promise<unknown>) {
  return db.transaction(async () => {
    await db.lock(eventLock(eventId));
    await authorize();
    const request = await db.get<{ declined_by: string | null; decline_reason: string | null; approved_at: string | null }>(
      'SELECT declined_by, decline_reason, approved_at FROM credit_deferral_requests WHERE id = $1 AND source_event_id = $2', [requestId, eventId]);
    if (!request) throw new HttpError(404, 'Credit deferral request not found.');
    if (request.approved_at) throw new HttpError(409, 'This request was already approved.');
    if (request.declined_by) {
      if (request.declined_by !== staffId || request.decline_reason !== reason) throw new HttpError(409, 'This request has already been declined.');
    } else {
      await db.run('UPDATE credit_deferral_requests SET declined_by = $3, declined_at = $4, decline_reason = $5 WHERE id = $1 AND source_event_id = $2',
        [requestId, eventId, staffId, time, reason]);
    }
    return { id: requestId, status: 'declined' as const };
  });
}
