import { z } from 'zod';
import { newId } from '../shared/factory';
import { availableCreditCentsSql } from './creditBalance';
import type { Db } from './db';
import { HttpError } from './repo';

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
    const previous = await db.get<IssueRow>(`
      SELECT id, rider_account_id, issued_cents, expires_at, reason
      FROM rider_credits WHERE organization_id = $1 AND issue_request_id = $2
    `, [event.organizationId, input.requestId]);
    if (previous) {
      if (previous.rider_account_id !== recipient.account_id || previous.issued_cents !== input.cents || previous.expires_at !== expiresAt || previous.reason !== input.reason) {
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
