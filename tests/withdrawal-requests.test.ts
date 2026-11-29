import { describe, expect, it, vi } from 'vitest';
import { createMailer, type EmailSender } from '../src/server/email';
import { openDb } from '../src/server/db';
import { as } from './support/auth';
import { testApp, testDatabaseUrl } from './support/db';
import { publishReviewed } from './support/publish';
import type { EventConfig } from '../src/shared/schema';

/* A rider asks to withdraw one paid entry; an organizer approves or declines. Nothing here refunds. */

const RIDER = { firstName: 'Pat', lastName: 'Demo', email: 'pat.withdraw@example.test', team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', licenseNumber: 'DEMO-901', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Demo Contact', phone: '555-555-0199' } };
const RIDER_EMAIL = 'pat.withdraw@example.test';

async function setup(opts: { email?: EmailSender; databaseUrl?: string } = {}) {
  let now = new Date('2027-03-01T18:00:00Z');
  const { app } = await testApp({ now: () => now, holdMinutes: 10, ...opts });
  const { eventId, organizationId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string; organizationId: string }>();
  await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true });
  const ev = (await app.inject({ url: `/api/events/${eventId}` })).json() as { config: EventConfig };
  const category = ev.config.categories.find((c) => c.timingCode === 'RR-M35-34')!;
  const rider = as(RIDER_EMAIL);
  const created = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, headers: rider, payload: {
    clientRequestId: 'withdraw-order-xxxx', categoryIds: [category.id], rider: RIDER,
    waiver: { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Demo', signerRole: 'rider' },
  } });
  expect(created.statusCode, created.body).toBe(201);
  const orderId = created.json<{ id: string }>().id;
  const paid = await app.inject({ method: 'POST', url: `/api/orders/${orderId}/payment`, headers: rider, payload: { attemptId: `withdraw-pay-${orderId}`, outcome: 'success' } });
  expect(paid.statusCode, paid.body).toBe(200);
  const entryId = paid.json<{ entries: { id: string }[] }>().entries[0].id;
  // The rider sends back what the preview showed them.
  const shown = async () => {
    const { preview } = (await app.inject({ url: `/api/rider/order-entries/${entryId}/withdrawal`, headers: rider })).json<{ preview: { categoryId: string; entitlement: { returnAs: string; amountCents: number } | null } }>();
    return { expectedCategoryId: preview.categoryId, expectedReturnAs: preview.entitlement?.returnAs ?? null, expectedAmountCents: preview.entitlement?.amountCents ?? null };
  };
  let expected: { expectedCategoryId: string; expectedReturnAs: string | null; expectedAmountCents: number | null } | null = null;
  const ask = async (reason: string, clientRequestId = 'withdraw-request-0001', who: Record<string, string> = rider) => {
    expected ??= await shown();
    return app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, headers: who, payload: { clientRequestId, reason, ...expected } });
  };
  const setNow = (iso: string) => { now = new Date(iso); expected = null; };
  const entryStatus = async () => (await app.inject({ url: `/api/orders/${orderId}` })).json<{ entries: { id: string; status: string }[] }>().entries.find((e) => e.id === entryId)!.status;
  return { app, eventId, organizationId, orderId, entryId, rider, ask, entryStatus, category, shown, setNow, ev };
}

describe('rider withdrawal requests', () => {
  it('shows the rider the policy effect, records one open request, and keeps others out', async () => {
    const { app, organizationId, entryId, rider, ask, entryStatus } = await setup();
    const view = await app.inject({ url: `/api/rider/order-entries/${entryId}/withdrawal`, headers: rider });
    expect(view.statusCode, view.body).toBe(200);
    const { preview, openRequest } = view.json<{ preview: { amountPaidCents: number; entitlement: { amountCents: number; percent: number } | null }; openRequest: unknown }>();
    expect(preview.amountPaidCents).toBeGreaterThan(0);
    expect(openRequest).toBeNull();
    if (preview.entitlement) expect(preview.entitlement.amountCents).toBe(Math.round(preview.amountPaidCents * preview.entitlement.percent / 100));

    const first = await ask('Injured my knee');
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toMatchObject({ status: 'open', reason: 'Injured my knee', entryId, policy: { amountPaidCents: preview.amountPaidCents } });
    // An exact retry returns the same request; the same id with a different reason or different terms is refused.
    expect((await ask('Injured my knee')).json().id).toBe(first.json().id);
    const changedTerms = await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, headers: rider, payload: {
      clientRequestId: 'withdraw-request-0001', reason: 'Injured my knee', expectedCategoryId: first.json().policy.categoryId, expectedReturnAs: 'credit', expectedAmountCents: 1,
    } });
    expect(changedTerms.statusCode).toBe(409);
    expect((await ask('Something else')).statusCode).toBe(409);
    // Only one open request per entry.
    expect((await ask('Injured my knee', 'withdraw-request-0002')).statusCode).toBe(409);
    expect(await entryStatus()).toBe('confirmed');

    // Another rider cannot see or request; an organizer member is not this rider.
    expect((await app.inject({ url: `/api/rider/order-entries/${entryId}/withdrawal`, headers: as('stranger@example.test') })).statusCode).toBe(404);
    expect((await ask('Not mine', 'withdraw-request-0003', as('stranger@example.test'))).statusCode).toBe(404);
    expect((await ask('Not mine', 'withdraw-request-0004', {})).statusCode).toBe(403);
    // A check-in volunteer cannot read or decide requests.
    const volunteer = 'withdraw.volunteer@example.test';
    expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: volunteer, role: 'check_in_volunteer' } })).statusCode).toBe(200);
    const listUrl = `/api/events/${first.json().eventId}/withdrawal-requests`;
    expect((await app.inject({ url: listUrl, headers: as(volunteer) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${listUrl}/${first.json().id}/approve`, headers: as(volunteer) })).statusCode).toBe(403);
    const reread = await app.inject({ url: `/api/rider/order-entries/${entryId}/withdrawal`, headers: rider });
    expect(reread.json().openRequest).toMatchObject({ id: first.json().id, status: 'open' });
  });

  it('refuses a request whose policy amount changed after the rider looked, and an unpaid entry has no preview', async () => {
    const { app, entryId, rider, shown, setNow, eventId, ev, category } = await setup();
    const before = await shown();
    expect(before).toEqual({ expectedCategoryId: expect.any(String), expectedReturnAs: 'cash', expectedAmountCents: expect.any(Number) });
    expect(before.expectedAmountCents).toBeGreaterThan(0);
    // The full-refund step ends 7 days before the first race day; the rider then submits what they saw earlier.
    setNow('2027-04-20T18:00:00Z');
    const stale = await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, headers: rider, payload: { clientRequestId: 'withdraw-request-stale', reason: 'Saw a refund earlier', ...before } });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error).toContain('has changed since you looked');
    const after = await shown();
    expect(after).toEqual({ expectedCategoryId: before.expectedCategoryId, expectedReturnAs: 'cash', expectedAmountCents: 0 });
    const fresh = await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, headers: rider, payload: { clientRequestId: 'withdraw-request-fresh', reason: 'Withdrawing anyway', ...after } });
    expect(fresh.statusCode, fresh.body).toBe(201);
    expect(fresh.json().policy.entitlement).toMatchObject({ percent: 0, amountCents: 0 });

    // An unpaid reservation has no withdrawal preview.
    const unpaidRider = as('unpaid.withdraw@example.test');
    const held = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, headers: unpaidRider, payload: {
      clientRequestId: 'withdraw-unpaid-xxxx', categoryIds: [category.id], rider: { ...RIDER, email: 'unpaid.withdraw@example.test', licenseNumber: 'DEMO-902' },
      waiver: { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Demo', signerRole: 'rider' },
    } });
    expect(held.statusCode, held.body).toBe(201);
    const heldEntry = held.json<{ entries: { id: string }[] }>().entries[0].id;
    expect((await app.inject({ url: `/api/rider/order-entries/${heldEntry}/withdrawal`, headers: unpaidRider })).statusCode).toBe(409);
  });

  it('approving withdraws the entry with a change record and no refund; a decided request cannot be decided again', async () => {
    const { app, eventId, orderId, ask, entryStatus } = await setup();
    const request = (await ask('Moving away')).json<{ id: string }>();
    const approved = await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/approve` });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved', decidedAt: expect.any(String) });
    expect(await entryStatus()).toBe('withdrawn');
    const order = (await app.inject({ url: `/api/orders/${orderId}` })).json<{ entries: { changes: { kind: string; reason: string }[] }[] }>();
    expect(order.entries[0].changes).toEqual([expect.objectContaining({ kind: 'withdraw', reason: 'Rider request: Moving away' })]);
    expect((await app.inject({ url: `/api/orders/${orderId}/refunds` })).json<{ refunds: unknown[] }>().refunds).toEqual([]);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/approve` })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/decline`, payload: { reason: 'Too late' } })).statusCode).toBe(409);
    expect((await ask('Again', 'withdraw-request-0009')).statusCode).toBe(409);
  });

  it('scopes bulk withdrawal preview and apply, refuses stale rows, and preserves one entry change on retry', async () => {
    const databaseUrl = await testDatabaseUrl();
    const { app, eventId, organizationId, orderId, ask, entryStatus, rider, setNow } = await setup({ databaseUrl });
    const { id } = (await ask('Moving away')).json<{ id: string }>();
    const { eventId: otherEvent } = (await app.inject({ method: 'POST', url: '/api/demo' })).json<{ eventId: string }>();
    const base = `/api/events/${eventId}/withdrawal-requests`;
    const post = (action: string, payload: object, headers?: Record<string, string>) =>
      app.inject({ method: 'POST', url: `${base}/${action}`, payload, headers });
    const preview = async () => {
      const response = await post('bulk-preview', { ids: [id, 'missing'] });
      expect(response.statusCode, response.body).toBe(200);
      const [ready, refused] = response.json();
      expect(ready).toMatchObject({ id, request: { status: 'open' }, fingerprint: expect.any(String) });
      expect(refused).toEqual({ id: 'missing', error: 'Withdrawal request not found.' });
      return { id, fingerprint: ready.fingerprint as string };
    };

    const reviewed = await preview();
    expect((await post('bulk-preview', { ids: [id] }, rider)).statusCode).toBe(404);
    expect((await post('bulk-approve', { selection: [reviewed] }, rider)).statusCode).toBe(404);
    const financeEmail = 'bulk.finance@example.test';
    expect((await app.inject({
      method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email: financeEmail, role: 'finance' },
    })).statusCode).toBeLessThan(300);
    expect((await post('bulk-preview', { ids: [id] }, as(financeEmail))).statusCode).toBe(403);
    expect((await post('bulk-approve', { selection: [reviewed] }, as(financeEmail))).statusCode).toBe(403);
    const foreign = await app.inject({
      method: 'POST', url: `/api/events/${otherEvent}/withdrawal-requests/bulk-preview`, payload: { ids: [id] },
    });
    expect(foreign.json()).toEqual([{ id, error: 'Withdrawal request not found.' }]);
    const foreignApply = await app.inject({
      method: 'POST', url: `/api/events/${otherEvent}/withdrawal-requests/bulk-approve`, payload: { selection: [reviewed] },
    });
    expect(foreignApply.json()).toEqual([{ id, error: 'Withdrawal request not found.' }]);

    setNow('2027-04-20T18:00:00Z');
    expect((await post('bulk-approve', { selection: [reviewed] })).json()).toEqual([
      { id, error: 'This request changed after the preview. Review it again.' },
    ]);
    expect(await entryStatus()).toBe('confirmed');
    const fresh = await preview();
    const selection = [fresh, { id: 'missing', fingerprint: fresh.fingerprint }];
    expect((await post('bulk-approve', { selection })).json()).toEqual([
      { id, approved: true }, { id: 'missing', error: 'Withdrawal request not found.' },
    ]);
    expect((await post('bulk-approve', { selection: [fresh] })).json()).toEqual([
      { id, error: 'This request was already approved.' },
    ]);
    expect(await entryStatus()).toBe('withdrawn');
    const order = (await app.inject({ url: `/api/orders/${orderId}` })).json();
    expect(order.entries[0].changes).toEqual([expect.objectContaining({ kind: 'withdraw', reason: 'Rider request: Moving away' })]);
    expect((await app.inject({ url: `/api/orders/${orderId}/refunds` })).json().refunds).toEqual([]);
    const db = openDb(databaseUrl);
    try {
      const audit = await db.get(`SELECT w.decided_by, w.entry_change_id, c.entry_id
        FROM withdrawal_requests w JOIN entry_changes c ON c.id = w.entry_change_id WHERE w.id = $1`, [id]);
      expect(audit).toMatchObject({ decided_by: expect.any(String), entry_change_id: expect.any(String), entry_id: order.entries[0].id });
    } finally {
      await db.close();
    }
  });

  it('declining keeps the entry and lets the rider ask again later', async () => {
    const { app, eventId, ask, entryStatus } = await setup();
    const request = (await ask('Schedule clash')).json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/decline`, payload: { reason: 'x' } })).statusCode).toBe(400);
    const declined = await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/decline`, payload: { reason: 'Withdrawals closed after the start list was sent' } });
    expect(declined.statusCode, declined.body).toBe(200);
    expect(declined.json()).toMatchObject({ status: 'declined', decisionReason: 'Withdrawals closed after the start list was sent' });
    expect(await entryStatus()).toBe('confirmed');
    expect((await ask('Schedule clash again', 'withdraw-request-0005')).statusCode).toBe(201);
    const list = (await app.inject({ url: `/api/events/${eventId}/withdrawal-requests` })).json<{ status: string }[]>();
    expect(list.map((r) => r.status)).toEqual(['open', 'declined']);
  });

  it('approving after the organizer transferred the entry is refused, so the new category is not withdrawn', async () => {
    const { app, eventId, entryId, ask, entryStatus, ev } = await setup();
    const request = (await ask('Leaving the 35+ race')).json<{ id: string }>();
    const target = ev.config.categories.find((c) => c.timingCode === 'CR-M35-34')!;
    const moved = await app.inject({ method: 'POST', url: `/api/order-entries/${entryId}/transfer`, payload: { toCategoryId: target.id, reason: 'Organizer moved the rider' } });
    expect(moved.statusCode, moved.body).toBe(200);
    const approve = await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/approve` });
    expect(approve.statusCode).toBe(409);
    expect(approve.json().error).toContain('moved to another category');
    expect(await entryStatus()).toBe('confirmed');
  });

  it('refuses a request sent from a preview of the category the entry has since left', async () => {
    const { app, entryId, rider, shown, ev } = await setup();
    const before = await shown();
    const target = ev.config.categories.find((c) => c.timingCode === 'CR-M35-34')!;
    expect((await app.inject({ method: 'POST', url: `/api/order-entries/${entryId}/transfer`, payload: { toCategoryId: target.id, reason: 'Organizer moved the rider' } })).statusCode).toBe(200);
    const stale = await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, headers: rider, payload: { clientRequestId: 'withdraw-request-moved', reason: 'Leaving', ...before } });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error).toContain('moved to another category since you looked');
    const after = await shown();
    expect(after.expectedCategoryId).toBe(target.id);
    expect((await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/withdrawal-requests`, headers: rider, payload: { clientRequestId: 'withdraw-request-moved-2', reason: 'Leaving', ...after } })).statusCode).toBe(201);
  });

  it('approving after the organizer already withdrew the entry is refused and leaves the request open', async () => {
    const databaseUrl = await testDatabaseUrl();
    const { app, eventId, entryId, ask } = await setup({ databaseUrl });
    const request = (await ask('Feeling unwell')).json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: `/api/order-entries/${entryId}/withdraw`, payload: { reason: 'Organizer withdrew first' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/approve` })).statusCode).toBe(409);
    const list = (await app.inject({ url: `/api/events/${eventId}/withdrawal-requests` })).json<{ id: string; status: string }[]>();
    expect(list).toEqual([expect.objectContaining({ id: request.id, status: 'open' })]);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/decline`, payload: { reason: 'Already withdrawn by the organizer' } })).statusCode).toBe(200);
    // The entry was not kept, so no "your entry was kept" email is recorded; the withdrawal's own notice told the rider.
    const db = openDb(databaseUrl);
    try {
      expect(await db.all(`SELECT id FROM email_messages WHERE kind = 'withdrawal_decline_notice'`)).toEqual([]);
      expect((await db.all(`SELECT id FROM email_messages WHERE kind = 'entry_change_notice'`))).toHaveLength(1);
    } finally {
      await db.close();
    }
  });

  it('declining records one notice for the rider, without the organizer\'s reason, and the sender delivers it', async () => {
    const send = vi.fn<EmailSender['send']>(async () => 're_decline');
    const sender: EmailSender = { mode: 'resend', from: 'sender@example.test', send };
    const databaseUrl = await testDatabaseUrl();
    const { app, eventId, ask } = await setup({ email: sender, databaseUrl });
    const request = (await ask('Schedule clash')).json<{ id: string }>();
    const reason = 'Private note: start list already sent to the timer';
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/decline`, payload: { reason } })).statusCode).toBe(200);
    const db = openDb(databaseUrl);
    try {
      const notices = await db.all<{ id: string; to_email: string; subject: string; body_text: string; status: string }>(
        `SELECT id, to_email, subject, body_text, status FROM email_messages WHERE kind = 'withdrawal_decline_notice'`,
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ to_email: RIDER_EMAIL, subject: 'Your withdrawal request', status: 'recorded' });
      expect(notices[0].body_text).toContain('kept your');
      expect(notices[0].body_text).not.toContain('Private note');
      // The worker sends rider notices oldest first; drain until the decline notice has gone out.
      const mailer = createMailer(db, sender, () => new Date('2027-03-01T18:00:00Z'));
      for (let i = 0; i < 5; i++) await mailer.dispatchNextRiderEmail();
      expect(send.mock.calls.map((call) => call[1])).toContain(notices[0].id);
      expect(send.mock.calls.find((call) => call[1] === notices[0].id)![0]).toMatchObject({ to: RIDER_EMAIL, subject: 'Your withdrawal request' });
      // Approving another request sends the existing entry-change notice, not a decline notice.
      const again = (await ask('Leaving after all', 'withdraw-request-0010')).json<{ id: string }>();
      expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${again.id}/approve` })).statusCode).toBe(200);
      expect((await db.all(`SELECT id FROM email_messages WHERE kind = 'withdrawal_decline_notice'`))).toHaveLength(1);
    } finally {
      await db.close();
    }
  });

  it('lists the categories an entry can move to, and a rider can ask to move; approval runs the organizer transfer', async () => {
    const databaseUrl = await testDatabaseUrl();
    const { app, eventId, orderId, entryId, rider, ask, ev, category } = await setup({ databaseUrl });
    const optionsRes = await app.inject({ url: `/api/rider/order-entries/${entryId}/transfer-options`, headers: rider });
    expect(optionsRes.statusCode, optionsRes.body).toBe(200);
    const { from, options } = optionsRes.json<{ from: { categoryId: string; amountPaidCents: number }; options: { categoryId: string; newPriceCents: number; differenceCents: number }[] }>();
    expect(from.categoryId).toBe(category.id);
    expect(options.map((o) => o.categoryId)).not.toContain(category.id);
    const target = ev.config.categories.find((c) => c.timingCode === 'CR-M35-34')!;
    const junior = ev.config.categories.find((c) => c.timingCode.includes('J'));
    if (junior) expect(options.map((o) => o.categoryId)).not.toContain(junior.id);
    const option = options.find((o) => o.categoryId === target.id)!;
    expect(option).toBeDefined();
    expect(option.differenceCents).toBe(option.newPriceCents - from.amountPaidCents);
    // Another account sees nothing.
    expect((await app.inject({ url: `/api/rider/order-entries/${entryId}/transfer-options`, headers: as('stranger@example.test') })).statusCode).toBe(404);

    const send = (body: Record<string, unknown>) => app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/transfer-requests`, headers: rider, payload: body });
    const base = { clientRequestId: 'transfer-request-0001', reason: 'Prefer the criterium', toCategoryId: target.id, expectedCategoryId: from.categoryId };
    // A changed price is refused so the rider can review it.
    const stale = await send({ ...base, clientRequestId: 'transfer-request-stale', expectedNewPriceCents: option.newPriceCents + 100 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toContain('has changed since you looked');
    const asked = await send({ ...base, expectedNewPriceCents: option.newPriceCents });
    expect(asked.statusCode, asked.body).toBe(201);
    expect(asked.json()).toMatchObject({ kind: 'transfer', status: 'open', policy: { transfer: { categoryId: target.id, newPriceCents: option.newPriceCents } } });
    // An exact retry returns the same request; the same id with different terms is refused; one open request per entry, of either kind.
    expect((await send({ ...base, expectedNewPriceCents: option.newPriceCents })).json().id).toBe(asked.json().id);
    expect((await send({ ...base, expectedNewPriceCents: option.newPriceCents + 1 })).statusCode).toBe(409);
    expect((await ask('Or just withdraw', 'withdraw-request-0020')).statusCode).toBe(409);

    const approved = await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${asked.json().id}/approve` });
    expect(approved.statusCode, approved.body).toBe(200);
    const order = (await app.inject({ url: `/api/orders/${orderId}` })).json<{ entries: { id: string; status: string; categoryId: string; changes: { kind: string; reason: string }[] }[] }>();
    const entry = order.entries.find((e) => e.id === entryId)!;
    expect(entry).toMatchObject({ status: 'confirmed', categoryId: target.id });
    expect(entry.changes).toEqual([expect.objectContaining({ kind: 'transfer', reason: 'Rider request: Prefer the criterium' })]);
    expect((await app.inject({ url: `/api/orders/${orderId}/refunds` })).json<{ refunds: unknown[] }>().refunds).toEqual([]);
  });

  it('declining a transfer request keeps the entry and the rider notice says it was not moved', async () => {
    const databaseUrl = await testDatabaseUrl();
    const { app, eventId, entryId, rider, ev } = await setup({ databaseUrl });
    const target = ev.config.categories.find((c) => c.timingCode === 'CR-M35-34')!;
    const { from, options } = (await app.inject({ url: `/api/rider/order-entries/${entryId}/transfer-options`, headers: rider })).json<{ from: { categoryId: string }; options: { categoryId: string; newPriceCents: number }[] }>();
    const option = options.find((o) => o.categoryId === target.id)!;
    const asked = await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/transfer-requests`, headers: rider, payload: {
      clientRequestId: 'transfer-request-decline', reason: 'Prefer the criterium', toCategoryId: target.id, expectedCategoryId: from.categoryId, expectedNewPriceCents: option.newPriceCents,
    } });
    expect(asked.statusCode, asked.body).toBe(201);
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${asked.json().id}/decline`, payload: { reason: 'The criterium field is reserved for locals' } })).statusCode).toBe(200);
    const decided = (await app.inject({ url: `/api/events/${eventId}/withdrawal-requests` })).json<{ kind: string; status: string; policy: { transfer?: { categoryName: string } } }[]>();
    expect(decided).toEqual([expect.objectContaining({ kind: 'transfer', status: 'declined', policy: expect.objectContaining({ transfer: expect.objectContaining({ categoryName: target.name }) }) })]);
    const db = openDb(databaseUrl);
    try {
      const notice = await db.get<{ subject: string; body_text: string }>(`SELECT subject, body_text FROM email_messages WHERE kind = 'withdrawal_decline_notice'`);
      expect(notice).toMatchObject({ subject: 'Your category change request' });
      expect(notice!.body_text).toContain(`did not move it to ${target.name}`);
      expect(notice!.body_text).not.toContain('reserved for locals');
    } finally {
      await db.close();
    }
  });

  it('refuses to approve a move after the target price changed, so the rider is not held to a difference they did not see', async () => {
    const { app, eventId, entryId, rider, ev } = await setup();
    const target = ev.config.categories.find((c) => c.timingCode === 'CR-M35-34')!;
    const { from, options } = (await app.inject({ url: `/api/rider/order-entries/${entryId}/transfer-options`, headers: rider })).json<{ from: { categoryId: string }; options: { categoryId: string; newPriceCents: number }[] }>();
    const option = options.find((o) => o.categoryId === target.id)!;
    const asked = await app.inject({ method: 'POST', url: `/api/rider/order-entries/${entryId}/transfer-requests`, headers: rider, payload: {
      clientRequestId: 'transfer-request-price', reason: 'Prefer the criterium', toCategoryId: target.id, expectedCategoryId: from.categoryId, expectedNewPriceCents: option.newPriceCents,
    } });
    expect(asked.statusCode, asked.body).toBe(201);
    // The organizer raises the criterium price and republishes while the request is open.
    const current = (await app.inject({ url: `/api/events/${eventId}` })).json<{ config: EventConfig; revision: number }>();
    const config = structuredClone(current.config);
    const changed = config.categories.find((c) => c.id === target.id)!;
    changed.pricing.baseCents += 500;
    expect((await app.inject({ method: 'PUT', url: `/api/events/${eventId}/config`, payload: { config, revision: current.revision } })).statusCode).toBe(200);
    expect((await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true, acknowledgeImpact: true })).statusCode).toBe(200);
    const approve = await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${asked.json().id}/approve` });
    expect(approve.statusCode, approve.body).toBe(409);
    expect(approve.json().error).toContain('price of the requested category changed');
    const order = (await app.inject({ url: `/api/rider/order-entries/${entryId}/withdrawal`, headers: rider })).json<{ preview: { categoryId: string } }>();
    expect(order.preview.categoryId).toBe(from.categoryId);
  });

  it('organizers see the decline email status and can retry it only when uncertain; other roles cannot', async () => {
    const send = vi.fn<EmailSender['send']>(async () => 're_decline_panel');
    const sender: EmailSender = { mode: 'resend', from: 'sender@example.test', send };
    const databaseUrl = await testDatabaseUrl();
    const { app, eventId, organizationId, ask } = await setup({ email: sender, databaseUrl });
    const request = (await ask('Schedule clash')).json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${request.id}/decline`, payload: { reason: 'Kept for the start list' } })).statusCode).toBe(200);
    const url = `/api/events/${eventId}/withdrawal-requests/${request.id}/notice-delivery`;
    const db = openDb(databaseUrl);
    try {
      expect((await app.inject({ url, headers: as('outsider@notice.test') })).statusCode).toBe(404);
      for (const [email, role] of [['finance@notice.test', 'finance'], ['manager@notice.test', 'registration_manager']]) {
        expect((await app.inject({ method: 'POST', url: `/api/organizations/${organizationId}/members`, payload: { email, role } })).statusCode).toBe(200);
      }
      expect((await app.inject({ url, headers: as('finance@notice.test') })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: `${url}/retry`, headers: as('finance@notice.test') })).statusCode).toBe(403);
      expect((await app.inject({ url, headers: as('manager@notice.test') })).json()).toEqual({ notice: { status: 'recorded', delivery: null, canRetry: false } });
      const recorded = await app.inject({ url });
      expect(recorded.headers['cache-control']).toBe('no-store');
      const refused = await app.inject({ method: 'POST', url: `${url}/retry` });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: 'This decline email cannot be retried now.' });
      await db.run(`UPDATE email_messages SET status = 'uncertain', sending_until = now() - interval '1 second' WHERE withdrawal_request_id = $1`, [request.id]);
      expect((await app.inject({ url })).json()).toEqual({ notice: { status: 'uncertain', delivery: null, canRetry: true } });
      const retried = await app.inject({ method: 'POST', url: `${url}/retry` });
      expect(retried.json()).toEqual({ notice: { status: 'sent', delivery: null, canRetry: false } });
      expect(send.mock.calls.filter((call) => call[0].subject === 'Your withdrawal request')).toHaveLength(1);
      // An approved request has no decline email to show.
      const another = (await ask('Leaving after all', 'withdraw-request-0011')).json<{ id: string }>();
      expect((await app.inject({ method: 'POST', url: `/api/events/${eventId}/withdrawal-requests/${another.id}/approve` })).statusCode).toBe(200);
      expect((await app.inject({ url: `/api/events/${eventId}/withdrawal-requests/${another.id}/notice-delivery` })).json()).toEqual({ notice: null });
    } finally {
      await db.close();
    }
  });
});
