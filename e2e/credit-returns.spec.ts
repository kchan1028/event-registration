// @covers src/server/app.ts
// @covers src/server/creditRestoration.ts
// @covers src/server/proportionalCreditRefund.ts
// @covers src/server/orders.ts
// @covers src/server/db.ts
// @covers src/shared/creditAllocation.ts
// @covers src/shared/reports.ts
// @covers src/shared/exports.ts
import type { APIRequestContext } from '@playwright/test';
import { parseCsv } from '../src/shared/csv';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import type { RefundRules } from '../src/shared/schema';
import { openDb } from '../src/server/db';
import { restoreDemoCredit } from '../src/server/creditRestoration';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// A withdrawn fictional entry can return the credit that paid it. A mixed entry splits each
// return by the original cash and credit shares, and the finance net drops both.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';
const EXPIRES_AT = '2030-10-01T00:00:00Z';
const FULL_CASH: RefundRules = {
  tiers: [{ daysBefore: 0, percent: 100 }], returnAs: 'cash', organizerCancellation: 'full_refund',
};

type Config = { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: string } };

async function publishedDemo(page: Page, rules: RefundRules) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId, organizationId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await page.request.delete(`${eventUrl}/test-entries`)).status()).toBe(200);
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.refundRules = rules;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  return { eventId: eventId as string, organizationId: organizationId as string, eventUrl, config };
}

function riderBody(config: Config, email: string, requestId: string, creditId?: string, categoryCode = 'RR-M35-34') {
  return {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true as const,
    ...(creditId ? { creditId } : {}),
    categoryIds: [config.categories.find((row) => row.timingCode === categoryCode)!.id],
    rider: {
      firstName: 'Fictional', lastName: 'Returner', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0186' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Returner', signerRole: 'rider' },
  };
}

async function placeOrder(request: APIRequestContext, eventId: string, config: Config, email: string, requestId: string, creditId?: string, categoryCode = 'RR-M35-34') {
  const headers = { Authorization: `Bearer test:${email}` };
  const response = await request.post(`/api/rider/events/${eventId}/orders`, { headers, data: riderBody(config, email, requestId, creditId, categoryCode) });
  expect(response.status(), await response.text()).toBe(201);
  const body = await response.json();
  return { id: body.id as string, totalCents: body.totalCents as number, entries: body.entries as { id: string }[], headers };
}

async function pay(request: APIRequestContext, orderId: string, headers: Record<string, string>, attemptId: string) {
  const response = await request.post(`/api/orders/${orderId}/payment`, {
    headers, data: { attemptId: attemptId.slice(0, 64), outcome: 'success' },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

async function issueCredit(request: APIRequestContext, eventUrl: string, finance: Record<string, string>, sourceId: string, requestId: string, cents: number) {
  const response = await request.post(`${eventUrl}/demo-credits`, {
    headers: finance,
    data: { requestId, recipientOrderId: sourceId, cents, expiresAt: EXPIRES_AT, reason: 'Fictional return credit' },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()).id as string;
}

function metric(csv: string, name: string): string {
  const [header, ...rows] = parseCsv(csv);
  expect(header.slice(0, 6)).toEqual(['generated_at', 'event_id', 'scope', 'scope_id', 'scope_name', 'metric']);
  const found = rows.filter((row) => row[2] === 'event' && row[5] === name);
  expect(found, name).toHaveLength(1);
  return found[0][6];
}

test('returns only the unrestored credit on a full credit withdrawal and subtracts it from net', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page, REFUND_TEMPLATES.credit_only.rules);
  const riderEmail = `credit-return-${eventId}@example.test`;
  const financeEmail = `credit-return-finance-${eventId}@example.test`;
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
  const finance = { Authorization: `Bearer test:${financeEmail}` };

  const source = await placeOrder(page.request, eventId, config, riderEmail, `credit-return-src-${eventId}`.slice(0, 64), undefined, 'RR-D23');
  expect(source.totalCents).toBe(5000);
  await pay(page.request, source.id, source.headers, `credit-return-src-pay-${source.id}`);
  const creditId = await issueCredit(page.request, eventUrl, finance, source.id, 'credit-return-full', 5000);
  const funded = await placeOrder(page.request, eventId, config, riderEmail, `credit-return-order-${eventId}`.slice(0, 64), creditId);
  expect(funded.totalCents).toBe(5000);
  const paid = await pay(page.request, funded.id, funded.headers, `credit-return-pay-${funded.id}`);
  expect(paid).toMatchObject({ status: 'confirmed', creditAllocation: { redeemedCents: 5000, cashPortionCents: 0 } });
  const entryId = funded.entries[0].id;

  const tooSoon = await page.request.post(`${eventUrl}/demo-credit-returns`, { headers: finance, data: { entryId, requestId: 'return-rest' } });
  expect(tooSoon.status(), await tooSoon.text()).toBe(404);
  expect((await tooSoon.json()).error).toBe('No withdrawn credit-funded entry was found for this event.');
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional full credit return' } })).status()).toBe(200);
  const riderAttempt = await page.request.post(`${eventUrl}/demo-credit-returns`, { headers: source.headers, data: { entryId, requestId: 'return-rider' } });
  expect(riderAttempt.status(), await riderAttempt.text()).toBe(404);
  expect((await riderAttempt.json()).error).toBe('Event not found.');

  const db = openDb(DATABASE_URL);
  try {
    const financeAccount = await db.get<{ id: string }>('SELECT id FROM accounts WHERE lower(email) = lower($1)', [financeEmail]);
    expect(financeAccount?.id).toEqual(expect.any(String));
    // An earlier partial restoration leaves the rest for the full return to recover.
    expect(await restoreDemoCredit(db, {
      creditId, entryId, requestId: 'return-partial', cents: 2000, actorAccountId: financeAccount!.id,
    }, new Date())).toEqual({ restoredCents: 2000, reused: false });
    const listed = await (await page.request.get('/api/rider/demo-credits', { headers: source.headers })).json();
    expect(listed).toEqual([expect.objectContaining({ id: creditId, availableCents: 2000, expired: false })]);

    const returned = await Promise.all([
      page.request.post(`${eventUrl}/demo-credit-returns`, { headers: finance, data: { entryId, requestId: 'return-rest' } }),
      page.request.post(`${eventUrl}/demo-credit-returns`, { headers: finance, data: { entryId, requestId: 'return-rest' } }),
    ]);
    expect(returned.map((row) => row.status()).sort()).toEqual([200, 201]);
    for (const row of returned) expect(await row.json()).toEqual({ restoredCents: 3000, reused: row.status() === 200 });
    const again = await page.request.post(`${eventUrl}/demo-credit-returns`, { headers: finance, data: { entryId, requestId: 'return-again' } });
    expect(again.status(), await again.text()).toBe(409);
    expect((await again.json()).error).toBe('The credit for this entry has already been returned.');
    expect(await db.all(`
      SELECT request_id, restored_cents, restored_by_account_id
      FROM rider_credit_restorations WHERE entry_id = $1 ORDER BY request_id
    `, [entryId])).toEqual([
      { request_id: 'return-partial', restored_cents: 2000, restored_by_account_id: financeAccount!.id },
      { request_id: 'return-rest', restored_cents: 3000, restored_by_account_id: financeAccount!.id },
    ]);
  } finally {
    await db.close();
  }

  const view = await (await page.request.get(`/api/orders/${funded.id}`, { headers: source.headers })).json();
  expect(view.creditAllocation).toMatchObject({ redeemedCents: 5000, restoredCents: 5000, cashPortionCents: 0 });
  expect(view.refunds).toEqual([]);
  const balance = await (await page.request.get('/api/rider/demo-credits', { headers: source.headers })).json();
  expect(balance).toEqual([expect.objectContaining({ id: creditId, issuedCents: 5000, availableCents: 5000, expired: false })]);

  const summary = await (await page.request.get(`/api/events/${eventId}/summary`)).json();
  expect(summary.money).toMatchObject({
    receivedCents: 10_000, cashPortionCents: 5_000, creditRedeemedCents: 5_000,
    creditRestoredCents: 5_000, refundedCents: 0, netCents: 5_000,
  });
  const financeFile = await page.request.get(`${eventUrl}/exports/finance-summary.csv`);
  expect(financeFile.status(), await financeFile.text()).toBe(200);
  const csv = await financeFile.text();
  expect(metric(csv, 'credit_restored')).toBe('5000');
  expect(metric(csv, 'net')).toBe('5000');
  expect(metric(csv, 'received')).toBe('10000');
  expect(metric(csv, 'refunded')).toBe('0');

  const partialId = await issueCredit(page.request, eventUrl, finance, source.id, 'credit-return-mixed', 2000);
  const mixed = await placeOrder(page.request, eventId, config, riderEmail, `credit-return-mixed-${eventId}`.slice(0, 64), partialId);
  await pay(page.request, mixed.id, mixed.headers, `credit-return-mixed-pay-${mixed.id}`);
  const mixedEntryId = mixed.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${mixedEntryId}/withdraw`, { data: { reason: 'Fictional credit-policy refusal' } })).status()).toBe(200);
  const refused = await page.request.post(`${eventUrl}/demo-mixed-returns`, {
    headers: finance, data: { entryId: mixedEntryId, requestId: 'mixed-on-credit-policy', amountCents: 1000, reason: 'Fictional policy refusal' },
  });
  expect(refused.status(), await refused.text()).toBe(422);
  expect((await refused.json()).error).toBe('The accepted withdrawal policy does not authorize a return to the original payment sources.');
});

test('splits a mixed return by the original cash and credit shares', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page, FULL_CASH);
  const riderEmail = `mixed-return-${eventId}@example.test`;
  const financeEmail = `mixed-return-finance-${eventId}@example.test`;
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
  const finance = { Authorization: `Bearer test:${financeEmail}` };

  const source = await placeOrder(page.request, eventId, config, riderEmail, `mixed-return-src-${eventId}`.slice(0, 64), undefined, 'RR-D23');
  expect(source.totalCents).toBe(5000);
  await pay(page.request, source.id, source.headers, `mixed-return-src-pay-${source.id}`);
  const creditId = await issueCredit(page.request, eventUrl, finance, source.id, 'mixed-return-credit', 2000);
  const mixed = await placeOrder(page.request, eventId, config, riderEmail, `mixed-return-order-${eventId}`.slice(0, 64), creditId);
  expect(mixed.totalCents).toBe(5000);
  const paid = await pay(page.request, mixed.id, mixed.headers, `mixed-return-pay-${mixed.id}`);
  expect(paid).toMatchObject({ status: 'confirmed', creditAllocation: { redeemedCents: 2000, cashPortionCents: 3000 } });
  const entryId = mixed.entries[0].id;

  const tooSoon = await page.request.post(`${eventUrl}/demo-mixed-returns`, {
    headers: finance, data: { entryId, requestId: 'cent-one', amountCents: 1, reason: 'Fictional proportional return' },
  });
  expect(tooSoon.status(), await tooSoon.text()).toBe(404);
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional mixed return' } })).status()).toBe(200);
  const wholeCredit = await page.request.post(`${eventUrl}/demo-credit-returns`, { headers: finance, data: { entryId, requestId: 'whole-on-mixed' } });
  expect(wholeCredit.status(), await wholeCredit.text()).toBe(422);
  expect((await wholeCredit.json()).error).toBe('This return is available only when credit paid the entire entry.');

  const returnMixed = (requestId: string, amountCents: number) => page.request.post(`${eventUrl}/demo-mixed-returns`, {
    headers: finance, data: { entryId, requestId, amountCents, reason: 'Fictional proportional return' },
  });
  // 40% of the entry was credit. Rounding follows the cumulative total, so the first cent is cash
  // and the second cent is credit.
  const first = await Promise.all([returnMixed('cent-one', 1), returnMixed('cent-one', 1)]);
  expect(first.map((row) => row.status()).sort()).toEqual([200, 201]);
  for (const row of first) expect(await row.json()).toEqual({ cashCents: 1, creditCents: 0, reused: row.status() === 200 });
  const changed = await returnMixed('cent-one', 2);
  expect(changed.status(), await changed.text()).toBe(409);
  expect((await changed.json()).error).toBe('This return request ID was used with different details.');
  const second = await returnMixed('cent-two', 1);
  expect(second.status(), await second.text()).toBe(201);
  expect(await second.json()).toEqual({ cashCents: 0, creditCents: 1, reused: false });
  const rest = await returnMixed('cent-rest', 4998);
  expect(rest.status(), await rest.text()).toBe(201);
  expect(await rest.json()).toEqual({ cashCents: 2999, creditCents: 1999, reused: false });
  const over = await returnMixed('cent-over', 1);
  expect(over.status(), await over.text()).toBe(422);
  expect((await over.json()).error).toBe('The requested refund exceeds the remaining accepted amount.');

  const view = await (await page.request.get(`/api/orders/${mixed.id}`, { headers: source.headers })).json();
  expect(view.creditAllocation).toMatchObject({ redeemedCents: 2000, restoredCents: 2000, cashPortionCents: 3000 });
  expect((view.refunds as { amountCents: number; status: string; entryId: string }[]).map((row) => [row.amountCents, row.status, row.entryId]))
    .toEqual([[1, 'succeeded', entryId], [2999, 'succeeded', entryId]]);
  const balance = await (await page.request.get('/api/rider/demo-credits', { headers: source.headers })).json();
  expect(balance).toEqual([expect.objectContaining({ id: creditId, availableCents: 2000, expired: false })]);

  const db = openDb(DATABASE_URL);
  try {
    const financeAccount = await db.get<{ id: string }>('SELECT id FROM accounts WHERE lower(email) = lower($1)', [financeEmail]);
    expect(await db.all(`
      SELECT request_id, cash_cents, credit_cents, issued_by_account_id
      FROM demo_credit_refunds WHERE entry_id = $1 ORDER BY request_id
    `, [entryId])).toEqual([
      { request_id: 'cent-one', cash_cents: 1, credit_cents: 0, issued_by_account_id: financeAccount!.id },
      { request_id: 'cent-rest', cash_cents: 2999, credit_cents: 1999, issued_by_account_id: financeAccount!.id },
      { request_id: 'cent-two', cash_cents: 0, credit_cents: 1, issued_by_account_id: financeAccount!.id },
    ]);
    expect(await db.get<{ cents: number }>(`
      SELECT COALESCE(SUM(restored_cents), 0)::int AS cents FROM rider_credit_restorations WHERE entry_id = $1
    `, [entryId])).toEqual({ cents: 2000 });
  } finally {
    await db.close();
  }

  const summary = await (await page.request.get(`/api/events/${eventId}/summary`)).json();
  expect(summary.money).toMatchObject({
    receivedCents: 10_000, cashPortionCents: 8_000, creditRedeemedCents: 2_000,
    creditRestoredCents: 2_000, refundedCents: 3_000, netCents: 5_000,
  });
  const csv = await (await page.request.get(`${eventUrl}/exports/finance-summary.csv`)).text();
  expect(metric(csv, 'credit_restored')).toBe('2000');
  expect(metric(csv, 'credit_redeemed')).toBe('2000');
  expect(metric(csv, 'cash_portion')).toBe('8000');
  expect(metric(csv, 'refunded')).toBe('3000');
  expect(metric(csv, 'net')).toBe('5000');

  const fullId = await issueCredit(page.request, eventUrl, finance, source.id, 'mixed-return-full', 5000);
  const full = await placeOrder(page.request, eventId, config, riderEmail, `mixed-return-full-${eventId}`.slice(0, 64), fullId);
  await pay(page.request, full.id, full.headers, `mixed-return-full-pay-${full.id}`);
  expect((await page.request.post(`/api/order-entries/${full.entries[0].id}/withdraw`, { data: { reason: 'Fictional cash-policy refusal' } })).status()).toBe(200);
  const refused = await page.request.post(`${eventUrl}/demo-credit-returns`, {
    headers: finance, data: { entryId: full.entries[0].id, requestId: 'full-on-cash-policy' },
  });
  expect(refused.status(), await refused.text()).toBe(422);
  expect((await refused.json()).error).toBe('The accepted refund policy does not provide a full credit return for this withdrawal.');

  const real = await page.request.post('/api/demo');
  expect(real.status()).toBe(201);
  const realId = (await real.json()).eventId as string;
  const realUrl = `/api/events/${realId}`;
  const draft = await (await page.request.get(realUrl)).json();
  draft.config.event.isDemo = false;
  expect((await page.request.put(`${realUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, realUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const hidden = await page.request.post(`${realUrl}/demo-credit-returns`, { data: { entryId: 'entry_missing', requestId: 'hidden-return' } });
  expect(hidden.status(), await hidden.text()).toBe(404);
  expect((await hidden.json()).error).toBe('Credit returns are unavailable.');
  const hiddenMixed = await page.request.post(`${realUrl}/demo-mixed-returns`, {
    data: { entryId: 'entry_missing', requestId: 'hidden-mixed', amountCents: 100, reason: 'Fictional hidden return' },
  });
  expect(hiddenMixed.status(), await hiddenMixed.text()).toBe(404);
  expect((await hiddenMixed.json()).error).toBe('Credit returns are unavailable.');
});
