import { z } from 'zod';
import { newId } from '../shared/factory';
import { paidLine } from './orders';
import { todayIn, type Quote } from '../shared/pricing';
import { refundPolicyEntitlement } from '../shared/refundPolicy';
import { ACTIVE_REFUND_STATUSES } from '../shared/refunds';
import { availableCreditCentsSql } from './creditBalance';
import { hasOrderCredit } from './creditReservations';
import { orderHasApprovedDeferral } from './deferralSettlement';
import { simulatedPaymentEvidence } from './simulatedPaymentEvidence';
import type { Db } from './db';
import { orderWasTransferred } from './riderTransfers';
import { eventLock, HttpError, type Repo } from './repo';

const issueBody = z.object({
  requestId: z.string().trim().min(1).max(120),
  recipientOrderId: z.string().min(1).max(64),
  cents: z.number().int().positive().max(1_000_000),
  expiresAt: z.iso.datetime({ offset: true }),
  reason: z.string().trim().min(1).max(500),
}).strict();

type IssueRow = {
  id: string;
  rider_account_id: string;
  issued_cents: number;
  expires_at: string;
  reason: string;
};

export async function issueDemoCredit(db: Db, event: { id: string; organizationId: string }, issuer: string, raw: unknown, now: Date) {
  const input = issueBody.parse(raw);
  const expiresAt = new Date(input.expiresAt).toISOString();
  return db.transaction(async () => {
    await db.lock(`credit-issue:${event.organizationId}:${input.requestId}`);
    const recipient = await db.get<{ account_id: string }>(
      `SELECT a.id AS account_id FROM orders o
       JOIN accounts a ON a.id = o.self_registration_account_id
       WHERE o.id = $1 AND o.event_id = $2 AND o.status = 'confirmed' AND lower(a.email) LIKE '%.test'`,
      [input.recipientOrderId, event.id],
    );
    if (!recipient) throw new HttpError(404, 'No confirmed self-registration was found for this event.');
    const previous = await db.get<IssueRow & { source_entry_id: string | null }>(`
      SELECT id, rider_account_id, issued_cents, expires_at, reason, source_entry_id
      FROM rider_credits WHERE organization_id = $1 AND issue_request_id = $2
    `, [event.organizationId, input.requestId]);
    if (previous) {
      // A withdrawal credit shares the request ID space; it is never a replay of a standalone grant.
      if (previous.source_entry_id !== null || previous.rider_account_id !== recipient.account_id || previous.issued_cents !== input.cents || previous.expires_at !== expiresAt || previous.reason !== input.reason) {
        throw new HttpError(409, 'This credit request ID was already used with different details.');
      }
      return { id: previous.id, issuedCents: previous.issued_cents, expiresAt, reused: true };
    }
    if (expiresAt <= now.toISOString()) throw new HttpError(422, 'Credit must expire after it is issued.');
    const id = newId('credit');
    await db.run(`
      INSERT INTO rider_credits (id, organization_id, rider_account_id, issued_by_account_id, issue_request_id,
        issued_cents, currency, issued_at, expires_at, reason, policy_version)
      VALUES ($1, $2, $3, $4, $5, $6, 'USD', $7, $8, $9, 'local-entry-only-v1')
    `, [id, event.organizationId, recipient.account_id, issuer, input.requestId, input.cents, now.toISOString(), expiresAt, input.reason]);
    return { id, issuedCents: input.cents, expiresAt, reused: false };
  });
}

const withdrawalCreditBody = z.object({
  requestId: z.string().trim().min(1).max(120),
  entryId: z.string().min(1).max(64),
  expiresAt: z.iso.datetime({ offset: true }),
  reason: z.string().trim().min(1).max(500),
}).strict();

/**
 * Returns a withdrawn, cash-paid fictional entry as credit when its accepted policy returns credit.
 * The credit names the entry as its source; a cash refund of the same entry is then refused (refunds.ts).
 */
export async function issueWithdrawalCredit(db: Db, repo: Repo, event: { id: string; organizationId: string }, issuer: string, raw: unknown, now: Date) {
  const input = withdrawalCreditBody.parse(raw);
  const expiresAt = new Date(input.expiresAt).toISOString();
  return db.transaction(async () => {
    await db.lock(eventLock(event.id));
    const entry = await db.get<{
      order_id: string; category_id: string; original_category_id: string | null; withdrawn_at: string | null;
      published_version: number; quote_json: Quote; account_id: string; total_cents: number;
    }>(`
      SELECT e.order_id, e.category_id, e.original_category_id, e.withdrawn_at, o.published_version, o.quote_json, a.id AS account_id, o.total_cents
      FROM order_entries e
      JOIN orders o ON o.id = e.order_id
      JOIN accounts a ON a.id = o.self_registration_account_id
      WHERE e.id = $1 AND e.event_id = $2 AND e.status = 'withdrawn' AND o.status = 'confirmed' AND lower(a.email) LIKE '%.test'
    `, [input.entryId, event.id]);
    if (!entry?.withdrawn_at) throw new HttpError(404, 'No withdrawn fictional self-registration entry was found for this event.');
    await db.lock(`refunds:${entry.order_id}`);
    await db.lock(`credit-issue:${event.organizationId}:${input.requestId}`);
    const previous = await db.get<IssueRow & { source_entry_id: string | null }>(`
      SELECT id, rider_account_id, issued_cents, expires_at, reason, source_entry_id
      FROM rider_credits WHERE organization_id = $1 AND issue_request_id = $2
    `, [event.organizationId, input.requestId]);
    if (previous) {
      if (previous.source_entry_id !== input.entryId || previous.expires_at !== expiresAt || previous.reason !== input.reason) {
        throw new HttpError(409, 'This credit request ID was already used with different details.');
      }
      return { id: previous.id, issuedCents: previous.issued_cents, expiresAt, reused: true };
    }
    if (await db.get('SELECT 1 FROM rider_credits WHERE source_entry_id = $1', [input.entryId])) {
      throw new HttpError(409, 'Credit was already issued for this entry.');
    }
    if (await hasOrderCredit(db, entry.order_id) || await orderHasApprovedDeferral(db, entry.order_id)) {
      throw new HttpError(409, 'This purchase used credit or a deferral. Settle it through that workflow instead.');
    }
    // Money stays with whoever paid: a registration handed to another rider is never turned into their credit.
    if (await orderWasTransferred(db, entry.order_id)) throw new HttpError(409, 'This registration was transferred to another rider, so it cannot be returned as credit. Use a cash refund to the original payment.');
    // Only returns of the original simulated payment count; a separate duplicate-charge refund is other money.
    if (await db.get("SELECT 1 FROM refunds WHERE order_id = $1 AND (entry_id = $2 OR entry_id IS NULL) AND provider = 'simulated' AND payment_ref IS NULL AND status = ANY($3) LIMIT 1",
      [entry.order_id, input.entryId, ACTIVE_REFUND_STATUSES])) {
      throw new HttpError(409, 'Cash was already returned for this entry. It cannot also be returned as credit.');
    }
    // Credit replaces cash only for a recorded, simulated cash payment of the whole order.
    const evidence = await simulatedPaymentEvidence(db, entry.order_id, entry.total_cents);
    if (!evidence.recordedTotal || evidence.providerEvidence) throw new HttpError(409, 'Reconcile the original payment before returning it as credit.');
    const config = await repo.getVersion(event.id, entry.published_version);
    const line = paidLine(entry.quote_json, entry);
    if (!line) throw new HttpError(409, 'Review the original purchase amount.');
    // Judge the accepted policy on the day the rider withdrew, not the day finance issues the credit.
    const entitlement = refundPolicyEntitlement(config.registration.refundRules, config.days.map((day) => day.date).sort()[0],
      todayIn(config.event.timeZone, new Date(entry.withdrawn_at)), line.totalCents, 'withdrawal');
    if (entitlement?.returnAs !== 'credit' || entitlement.amountCents <= 0) {
      throw new HttpError(422, 'The accepted withdrawal policy does not return this entry as credit.');
    }
    if (expiresAt <= now.toISOString()) throw new HttpError(422, 'Credit must expire after it is issued.');
    const id = newId('credit');
    await db.run(`
      INSERT INTO rider_credits (id, organization_id, rider_account_id, issued_by_account_id, issue_request_id,
        source_order_id, source_entry_id, issued_cents, currency, issued_at, expires_at, reason, policy_version)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'USD', $9, $10, $11, 'local-entry-only-v1')
    `, [id, event.organizationId, entry.account_id, issuer, input.requestId, entry.order_id, input.entryId,
      entitlement.amountCents, now.toISOString(), expiresAt, input.reason]);
    return { id, issuedCents: entitlement.amountCents, expiresAt, reused: false };
  });
}

export async function listDemoCredits(db: Db, accountId: string, now: Date, organizationId: string | null = null) {
  const timestamp = now.toISOString();
  const rows = await db.all<{ id: string; organization_name: string; issued_cents: number; expires_at: string; available_cents: string }>(`
    SELECT c.id, o.name AS organization_name, c.issued_cents, c.expires_at, (${availableCreditCentsSql})::text AS available_cents
    FROM rider_credits c
    JOIN organizations o ON o.id = c.organization_id
    JOIN accounts a ON a.id = c.rider_account_id
    -- The checkout list (scoped to an organization) offers only credits checkout can reserve: unrestricted ones.
    WHERE a.id = $1 AND lower(a.email) LIKE '%.test' AND ($3::text IS NULL OR (c.organization_id = $3 AND c.restrictions_json = '{}'::jsonb))
    ORDER BY c.expires_at, c.id
  `, [accountId, timestamp, organizationId]);
  return rows.map(({ id, organization_name, issued_cents, expires_at, available_cents }) => ({
    id, organizationName: organization_name, issuedCents: issued_cents, availableCents: Number(available_cents), expiresAt: expires_at, expired: expires_at <= timestamp,
  }));
}
