// @covers src/server/db.ts
import pg from 'pg';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// Migration 68 stores a local credit issuance. No screen or endpoint issues one yet.
// These tests use the browser-test database the server migrates, and fictional accounts.

const ISSUED_AT = '2026-12-01T00:00:00.000Z';
const EXPIRES_AT = '2027-12-01T00:00:00.000Z';

function databaseUrl(): string {
  const url = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(url.hostname);
  return url.toString();
}

async function withDb<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function expectSqlState(action: Promise<unknown>, code: string) {
  const outcome = await action.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.error).toMatchObject({ code });
}

type Issue = {
  id: string;
  organizationId: string;
  accountId: string;
  requestId: string;
  cents?: number;
  currency?: string;
  issuedAt?: string;
  expiresAt?: string;
  reason?: string;
  policyVersion?: string;
  restrictions?: unknown;
  sourceOrderId?: string | null;
  sourceEntryId?: string | null;
  includeRestrictions?: boolean;
};

function issue(client: pg.Client, row: Issue) {
  const columns = [
    'id', 'organization_id', 'rider_account_id', 'issued_by_account_id', 'issue_request_id',
    'source_order_id', 'source_entry_id', 'issued_cents', 'currency', 'issued_at', 'expires_at',
    'reason', 'policy_version',
  ];
  const values = [
    row.id, row.organizationId, row.accountId, row.accountId, row.requestId,
    row.sourceOrderId ?? null, row.sourceEntryId ?? null, row.cents ?? 5000, row.currency ?? 'USD',
    row.issuedAt ?? ISSUED_AT, row.expiresAt ?? EXPIRES_AT, row.reason ?? 'Fictional issue', row.policyVersion ?? 'local-v1',
  ];
  if (row.includeRestrictions) {
    columns.push('restrictions_json');
    values.push(JSON.stringify(row.restrictions ?? {}));
  }
  const placeholders = values.map((value, index) => (columns[index] === 'restrictions_json' ? `$${index + 1}::jsonb` : `$${index + 1}`));
  return client.query(
    `INSERT INTO rider_credits (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
    values,
  );
}

async function organization(page: Page, name: string) {
  const created = await page.request.post('/api/organizations', { data: { name } });
  expect(created.status(), await created.text()).toBe(201);
  const body = await created.json();
  expect(body.id).toEqual(expect.any(String));
  return body.id as string;
}

test('stores one positive credit issuance per organization and keeps the original expiry', { tag: '@smoke' }, async ({ page }) => {
  const me = await page.request.get('/api/me');
  expect(me.status()).toBe(200);
  const accountId = (await me.json()).account.id as string;
  const orgA = await organization(page, 'Fictional Credit Club A');
  const orgB = await organization(page, 'Fictional Credit Club B');

  await withDb(async (client) => {
    expect((await issue(client, { id: `credit-${orgA}`, organizationId: orgA, accountId, requestId: 'request-a' })).rowCount).toBe(1);
    await expectSqlState(issue(client, { id: `credit-${orgA}-replay`, organizationId: orgA, accountId, requestId: 'request-a' }), '23505');
    expect((await issue(client, { id: `credit-${orgB}`, organizationId: orgB, accountId, requestId: 'request-a' })).rowCount).toBe(1);
    await expectSqlState(issue(client, { id: `credit-${orgA}-zero`, organizationId: orgA, accountId, requestId: 'zero', cents: 0 }), '23514');
    await expectSqlState(issue(client, { id: `credit-${orgA}-past`, organizationId: orgA, accountId, requestId: 'past', expiresAt: ISSUED_AT }), '23514');
    await expectSqlState(issue(client, { id: `credit-${orgA}-eur`, organizationId: orgA, accountId, requestId: 'eur', currency: 'EUR' }), '23514');
    await expectSqlState(issue(client, { id: `credit-${orgA}-blank`, organizationId: orgA, accountId, requestId: 'blank', reason: '   ' }), '23514');
    await expectSqlState(
      issue(client, { id: `credit-${orgA}-list`, organizationId: orgA, accountId, requestId: 'list', includeRestrictions: true, restrictions: [] }),
      '23514',
    );
    await expectSqlState(issue(client, { id: `credit-${orgA}-stranger`, organizationId: orgA, accountId: 'account_missing', requestId: 'stranger' }), '23503');

    const { rows } = await client.query<{ issued_cents: number; expires_at: Date | string; restrictions_json: unknown }>(
      'SELECT issued_cents, expires_at, restrictions_json FROM rider_credits WHERE id = $1',
      [`credit-${orgA}`],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].issued_cents).toBe(5000);
    const expiresAt = rows[0].expires_at instanceof Date ? rows[0].expires_at.toISOString() : rows[0].expires_at;
    expect(expiresAt).toBe(EXPIRES_AT);
    expect(rows[0].restrictions_json).toEqual({});
  });
});

test('requires a source order when a credit names a source entry', async ({ page }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const event = await (await page.request.get(eventUrl)).json();
  const category = event.config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  expect(category).toBeTruthy();
  const email = `credit-source-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const ordered = await page.request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: `credit-source-${eventId}`.slice(0, 64),
    categoryIds: [category.id],
    rider: {
      firstName: 'Casey', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    },
    waiver: { version: event.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Casey Fictional', signerRole: 'rider' },
  } });
  expect(ordered.status(), await ordered.text()).toBe(201);
  const order = await ordered.json();
  const paid = await page.request.post(`/api/orders/${order.id}/payment`, { headers, data: { attemptId: `credit-source-paid-${order.id}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  const entryId = (await paid.json()).entries[0].id as string;
  const me = await page.request.get('/api/me');
  expect(me.status()).toBe(200);
  const accountId = (await me.json()).account.id as string;
  const orgId = await organization(page, 'Fictional Credit Source Club');

  await withDb(async (client) => {
    await expectSqlState(
      issue(client, { id: `credit-${order.id}-entry-only`, organizationId: orgId, accountId, requestId: 'entry-only', sourceEntryId: entryId }),
      '23514',
    );
    expect((await issue(client, {
      id: `credit-${order.id}-linked`, organizationId: orgId, accountId, requestId: 'linked',
      sourceOrderId: order.id, sourceEntryId: entryId, includeRestrictions: true, restrictions: { eventIds: [eventId] },
    })).rowCount).toBe(1);
    const { rows } = await client.query<{ source_order_id: string; source_entry_id: string; restrictions_json: unknown }>(
      'SELECT source_order_id, source_entry_id, restrictions_json FROM rider_credits WHERE id = $1',
      [`credit-${order.id}-linked`],
    );
    expect(rows).toEqual([{ source_order_id: order.id, source_entry_id: entryId, restrictions_json: { eventIds: [eventId] } }]);
  });
});
