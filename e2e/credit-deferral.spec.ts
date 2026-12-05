// @covers src/server/creditDeferral.ts
// @covers src/server/app.ts
// @covers src/server/db.ts
// @covers src/server/refunds.ts
import { creditDeferralExpiry } from '../src/server/creditDeferral';
import type { APIRequestContext } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';
import { expectedRiderOf } from './support/license';

// Fictional credit-based deferral: staff withdraw a cash-paid standalone entry and issue
// same-organization credit that expires 12 months after approval. The rider must acknowledge
// that the credit reserves no later place. Package entries are refused.

const PACKAGE_MESSAGE = 'Entries bought as part of a package need staff review before deferral. Only standalone entries can be deferred as credit.';
const CHECKED_IN_MESSAGE = 'The entry has already been checked in.';
const ACK_MESSAGE = 'Confirm that the credit reserves no place in a later event.';

type Category = { id: string; timingCode: string; raceId: string };
type Config = {
  categories: Category[];
  races: { id: string; dayId: string }[];
  days: { id: string; label: string }[];
  registration: { waiverVersion: string; directDeferralsEnabled?: boolean; bundles: { id: string; name: string }[] };
};
type Entry = { id: string; categoryId: string; dayId: string; amountPaidCents: number; status: string };
type PaidOrder = {
  id: string;
  totalCents: number;
  entries: Entry[];
  quote: { bundle: { id: string; name: string } | null };
};

function rider(email: string) {
  return {
    firstName: 'Fictional', lastName: 'Rider', email, team: '', racingAge: 40,
    licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
    emergencyContact: { name: 'Fictional Contact', phone: '555-555-0182' },
  };
}

function category(config: Config, timingCode: string) {
  const found = config.categories.find((item) => item.timingCode === timingCode);
  if (!found) throw new Error(`Missing ${timingCode}`);
  return found;
}

async function publishedDemo(page: Page, alter: (config: Config) => void = () => {}) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId, organizationId } = await created.json() as { eventId: string; organizationId: string };
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  alter(draft.config);
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  return { eventId, organizationId, eventUrl, config };
}

async function placeOrder(
  request: APIRequestContext,
  eventId: string,
  config: Config,
  email: string,
  key: string,
  timingCodes: string[],
  bundleId?: string,
  creditId?: string,
) {
  const headers = { Authorization: `Bearer test:${email}` };
  const ordered = await request.post(`/api/rider/events/${eventId}/orders`, {
    headers,
    data: {
      clientRequestId: key.slice(0, 64),
      selfRegistrationConfirmed: true,
      categoryIds: timingCodes.map((code) => category(config, code).id),
      ...(bundleId ? { bundleIntent: bundleId } : {}),
      ...(creditId ? { creditId } : {}),
      rider: rider(email),
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
    },
  });
  expect(ordered.status(), await ordered.text()).toBe(201);
  const held = await ordered.json() as { id: string };
  return { orderId: held.id, headers };
}

async function payOrder(request: APIRequestContext, orderId: string, headers: Record<string, string>, key: string) {
  const paid = await request.post(`/api/orders/${orderId}/payment`, {
    headers,
    data: { attemptId: `pay-${key}`.slice(0, 64), outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  const order = await (await request.get(`/api/orders/${orderId}`, { headers })).json() as PaidOrder;
  return order;
}

function creditUrl(entryId: string) {
  return `/api/rider/order-entries/${entryId}/demo-credit-deferral-requests`;
}

function ask(request: APIRequestContext, entryId: string, headers: Record<string, string>, expectedEntryCents: number, acknowledge = true) {
  return request.post(creditUrl(entryId), {
    headers,
    data: acknowledge ? { expectedEntryCents, acknowledgeCreditOnly: true } : { expectedEntryCents },
  });
}

async function checkInDay(request: APIRequestContext, eventUrl: string, orderId: string, dayId: string) {
  const batch = { dayId, orderIds: [orderId] };
  const plan = await request.post(`${eventUrl}/bibs/preview`, { data: batch });
  expect(plan.status(), await plan.text()).toBe(200);
  const { fingerprint } = await plan.json() as { fingerprint: string };
  const applied = await request.post(`${eventUrl}/bibs/apply`, { data: { ...batch, fingerprint } });
  expect(applied.status(), await applied.text()).toBe(200);
  const checked = await request.post(`${eventUrl}/check-in/${orderId}`, { data: { dayId } });
  expect(checked.status(), await checked.text()).toBe(200);
}

test('staff issue one 12-month credit after the rider acknowledges a cash-paid entry, and a decline leaves the entry in the race', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page, (draft) => {
    draft.registration.directDeferralsEnabled = true;
  });
  const riderEmail = `credit-deferral-rider-${eventId}@example.test`;
  const otherEmail = `credit-deferral-other-${eventId}@example.test`;
  const financeEmail = `credit-deferral-finance-${eventId}@example.test`;
  const managerEmail = `credit-deferral-manager-${eventId}@example.test`;
  const volunteerEmail = `credit-deferral-volunteer-${eventId}@example.test`;
  const strangerEmail = `credit-deferral-stranger-${eventId}@example.test`;
  for (const [email, role] of [[financeEmail, 'finance'], [managerEmail, 'registration_manager'], [volunteerEmail, 'check_in_volunteer']] as const) {
    expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email, role } })).status()).toBe(200);
  }
  const riderHeaders = { Authorization: `Bearer test:${riderEmail}` };
  const otherHeaders = { Authorization: `Bearer test:${otherEmail}` };
  const financeHeaders = { Authorization: `Bearer test:${financeEmail}` };
  const managerHeaders = { Authorization: `Bearer test:${managerEmail}` };
  const volunteerHeaders = { Authorization: `Bearer test:${volunteerEmail}` };
  const strangerHeaders = { Authorization: `Bearer test:${strangerEmail}` };

  const firstHeld = await placeOrder(page.request, eventId, config, riderEmail, `credit-deferral-a-${eventId}`, ['RR-M35-34']);
  const first = await payOrder(page.request, firstHeld.orderId, riderHeaders, `credit-deferral-a-${eventId}`);
  const entry = first.entries[0];
  expect(entry.amountPaidCents).toBe(first.totalCents);
  expect(first.quote.bundle).toBeNull();
  const queueUrl = `${eventUrl}/demo-credit-deferral-requests`;
  const requestOf = (headers: Record<string, string>, cents = entry.amountPaidCents, acknowledge = true) =>
    ask(page.request, entry.id, headers, cents, acknowledge);

  // Before any request, the status read says whether the entry can be deferred and for how much.
  const before = await page.request.get(creditUrl(entry.id), { headers: riderHeaders });
  expect(before.status(), await before.text()).toBe(200);
  expect(await before.json()).toMatchObject({ status: 'none', eligible: true, entryCents: entry.amountPaidCents, reason: null });
  const missingAck = await requestOf(riderHeaders, entry.amountPaidCents, false);
  expect(missingAck.status()).toBe(400);
  expect(JSON.stringify(await missingAck.json())).toContain(ACK_MESSAGE);
  const declinedAck = await page.request.post(creditUrl(entry.id), {
    headers: riderHeaders,
    data: { expectedEntryCents: entry.amountPaidCents, acknowledgeCreditOnly: false },
  });
  expect(declinedAck.status()).toBe(400);
  expect(JSON.stringify(await declinedAck.json())).toContain(ACK_MESSAGE);
  const staleAmount = await requestOf(riderHeaders, entry.amountPaidCents + 1);
  expect(staleAmount.status()).toBe(409);
  expect((await staleAmount.json()).error).toBe('The entry amount changed. Review it before requesting credit.');
  expect((await requestOf(otherHeaders)).status()).toBe(404);
  expect((await page.request.post(creditUrl(entry.id), { data: { expectedEntryCents: entry.amountPaidCents, acknowledgeCreditOnly: true } })).status()).toBe(403);

  const anonymous = await browser.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    const unsigned = await anonymous.request.post(creditUrl(entry.id), {
      data: { expectedEntryCents: entry.amountPaidCents, acknowledgeCreditOnly: true },
    });
    expect(unsigned.status()).toBe(401);
    expect((await unsigned.json()).error).toBe('Sign in to continue.');
  } finally {
    await anonymous.close();
  }

  const requested = await requestOf(riderHeaders);
  const requestedText = await requested.text();
  expect(requested.status(), requestedText).toBe(201);
  expect(requested.headers()['cache-control']).toBe('no-store');
  const requestId = (JSON.parse(requestedText) as { id: string }).id;
  expect(JSON.parse(requestedText)).toEqual({ id: expect.stringMatching(/^creditdefer_[0-9a-f]{12}$/), status: 'requested', entryCents: entry.amountPaidCents });
  expect((await requestOf(riderHeaders)).status()).toBe(409);

  const riderView = await page.request.get(creditUrl(entry.id), { headers: riderHeaders });
  expect(riderView.headers()['cache-control']).toBe('no-store');
  expect(await riderView.json()).toEqual({
    id: requestId, status: 'requested', entryCents: entry.amountPaidCents, requestedAt: expect.any(String),
    decisionAt: null, creditId: null, creditExpiresAt: null,
  });
  const queue = await page.request.get(queueUrl);
  expect(queue.headers()['cache-control']).toBe('no-store');
  expect(await queue.json()).toEqual([{
    id: requestId, sourceEntryId: entry.id, entryCents: entry.amountPaidCents, requestedAt: expect.any(String),
  }]);
  expect((await page.request.get(queueUrl, { headers: volunteerHeaders })).status()).toBe(403);
  expect((await page.request.get(queueUrl, { headers: strangerHeaders })).status()).toBe(404);

  const approveUrl = `${queueUrl}/${requestId}/approve`;
  const approve = (headers?: Record<string, string>) => page.request.post(approveUrl, { ...(headers ? { headers } : {}), data: { confirmNoSuitablePlace: true } });
  expect((await approve(riderHeaders)).status()).toBe(404);
  expect((await approve(managerHeaders)).status()).toBe(403);
  expect((await page.request.post(`${queueUrl}/${requestId}/decline`, {
    headers: financeHeaders,
    data: { reason: 'Fictional finance cannot decline' },
  })).status()).toBe(403);

  const approvalStart = new Date();
  const [firstApproval, secondApproval] = await Promise.all([approve(), approve()]);
  const approvalEnd = new Date();
  const firstText = await firstApproval.text();
  const secondText = await secondApproval.text();
  expect(firstApproval.status(), firstText).toBe(200);
  expect(secondApproval.status(), secondText).toBe(200);
  expect(firstApproval.headers()['cache-control']).toBe('no-store');
  const approved = JSON.parse(firstText) as { creditId: string; issuedCents: number; expiresAt: string };
  expect(JSON.parse(secondText)).toEqual(approved);
  expect(approved).toMatchObject({
    id: requestId, status: 'approved', issuedCents: entry.amountPaidCents, creditId: expect.stringMatching(/^credit_[0-9a-f]{12}$/),
  });
  // Expiry is exactly twelve calendar months after the recorded approval time (clamped at month end).
  const decided = await (await page.request.get(creditUrl(entry.id), { headers: riderHeaders })).json() as { decisionAt: string };
  expect(approved.expiresAt).toBe(creditDeferralExpiry(new Date(decided.decisionAt)).toISOString());
  expect(decided.decisionAt >= approvalStart.toISOString() && decided.decisionAt <= approvalEnd.toISOString()).toBe(true);
  const financeReplay = await approve(financeHeaders);
  expect(financeReplay.status(), await financeReplay.text()).toBe(200);
  expect(await financeReplay.json()).toEqual(approved);

  expect((await (await page.request.get(`/api/orders/${first.id}`, { headers: riderHeaders })).json()).entries[0].status).toBe('withdrawn');
  const credits = await page.request.get('/api/rider/demo-credits', { headers: riderHeaders });
  expect(await credits.json()).toEqual([{
    id: approved.creditId, organizationName: expect.any(String), issuedCents: entry.amountPaidCents,
    availableCents: entry.amountPaidCents, expiresAt: approved.expiresAt, expired: false,
  }]);
  expect((await credits.json())[0]).not.toHaveProperty('reason');
  expect(await (await page.request.get(creditUrl(entry.id), { headers: riderHeaders })).json()).toMatchObject({
    status: 'approved', creditId: approved.creditId, creditExpiresAt: approved.expiresAt,
  });
  expect(await (await page.request.get(queueUrl)).json()).toEqual([]);
  const cash = await page.request.post(`/api/orders/${first.id}/refunds`, {
    data: {
      entryId: entry.id, paymentRef: null, amountCents: 100,
      reason: 'Fictional cash after credit deferral', clientRequestId: `cash-after-credit-deferral-${eventId}`.slice(0, 64),
    },
  });
  expect(cash.status()).toBe(409);
  expect((await cash.json()).error).toBe('This purchase was already returned as credit. It cannot also be refunded in cash.');
  const funds = await (await page.request.get(`/api/orders/${first.id}/refunds`)).json() as {
    payments: { kind: string; amountCents: number; remainingCents: number }[];
  };
  expect(funds.payments).toEqual([expect.objectContaining({ kind: 'order', amountCents: first.totalCents, remainingCents: 0 })]);
  const orderCash = await page.request.post(`/api/orders/${first.id}/refunds`, {
    data: {
      entryId: null, paymentRef: null, amountCents: 100,
      reason: 'Fictional order cash after credit deferral',
      clientRequestId: `order-cash-after-credit-deferral-${eventId}`.slice(0, 64),
    },
  });
  expect(orderCash.status()).toBe(409);
  expect((await orderCash.json()).error).toBe('This purchase was already returned as credit. It cannot also be refunded in cash.');
  const lateDecline = await page.request.post(`${queueUrl}/${requestId}/decline`, { data: { reason: 'Fictional too late to decline' } });
  expect(lateDecline.status()).toBe(409);
  expect((await lateDecline.json()).error).toBe('This request was already approved.');
  expect(await (await page.request.get('/api/rider/demo-credits', { headers: riderHeaders })).json()).toHaveLength(1);

  const secondHeld = await placeOrder(page.request, eventId, config, riderEmail, `credit-deferral-b-${eventId}`, ['CR-M35-34']);
  const second = await payOrder(page.request, secondHeld.orderId, riderHeaders, `credit-deferral-b-${eventId}`);
  const secondEntry = second.entries[0];
  const secondRequest = await ask(page.request, secondEntry.id, riderHeaders, secondEntry.amountPaidCents);
  expect(secondRequest.status(), await secondRequest.text()).toBe(201);
  const secondId = (await secondRequest.json()).id as string;
  const declineUrl = `${queueUrl}/${secondId}/decline`;
  const reason = 'Fictional later event is available';
  expect((await page.request.post(declineUrl, { data: { reason: 'No' } })).status()).toBe(400);
  const declined = await page.request.post(declineUrl, { data: { reason } });
  expect(declined.status(), await declined.text()).toBe(200);
  expect(declined.headers()['cache-control']).toBe('no-store');
  expect(await declined.json()).toEqual({ id: secondId, status: 'declined' });
  expect(await (await page.request.post(declineUrl, { data: { reason } })).json()).toEqual({ id: secondId, status: 'declined' });
  const otherStaff = await page.request.post(declineUrl, { headers: managerHeaders, data: { reason } });
  expect(otherStaff.status()).toBe(409);
  expect((await otherStaff.json()).error).toBe('This request has already been declined.');
  const rewritten = await page.request.post(declineUrl, { data: { reason: 'A different fictional reason' } });
  expect(rewritten.status()).toBe(409);
  expect((await rewritten.json()).error).toBe('This request has already been declined.');
  const lateApproval = await page.request.post(`${queueUrl}/${secondId}/approve`, { data: { confirmNoSuitablePlace: true } });
  expect(lateApproval.status()).toBe(409);
  expect((await lateApproval.json()).error).toBe('This request was already declined.');
  expect((await (await page.request.get(`/api/orders/${second.id}`, { headers: riderHeaders })).json()).entries[0].status).toBe('confirmed');
  const declinedView = await (await page.request.get(creditUrl(secondEntry.id), { headers: riderHeaders })).json() as Record<string, unknown>;
  expect(declinedView).toMatchObject({ status: 'declined', creditId: null, creditExpiresAt: null, entryCents: secondEntry.amountPaidCents });
  expect(declinedView).not.toHaveProperty('declineReason');
  expect(declinedView).not.toHaveProperty('declinedBy');
  expect(await (await page.request.get(queueUrl)).json()).toEqual([]);
  expect(await (await page.request.get('/api/rider/demo-credits', { headers: riderHeaders })).json()).toHaveLength(1);
});

test('a package entry cannot be deferred as credit', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page, (draft) => {
    draft.registration.directDeferralsEnabled = true;
  });
  const bundle = config.registration.bundles[0];
  const packageEmail = `credit-deferral-package-${eventId}@example.test`;
  const packageHeaders = { Authorization: `Bearer test:${packageEmail}` };
  const held = await placeOrder(page.request, eventId, config, packageEmail, `credit-deferral-package-${eventId}`, ['RR-M35-34', 'CR-M35-34'], bundle.id);
  const order = await payOrder(page.request, held.orderId, packageHeaders, `credit-deferral-package-${eventId}`);
  expect(order.quote.bundle).toMatchObject({ id: bundle.id, name: 'Weekend omnium entry' });
  expect(order.entries).toHaveLength(2);
  for (const entry of order.entries) {
    expect(entry.amountPaidCents).toBeGreaterThan(0);
    expect(entry.amountPaidCents).toBeLessThan(order.totalCents);
    const refused = await ask(page.request, entry.id, packageHeaders, entry.amountPaidCents);
    expect(refused.status(), await refused.text()).toBe(409);
    expect((await refused.json()).error).toBe(PACKAGE_MESSAGE);
    expect((await (await page.request.get(`/api/orders/${order.id}`, { headers: packageHeaders })).json()).entries
      .find((row: Entry) => row.id === entry.id).status).toBe('confirmed');
  }
  expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([]);

  const aloneEmail = `credit-deferral-standalone-${eventId}@example.test`;
  const aloneHeaders = { Authorization: `Bearer test:${aloneEmail}` };
  const aloneHeld = await placeOrder(page.request, eventId, config, aloneEmail, `credit-deferral-standalone-${eventId}`, ['RR-M35-34']);
  const alone = await payOrder(page.request, aloneHeld.orderId, aloneHeaders, `credit-deferral-standalone-${eventId}`);
  expect(alone.quote.bundle).toBeNull();
  const requested = await ask(page.request, alone.entries[0].id, aloneHeaders, alone.entries[0].amountPaidCents);
  expect(requested.status(), await requested.text()).toBe(201);
  expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([
    expect.objectContaining({ sourceEntryId: alone.entries[0].id, entryCents: alone.entries[0].amountPaidCents }),
  ]);
});

test('a check-in blocks credit deferral only on that entry\'s race day', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page, (draft) => {
    draft.registration.directDeferralsEnabled = true;
    draft.registration.bundles = [];
  });
  const email = `credit-deferral-day-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const held = await placeOrder(page.request, eventId, config, email, `credit-deferral-day-${eventId}`, ['RR-M35-34', 'CR-M35-34']);
  const order = await payOrder(page.request, held.orderId, headers, `credit-deferral-day-${eventId}`);
  expect(order.quote.bundle).toBeNull();
  const saturday = order.entries.find((entry) => entry.categoryId === category(config, 'RR-M35-34').id);
  const sunday = order.entries.find((entry) => entry.categoryId === category(config, 'CR-M35-34').id);
  if (!saturday || !sunday) throw new Error('The weekend order needs one entry on each day');
  expect(saturday.dayId).not.toBe(sunday.dayId);
  expect(saturday.amountPaidCents).not.toBe(order.totalCents);

  const saturdayRequest = await ask(page.request, saturday.id, headers, saturday.amountPaidCents);
  expect(saturdayRequest.status(), await saturdayRequest.text()).toBe(201);
  const saturdayRequestId = (await saturdayRequest.json()).id as string;
  const shown = await expectedRiderOf(page.request, held.orderId);
  for (const entry of order.entries) {
    expect((await page.request.post(`/api/order-entries/${entry.id}/license-review`, { data: { expectedRider: shown } })).status()).toBe(200);
  }
  expect((await page.request.put(`${eventUrl}/bib-settings`, {
    data: { scope: 'weekend', ranges: [{ scope: 'weekend', first: 100, last: 199 }] },
  })).status()).toBe(200);
  await checkInDay(page.request, eventUrl, order.id, saturday.dayId);

  const blocked = await ask(page.request, saturday.id, headers, saturday.amountPaidCents);
  expect(blocked.status()).toBe(409);
  expect((await blocked.json()).error).toBe(CHECKED_IN_MESSAGE);
  const approval = await page.request.post(`${eventUrl}/demo-credit-deferral-requests/${saturdayRequestId}/approve`, { data: { confirmNoSuitablePlace: true } });
  expect(approval.status(), await approval.text()).toBe(409);
  expect((await approval.json()).error).toBe(CHECKED_IN_MESSAGE);

  const sundayRequest = await ask(page.request, sunday.id, headers, sunday.amountPaidCents);
  expect(sundayRequest.status(), await sundayRequest.text()).toBe(201);
  const sundayRequestId = (await sundayRequest.json()).id as string;
  const issued = await page.request.post(`${eventUrl}/demo-credit-deferral-requests/${sundayRequestId}/approve`, { data: { confirmNoSuitablePlace: true } });
  const issuedText = await issued.text();
  expect(issued.status(), issuedText).toBe(200);
  expect(JSON.parse(issuedText)).toMatchObject({ status: 'approved', issuedCents: sunday.amountPaidCents });

  const after = await (await page.request.get(`/api/orders/${order.id}`, { headers })).json() as PaidOrder;
  expect(after.entries.find((entry) => entry.id === saturday.id)?.status).toBe('confirmed');
  expect(after.entries.find((entry) => entry.id === sunday.id)?.status).toBe('withdrawn');
  const credits = await (await page.request.get('/api/rider/demo-credits', { headers })).json() as { issuedCents: number }[];
  expect(credits).toEqual([expect.objectContaining({ issuedCents: sunday.amountPaidCents })]);
});

test('credit deferral stays closed until the purchased registration allows it, and an unpaid or withdrawing entry is refused', async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page);
  const email = `credit-deferral-closed-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const held = await placeOrder(page.request, eventId, config, email, `credit-deferral-closed-${eventId}`, ['RR-M35-34']);
  const blocked = await payOrder(page.request, held.orderId, headers, `credit-deferral-closed-${eventId}`);
  const closedStatus = await page.request.get(creditUrl(blocked.entries[0].id), { headers });
  const closedStatusText = await closedStatus.text();
  expect(closedStatus.status(), closedStatusText).toBe(200);
  expect(JSON.parse(closedStatusText)).toEqual({
    status: 'none', eligible: false, entryCents: blocked.entries[0].amountPaidCents, reason: 'This purchase did not allow deferral.',
  });
  const closed = await ask(page.request, blocked.entries[0].id, headers, blocked.entries[0].amountPaidCents);
  expect(closed.status()).toBe(409);
  expect((await closed.json()).error).toBe('This purchase did not allow deferral.');

  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.directDeferralsEnabled = true;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const stillClosed = await ask(page.request, blocked.entries[0].id, headers, blocked.entries[0].amountPaidCents);
  expect(stillClosed.status()).toBe(409);
  expect((await stillClosed.json()).error).toBe('This purchase did not allow deferral.');

  const live = (await (await page.request.get(eventUrl)).json()).config as Config;
  const unpaidHeld = await placeOrder(page.request, eventId, live, email, `credit-deferral-unpaid-${eventId}`, ['CR-M35-34']);
  const unpaid = await (await page.request.get(`/api/orders/${unpaidHeld.orderId}`, { headers })).json() as PaidOrder;
  const unpaidAsk = await ask(page.request, unpaid.entries[0].id, headers, unpaid.quote.bundle ? 0 : unpaid.entries[0].amountPaidCents || unpaid.totalCents);
  expect(unpaidAsk.status()).toBe(409);
  expect((await unpaidAsk.json()).error).toBe('Only a paid, active entry can be deferred.');

  const openEmail = `credit-deferral-withdrawal-${eventId}@example.test`;
  const openHeaders = { Authorization: `Bearer test:${openEmail}` };
  const openHeld = await placeOrder(page.request, eventId, live, openEmail, `credit-deferral-withdrawal-${eventId}`, ['RR-M35-34']);
  const open = await payOrder(page.request, openHeld.orderId, openHeaders, `credit-deferral-withdrawal-${eventId}`);
  const preview = await page.request.get(`/api/rider/order-entries/${open.entries[0].id}/withdrawal`, { headers: openHeaders });
  expect(preview.status(), await preview.text()).toBe(200);
  const shown = (await preview.json()).preview as { categoryId: string; entitlement: { returnAs: string; amountCents: number } | null };
  const withdrawal = await page.request.post(`/api/rider/order-entries/${open.entries[0].id}/withdrawal-requests`, {
    headers: openHeaders,
    data: {
      clientRequestId: `credit-deferral-withdrawal-${open.entries[0].id}`.slice(0, 64),
      reason: 'Fictional change of plans',
      expectedCategoryId: shown.categoryId,
      expectedReturnAs: shown.entitlement?.returnAs ?? null,
      expectedAmountCents: shown.entitlement?.amountCents ?? null,
    },
  });
  expect(withdrawal.status(), await withdrawal.text()).toBe(201);
  const refused = await ask(page.request, open.entries[0].id, openHeaders, open.entries[0].amountPaidCents);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toBe('The rider has an open withdrawal or transfer request for this entry. Resolve it first.');
  expect((await (await page.request.get(`/api/orders/${open.id}`, { headers: openHeaders })).json()).entries[0].status).toBe('confirmed');
  expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([]);
});

const CONFIRM_MESSAGE = 'Confirm that no suitable later place is available.';
const CREDIT_PURCHASE_MESSAGE = 'This purchase used credit or a deferral. Settle it through that workflow instead.';
const RECONCILE_MESSAGE = 'Reconcile the original payment first.';

test('approval waits for staff to confirm no later place, and credit or a prior refund cannot be deferred', async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page, (draft) => {
    draft.registration.directDeferralsEnabled = true;
  });
  const email = `credit-deferral-refused-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const queueUrl = `${eventUrl}/demo-credit-deferral-requests`;

  const held = await placeOrder(page.request, eventId, config, email, `credit-deferral-confirm-${eventId}`, ['RR-M35-34']);
  const order = await payOrder(page.request, held.orderId, headers, `credit-deferral-confirm-${eventId}`);
  const requested = await ask(page.request, order.entries[0].id, headers, order.entries[0].amountPaidCents);
  expect(requested.status(), await requested.text()).toBe(201);
  const requestId = (await requested.json()).id as string;
  const approveUrl = `${queueUrl}/${requestId}/approve`;
  for (const data of [{}, { confirmNoSuitablePlace: false }]) {
    const refused = await page.request.post(approveUrl, { data });
    expect(refused.status(), await refused.text()).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain(CONFIRM_MESSAGE);
  }
  const extra = await page.request.post(approveUrl, { data: { confirmNoSuitablePlace: true, note: 'Fictional extra' } });
  expect(extra.status(), await extra.text()).toBe(400);
  expect((await extra.json()).error).toBe('Some fields are not valid.');
  const unknown = await page.request.post(`${queueUrl}/creditdefer_missing/approve`, { data: { confirmNoSuitablePlace: true } });
  expect(unknown.status()).toBe(404);
  expect((await unknown.json()).error).toBe('Credit deferral request not found.');
  expect((await (await page.request.get(`/api/orders/${order.id}`, { headers })).json()).entries[0].status).toBe('confirmed');
  expect(await (await page.request.get(queueUrl)).json()).toEqual([expect.objectContaining({ id: requestId })]);
  expect(await (await page.request.get('/api/rider/demo-credits', { headers })).json()).toEqual([]);

  const refundedHeld = await placeOrder(page.request, eventId, config, email, `credit-deferral-refunded-${eventId}`, ['CR-M35-34']);
  const refunded = await payOrder(page.request, refundedHeld.orderId, headers, `credit-deferral-refunded-${eventId}`);
  const partial = await page.request.post(`/api/orders/${refunded.id}/refunds`, {
    data: {
      clientRequestId: `credit-deferral-partial-${eventId}`.slice(0, 64),
      paymentRef: null,
      entryId: refunded.entries[0].id,
      amountCents: 100,
      reason: 'Fictional partial refund',
    },
  });
  expect(partial.status(), await partial.text()).toBe(200);
  const afterRefund = await ask(page.request, refunded.entries[0].id, headers, refunded.entries[0].amountPaidCents);
  expect(afterRefund.status()).toBe(409);
  expect((await afterRefund.json()).error).toBe(RECONCILE_MESSAGE);
  expect((await (await page.request.get(`/api/orders/${refunded.id}`, { headers })).json()).entries[0].status).toBe('confirmed');

  const issued = await page.request.post(`${eventUrl}/demo-credits`, {
    data: {
      requestId: `credit-deferral-grant-${eventId}`.slice(0, 120),
      recipientOrderId: order.id,
      cents: order.entries[0].amountPaidCents,
      expiresAt: '2030-10-01T00:00:00Z',
      reason: 'Fictional credit for a later purchase',
    },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const creditId = (await issued.json()).id as string;
  const fundedHeld = await placeOrder(page.request, eventId, config, email, `credit-deferral-funded-${eventId}`, ['RR-D23'], undefined, creditId);
  const funded = await payOrder(page.request, fundedHeld.orderId, headers, `credit-deferral-funded-${eventId}`);
  expect(funded.entries[0].amountPaidCents).toBeGreaterThan(0);
  const fundedStatus = await page.request.get(creditUrl(funded.entries[0].id), { headers });
  const fundedStatusText = await fundedStatus.text();
  expect(fundedStatus.status(), fundedStatusText).toBe(200);
  expect(JSON.parse(fundedStatusText)).toEqual({
    status: 'none', eligible: false, entryCents: funded.entries[0].amountPaidCents, reason: CREDIT_PURCHASE_MESSAGE,
  });
  const fundedAsk = await ask(page.request, funded.entries[0].id, headers, funded.entries[0].amountPaidCents);
  expect(fundedAsk.status(), await fundedAsk.text()).toBe(409);
  expect((await fundedAsk.json()).error).toBe(CREDIT_PURCHASE_MESSAGE);
  expect((await (await page.request.get(`/api/orders/${funded.id}`, { headers })).json()).entries[0].status).toBe('confirmed');
  expect(await (await page.request.get(queueUrl)).json()).toEqual([expect.objectContaining({ id: requestId })]);
});
