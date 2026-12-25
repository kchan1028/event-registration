// @covers src/web/RiderTransferOffer.tsx
// @covers src/web/Register.tsx
// @covers src/web/RiderTransferRecipient.tsx
// @covers src/web/App.tsx
// @covers src/web/api.ts
// @covers src/server/riderTransfers.ts
// @covers src/server/liveRiderEntry.ts
// @covers src/server/app.ts
// @covers src/server/db.ts
// @covers src/server/orders.ts
// @covers src/server/creditIssuance.ts
// @covers src/server/creditDeferral.ts
// @covers src/shared/schema.ts
// @covers src/server/deferralSettlement.ts
// @covers src/shared/checkout.ts
// @covers src/shared/categoryExtras.ts
// @covers src/server/withdrawalRequests.ts
// @covers src/server/emergencyContacts.ts
// @covers src/server/cancellationClosure.ts
// @covers src/server/identity.ts
import type { APIRequestContext } from '@playwright/test';
import { openDb } from '../src/server/db';
import type { EventConfig } from '../src/shared/schema';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';
import { expectedRiderOf } from './support/license';

const RECIPIENT = 'next.rider@example.test';
const WEEK_MS = 7 * 86_400_000;

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';

type OfferView = { id: string; recipientEmail: string; token: string; offeredAt: string; expiresAt: string };
type TransferStatus = { offer: OfferView | null; canOffer: boolean; reasons: string[] };
type EntryView = {
  id: string; categoryId: string; status: string; dayId: string; raceId: string;
  licenseReviewed: boolean; licenseReviewNote: string | null; amountPaidCents: number;
  changes: { id: string; reason: string }[];
};
type OrderView = {
  id: string; status: string; totalCents: number; checkInCode: string | null;
  rider: { firstName: string; email: string };
  entries: EntryView[];
  corrections: { reason: string }[];
  addenda: { categoryId: string; title: string }[];
};
type TransferLinkView = {
  status: string; eventId: string; eventName: string; expiresAt: string; waiverVersion: string;
  publishedVersion: number;
  categories: { id: string; name: string }[];
};
type TransferAudit = {
  id: string; orderId: string; recipientEmail: string;
  previous: {
    rider_json: { firstName?: string; emergencyContact?: unknown };
    corrections: { reason: string }[];
    entryChanges: { id: string; reason: string }[];
  };
};

test('a rider offers a paid registration once and a repeated cancel leaves the newer offer open', { tag: '@smoke' }, async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const riderEmail = `transfer-offer-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${riderEmail}` };
  const held = await placeOrder(api, eventId, (await currentConfig(api, eventUrl)), riderEmail, ['RR-M35-34'], false);

  const disabled = await transferStatus(api, held.id, headers);
  expect(disabled).toEqual({
    offer: null,
    canOffer: false,
    reasons: ['This event does not allow transfers to another rider. Contact the organizer.'],
  });
  const refused = await offerTransfer(api, held.id, headers);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toContain('does not allow transfers');

  // Demo registration opens in 2027. Transfer reads windowState and ignores demoIgnoreWindows.
  await publishChange(api, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const unpaid = await offerTransfer(api, held.id, headers);
  expect(unpaid.status()).toBe(409);
  expect((await unpaid.json()).error).toBe('Only a paid registration can be transferred.');

  const paid = await pay(api, held.id, headers);
  expect(await transferStatus(api, paid.id, headers)).toEqual({ offer: null, canOffer: true, reasons: [] });
  expect((await offerTransfer(api, paid.id, headers, { recipientEmail: RECIPIENT })).status()).toBe(400);
  expect((await offerTransfer(api, paid.id, headers, { recipientEmail: 'not-an-email', acknowledgeHandover: true })).status()).toBe(400);
  expect((await offerTransfer(api, paid.id, headers, { recipientEmail: RECIPIENT, acknowledgeHandover: true, note: 'not a field' })).status()).toBe(400);
  const ownEmail = await offerTransfer(api, paid.id, headers, { recipientEmail: `  ${riderEmail.toUpperCase()} `, acknowledgeHandover: true });
  expect(ownEmail.status()).toBe(422);
  expect((await ownEmail.json()).error).toContain('not your own');
  expect(await transferStatus(api, paid.id, headers)).toEqual({ offer: null, canOffer: true, reasons: [] });

  const before = await getOrder(api, paid.id, headers);
  const made = await offerTransfer(api, paid.id, headers, { recipientEmail: '  Next.Rider@Example.test ', acknowledgeHandover: true });
  expect(made.status(), await made.text()).toBe(201);
  expect(made.headers()['cache-control']).toBe('no-store');
  const offer = (await made.json()) as OfferView;
  expect(offer.recipientEmail).toBe(RECIPIENT);
  expect(offer.token.length).toBeGreaterThan(10);
  expect(Math.abs(Date.parse(offer.expiresAt) - Date.parse(offer.offeredAt) - WEEK_MS)).toBeLessThanOrEqual(5000);
  const duplicate = await offerTransfer(api, paid.id, headers);
  expect(duplicate.status()).toBe(409);
  expect((await duplicate.json()).error).toContain('already has an open transfer offer');
  expect(await transferStatus(api, paid.id, headers)).toEqual({ offer, canOffer: false, reasons: [] });

  const stranger = { Authorization: 'Bearer test:stranger-transfer@example.test' };
  expect((await api.get(`/api/rider/orders/${paid.id}/transfer`, { headers: stranger })).status()).toBe(404);
  expect((await offerTransfer(api, paid.id, stranger)).status()).toBe(404);
  const organizerCancel = await cancelTransfer(api, paid.id, offer.id);
  expect(organizerCancel.status()).toBe(403);
  expect((await organizerCancel.json()).error).toBe('Only the rider or a current authorized guardian can do this.');
  expect((await transferStatus(api, paid.id, headers)).offer?.id).toBe(offer.id);

  const after = await getOrder(api, paid.id, headers);
  expect(after.status).toBe('confirmed');
  expect(after.totalCents).toBe(before.totalCents);
  expect(after.rider.email).toBe(riderEmail);
  expect(after.entries.map((entry) => ({ id: entry.id, status: entry.status }))).toEqual(
    before.entries.map((entry) => ({ id: entry.id, status: entry.status })),
  );

  expect(await (await cancelTransfer(api, paid.id, offer.id, headers)).json()).toEqual({ cancelled: true });
  expect((await transferStatus(api, paid.id, headers)).offer).toBeNull();
  const again = await offerTransfer(api, paid.id, headers);
  expect(again.status(), await again.text()).toBe(201);
  const newer = (await again.json()) as OfferView;
  expect(newer.id).not.toBe(offer.id);
  expect(newer.token).not.toBe(offer.token);
  expect(await (await cancelTransfer(api, paid.id, offer.id, headers)).json()).toEqual({ cancelled: true });
  expect((await transferStatus(api, paid.id, headers)).offer).toMatchObject({ id: newer.id });
  expect((await cancelTransfer(api, paid.id, 'rt_unknown', headers)).status()).toBe(404);
  expect(await (await cancelTransfer(api, paid.id, newer.id, headers)).json()).toEqual({ cancelled: true });
  expect(await (await cancelTransfer(api, paid.id, newer.id, headers)).json()).toEqual({ cancelled: true });
  expect(await transferStatus(api, paid.id, headers)).toEqual({ offer: null, canOffer: true, reasons: [] });
});

test('only an active entry registration window blocks a transfer offer', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const crit = categoryByTiming(config, 'CR-M35-34');
  const riderEmail = `transfer-window-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${riderEmail}` };
  const order = await placeOrder(api, eventId, config, riderEmail, [road.id, crit.id], true);
  const critEntry = order.entries.find((entry) => entry.categoryId === crit.id);
  const roadEntry = order.entries.find((entry) => entry.categoryId === road.id);
  expect(critEntry?.id).toBeTruthy();
  expect(roadEntry?.id).toBeTruthy();
  const scratched = await api.post(`/api/order-entries/${critEntry!.id}/withdraw`, { data: { reason: 'Fictional crit scratch before the transfer' } });
  expect(scratched.status(), await scratched.text()).toBe(200);

  await closeWindow(api, eventUrl, crit.id);
  const offered = await offerTransfer(api, order.id, headers);
  expect(offered.status(), await offered.text()).toBe(201);
  expect(await (await cancelTransfer(api, order.id, ((await offered.json()) as OfferView).id, headers)).json()).toEqual({ cancelled: true });

  await closeWindow(api, eventUrl, road.id);
  const closed = await offerTransfer(api, order.id, headers);
  expect(closed.status()).toBe(409);
  expect((await closed.json()).error).toContain('Registration has closed');
  const blocked = await transferStatus(api, order.id, headers);
  expect(blocked.offer).toBeNull();
  expect(blocked.canOffer).toBe(false);
  expect(blocked.reasons).toEqual([expect.stringContaining('Registration has closed')]);

  const last = await api.post(`/api/order-entries/${roadEntry!.id}/withdraw`, { data: { reason: 'Fictional road scratch before the transfer' } });
  expect(last.status(), await last.text()).toBe(200);
  const empty = await offerTransfer(api, order.id, headers);
  expect(empty.status()).toBe(409);
  expect((await empty.json()).error).toBe('This registration has no active entry to transfer.');
});

test('a check-in or a locked start list blocks a transfer offer', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const riderEmail = `transfer-block-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${riderEmail}` };
  const order = await placeOrder(api, eventId, config, riderEmail, [road.id], true);
  const entry = order.entries[0];

  // An open or closed withdrawal request is covered by its own test below.
  expect(await transferStatus(api, order.id, headers)).toEqual({ offer: null, canOffer: true, reasons: [] });

  const reviewed = await api.post(`/api/order-entries/${entry.id}/license-review`, { data: { note: 'Fictional license review for a transfer offer', expectedRider: await expectedRiderOf(api, order.id) } });
  expect(reviewed.status(), await reviewed.text()).toBe(200);
  const bibs = await api.put(`${eventUrl}/bib-settings`, { data: { scope: 'weekend', ranges: [{ scope: 'weekend', first: 100, last: 199 }] } });
  expect(bibs.status(), await bibs.text()).toBe(200);
  const batch = { dayId: entry.dayId, orderIds: [order.id] };
  const plan = await api.post(`${eventUrl}/bibs/preview`, { data: batch });
  expect(plan.status(), await plan.text()).toBe(200);
  const applied = await api.post(`${eventUrl}/bibs/apply`, { data: { ...batch, fingerprint: (await plan.json()).fingerprint } });
  expect(applied.status(), await applied.text()).toBe(200);
  const checked = await api.post(`${eventUrl}/check-in/${order.id}`, { data: { dayId: entry.dayId } });
  expect(checked.status(), await checked.text()).toBe(200);
  const checkedIn = await offerTransfer(api, order.id, headers);
  expect(checkedIn.status()).toBe(409);
  expect((await checkedIn.json()).error).toContain('already checked in');
  const undone = await api.post(`${eventUrl}/check-in/${order.id}/undo`, { data: { dayId: entry.dayId, reason: 'Fictional mistaken check-in' } });
  expect(undone.status(), await undone.text()).toBe(200);
  expect(await transferStatus(api, order.id, headers)).toMatchObject({ offer: null, canOffer: true, reasons: [] });

  const locked = await api.post(`${eventUrl}/start-lists/${road.raceId}/lock`);
  expect(locked.status(), await locked.text()).toBe(201);
  const startList = await offerTransfer(api, order.id, headers);
  expect(startList.status()).toBe(409);
  expect((await startList.json()).error).toContain('start list');
});

test('an approved direct deferral blocks a transfer of either linked registration', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.directDeferralsEnabled = true;
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const later = await publishCopy(api, eventUrl, 'Fictional Later Transfer Destination', (draft) => {
    shiftDays(draft, 40);
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const sourceFirst = [...config.days].map((day) => day.date).sort()[0];
  const laterFirst = [...later.config.days].map((day) => day.date).sort()[0];
  expect(sourceFirst < laterFirst).toBe(true);

  const riderEmail = `transfer-defer-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${riderEmail}` };
  const source = await placeOrder(api, eventId, config, riderEmail, [categoryByTiming(config, 'RR-M35-34').id], true, true);
  const laterCategory = categoryByTiming(later.config, 'RR-M35-34');
  const input = { eventId: later.id, categoryId: laterCategory.id, racingAge: 40 };
  const preview = await api.post(`/api/rider/order-entries/${source.entries[0].id}/demo-deferral-preview`, { headers, data: input });
  expect(preview.status(), await preview.text()).toBe(200);
  const requested = await api.post(`/api/rider/order-entries/${source.entries[0].id}/demo-deferral-requests`, { headers, data: {
    ...input,
    expectedEntryCents: (await preview.json()).sourceEntryCents,
    waiver: { version: later.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
  } });
  expect(requested.status(), await requested.text()).toBe(201);
  const pendingTransfer = await offerTransfer(api, source.id, headers);
  expect(pendingTransfer.status()).toBe(409);
  expect((await pendingTransfer.json()).error).toContain('open deferral');
  expect(await transferStatus(api, source.id, headers)).toMatchObject({
    offer: null,
    canOffer: false,
    reasons: [expect.stringContaining('open deferral')],
  });
  const approved = await api.post(`${eventUrl}/demo-deferral-requests/${(await requested.json()).id}/approve`);
  expect(approved.status(), await approved.text()).toBe(200);
  const destinationEntryId = (await approved.json()).destinationEntryId as string;

  const destinationOrders = (await (await api.get(`/api/events/${later.id}/orders`)).json()) as OrderView[];
  expect(destinationOrders).toHaveLength(1);
  const destinationId = destinationOrders[0].id;
  const destinationOffer = await offerTransfer(api, destinationId, headers);
  expect(destinationOffer.status()).toBe(409);
  expect((await destinationOffer.json()).error).toContain('part of a deferral');
  expect(await transferStatus(api, destinationId, headers)).toMatchObject({
    offer: null,
    canOffer: false,
    reasons: [expect.stringContaining('part of a deferral')],
  });

  const sourceId = await findOrderId(api, eventId, riderEmail);
  const sourceOffer = await offerTransfer(api, sourceId, headers);
  expect(sourceOffer.status()).toBe(409);
  expect((await sourceOffer.json()).error).toContain('part of a deferral');

  const destination = await getOrder(api, destinationId, headers);
  expect(destination.status).toBe('confirmed');
  expect(destination.rider.email).toBe(riderEmail);
  expect(destination.entries.map((entry) => ({ id: entry.id, status: entry.status }))).toEqual([
    { id: destinationEntryId, status: 'confirmed' },
  ]);
});

test('a junior registration cannot be offered, including by the guardian who manages it', { tag: '@smoke' }, async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const parent = `transfer-guardian-${eventId}@example.test`;
  const juniorEmail = `transfer-junior-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${parent}` };
  const created = await api.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: `xfer-junior-${eventId}`.slice(0, 64),
    categoryIds: [categoryByTiming(config, 'RR-J1516').id],
    rider: {
      firstName: 'Sam', lastName: 'Fictional', email: '', team: '', racingAge: 16, licenseCategory: null, licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: { name: 'Pat Fictional', relationship: 'Parent', email: parent, phone: '' },
      emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Fictional', signerRole: 'guardian' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const paid = await pay(api, ((await created.json()) as OrderView).id, headers);
  const [profile] = await (await api.get('/api/rider/juniors', { headers })).json() as { id: string }[];
  expect((await api.post(`/api/rider/juniors/${profile.id}/viewer`, { headers, data: { email: juniorEmail } })).ok()).toBe(true);

  const juniorHeaders = { Authorization: `Bearer test:${juniorEmail}` };
  expect((await api.get(`/api/rider/orders/${paid.id}/transfer`, { headers: juniorHeaders })).status()).toBe(404);
  expect((await offerTransfer(api, paid.id, juniorHeaders)).status()).toBe(404);
  const blocked = await transferStatus(api, paid.id, headers);
  expect(blocked).toMatchObject({ offer: null, canOffer: false, reasons: ['A junior registration cannot be transferred here. Contact the organizer.'] });
  const refused = await offerTransfer(api, paid.id, headers);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toBe('A junior registration cannot be transferred here. Contact the organizer.');
  const after = await getOrder(api, paid.id, headers);
  expect(after.status).toBe('confirmed');
  expect(after.rider.email).toBe('');
  expect(after.entries.map((entry) => entry.status)).toEqual(['confirmed']);
});

test('an open credit deferral request blocks a transfer offer until staff decline it', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.directDeferralsEnabled = true;
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const riderEmail = `transfer-credit-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${riderEmail}` };
  const order = await placeOrder(api, eventId, config, riderEmail, ['RR-M35-34'], true, true);
  const entry = order.entries[0] as EntryView & { amountPaidCents: number };
  const asked = await api.post(`/api/rider/order-entries/${entry.id}/demo-credit-deferral-requests`, {
    headers,
    data: { expectedEntryCents: entry.amountPaidCents, acknowledgeCreditOnly: true },
  });
  expect(asked.status(), await asked.text()).toBe(201);
  const blocked = await offerTransfer(api, order.id, headers);
  expect(blocked.status()).toBe(409);
  expect((await blocked.json()).error).toContain('open deferral');
  expect(await transferStatus(api, order.id, headers)).toMatchObject({
    offer: null,
    canOffer: false,
    reasons: [expect.stringContaining('open deferral')],
  });

  const declined = await api.post(`${eventUrl}/demo-credit-deferral-requests/${(await asked.json()).id}/decline`, {
    data: { reason: 'Fictional credit request declined' },
  });
  expect(declined.status(), await declined.text()).toBe(200);
  expect(await transferStatus(api, order.id, headers)).toEqual({ offer: null, canOffer: true, reasons: [] });
  const made = await offerTransfer(api, order.id, headers);
  expect(made.status(), await made.text()).toBe(201);
  const after = await getOrder(api, order.id, headers);
  expect(after.status).toBe('confirmed');
  expect(after.rider.email).toBe(riderEmail);
  expect(after.entries.map((item) => ({ id: item.id, status: item.status }))).toEqual([{ id: entry.id, status: 'confirmed' }]);
});

test('the named rider accepts the offer and the sender loses the registration', { tag: '@smoke' }, async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-accept-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const recipient = { Authorization: `Bearer test:${RECIPIENT}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const before = await getOrder(api, order.id, sender);
  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const link = `/api/rider/transfers/${offer.token}`;

  // Anyone except the named account learns nothing, including from a body the server has not read yet.
  const stranger = { Authorization: 'Bearer test:stranger-accept@example.test' };
  expect((await api.get(link, { headers: stranger })).status()).toBe(404);
  expect((await api.post(`${link}/accept`, { headers: stranger, data: { junk: true } })).status()).toBe(404);
  expect((await api.get(link, { headers: sender })).status()).toBe(404);
  expect((await api.get(link)).status()).toBe(404);
  const opened = await api.get(link, { headers: recipient });
  expect(opened.status(), await opened.text()).toBe(200);
  expect(opened.headers()['cache-control']).toBe('no-store');
  expect(await opened.json()).toEqual({
    status: 'open',
    eventId,
    eventName: config.event.name,
    expiresAt: offer.expiresAt,
    waiverVersion: config.registration.waiverVersion,
    publishedVersion: (await eventBodyVersion(api, eventUrl)),
    categories: [{ id: road.id, name: road.name }],
  } satisfies TransferLinkView);

  const refused = await acceptTransfer(api, offer.token, config, [road.id], {
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Someone Else', signerRole: 'rider' },
  });
  expect(refused.status()).toBe(422);
  const stale = await acceptTransfer(api, offer.token, config, ['cat_other']);
  expect(stale.status()).toBe(409);
  expect((await stale.json()).error).toContain('changed since you opened');
  const unchanged = await getOrder(api, order.id, sender);
  expect(unchanged.rider.email).toBe(senderEmail);
  expect(unchanged.checkInCode).toBe(before.checkInCode);
  expect(unchanged.totalCents).toBe(before.totalCents);

  const done = await acceptTransfer(api, offer.token, config, [road.id]);
  expect(done.status(), await done.text()).toBe(200);
  expect(done.headers()['cache-control']).toBe('no-store');
  const accepted = await done.json();
  expect(accepted).toEqual({ orderId: order.id, accepted: true });
  expect(await (await acceptTransfer(api, offer.token, config, [road.id])).json()).toEqual(accepted);

  // The sender is not an organizer, so the registration disappears instead of turning into a 403.
  expect((await api.get(`/api/orders/${order.id}`, { headers: sender })).status()).toBe(404);
  expect((await api.get(`/api/rider/orders/${order.id}/transfer`, { headers: sender })).status()).toBe(404);
  expect((await api.post(`/api/orders/${order.id}/payment`, { headers: sender, data: { attemptId: `xfer-again-${order.id}`.slice(0, 64), outcome: 'success' } })).status()).toBe(404);
  expect((await api.get(`/api/rider/orders/${order.id}/transfer`)).status()).toBe(403);

  const after = await getOrder(api, order.id, recipient);
  expect(after).toMatchObject({ status: 'confirmed', totalCents: before.totalCents, rider: { firstName: 'Next', email: RECIPIENT } });
  // The sender had a real code, so this proves acceptance replaced an existing credential.
  expect(before.checkInCode).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
  expect(after.checkInCode).toBeTruthy();
  expect(after.checkInCode).not.toBe(before.checkInCode);
  expect(after.entries.map((entry) => ({ id: entry.id, status: entry.status, amountPaidCents: entry.amountPaidCents }))).toEqual(
    before.entries.map((entry) => ({ id: entry.id, status: entry.status, amountPaidCents: entry.amountPaidCents })),
  );
  const organizer = await getOrder(api, order.id);
  expect(organizer.checkInCode).toBe(after.checkInCode);
  expect(organizer.rider.email).toBe(RECIPIENT);
  const listed = (await (await api.get('/api/rider/registrations', { headers: recipient })).json()) as OrderView[];
  expect(listed.some((row) => row.id === order.id)).toBe(true);
  const senderList = (await (await api.get('/api/rider/registrations', { headers: sender })).json()) as OrderView[];
  expect(senderList.some((row) => row.id === order.id)).toBe(false);
  expect(await (await api.get(link, { headers: recipient })).json()).toMatchObject({ status: 'accepted', categories: [], eventId });
});

test('acceptance hides the previous rider corrections and blocks turning the entry into credit', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    draft.registration.directDeferralsEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-hide-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const recipient = { Authorization: `Bearer test:${RECIPIENT}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const entry = order.entries[0];
  const reviewed = await api.post(`/api/order-entries/${entry.id}/license-review`, { data: { note: 'Fictional review of the rider who is leaving', expectedRider: await expectedRiderOf(api, order.id) } });
  expect(reviewed.status(), await reviewed.text()).toBe(200);
  const corrected = await api.post(`/api/orders/${order.id}/rider-corrections`, { data: { changes: { phone: '555-555-0102' }, reason: 'Fictional earlier fix' } });
  expect(corrected.status(), await corrected.text()).toBe(200);
  const before = await getOrder(api, order.id);
  expect(before.entries[0].licenseReviewed).toBe(true);
  expect(before.corrections.map((row) => row.reason)).toEqual(['Fictional earlier fix']);

  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const done = await acceptTransfer(api, offer.token, config, [road.id]);
  expect(done.status(), await done.text()).toBe(200);

  const recipientOrder = await getOrder(api, order.id, recipient);
  const organizerOrder = await getOrder(api, order.id);
  expect(recipientOrder.corrections).toEqual([]);
  expect(organizerOrder.corrections).toEqual([]);
  expect(organizerOrder.entries[0].licenseReviewed).toBe(false);
  expect(organizerOrder.entries[0].licenseReviewNote).toBeNull();
  const listed = (await (await api.get('/api/rider/registrations', { headers: recipient })).json()) as OrderView[];
  expect(listed.find((row) => row.id === order.id)?.corrections).toEqual([]);

  const db = openDb(DATABASE_URL);
  try {
    expect(await db.get('SELECT 1 AS ok FROM rider_corrections WHERE order_id = $1 AND reason = $2', [order.id, 'Fictional earlier fix'])).toBeTruthy();
    const record = await db.get<{ previous_json: { check_in_code: string; corrections: { reason: string }[] } }>(
      'SELECT previous_json FROM rider_transfers WHERE id = $1', [offer.id]);
    expect(record?.previous_json.check_in_code).toBe(before.checkInCode);
    expect(record?.previous_json.corrections).toEqual([expect.objectContaining({ reason: 'Fictional earlier fix' })]);
  } finally {
    await db.close();
  }

  const later = await api.post(`/api/orders/${order.id}/rider-corrections`, { data: { changes: { team: 'Fictional Club' }, reason: 'Fictional correction of the new rider' } });
  expect(later.status(), await later.text()).toBe(200);
  expect((await getOrder(api, order.id)).corrections.map((row) => row.reason)).toEqual(['Fictional correction of the new rider']);

  const deferral = await api.post(`/api/rider/order-entries/${entry.id}/demo-credit-deferral-requests`, {
    headers: recipient,
    data: { expectedEntryCents: recipientOrder.entries[0].amountPaidCents, acknowledgeCreditOnly: true },
  });
  expect(deferral.status(), await deferral.text()).toBe(409);
  expect((await deferral.json()).error).toContain('cannot be deferred as credit');
  const withdrawn = await api.post(`/api/order-entries/${entry.id}/withdraw`, { data: { reason: 'Fictional withdrawal after the transfer' } });
  expect(withdrawn.status(), await withdrawn.text()).toBe(200);
  const credit = await api.post(`${eventUrl}/demo-withdrawal-credits`, { data: {
    requestId: `transfer-credit-${eventId}`.slice(0, 64), entryId: entry.id, expiresAt: '2030-10-01T00:00:00Z', reason: 'Fictional withdrawal credit',
  } });
  expect(credit.status(), await credit.text()).toBe(409);
  expect((await credit.json()).error).toContain('cannot be returned as credit');
});

test('the receipt keeps the addendum title the recipient accepted', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-terms-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const first = { title: 'Fictional course terms', text: 'Ride the fictional course with care.' };
  const withTerms = await publishChange(api, eventUrl, (draft) => {
    draft.categories.find((category) => category.id === road.id)!.addendum = first;
  }, 'Fictional course terms added');
  const missing = await acceptTransfer(api, offer.token, withTerms, [road.id]);
  expect(missing.status()).toBe(422);
  expect((await missing.json()).error).toContain(first.title);

  const revised = { title: 'Fictional course terms, revised', text: first.text };
  const current = await publishChange(api, eventUrl, (draft) => {
    draft.categories.find((category) => category.id === road.id)!.addendum = revised;
  }, 'Fictional course terms revised');
  const outdated = await acceptTransfer(api, offer.token, current, [road.id], {
    extras: { addenda: [road.id], acceptedTerms: [{ categoryId: road.id, ...first }] },
  });
  expect(outdated.status()).toBe(422);
  expect((await outdated.json()).error).toContain(revised.title);
  const done = await acceptTransfer(api, offer.token, current, [road.id], {
    extras: { addenda: [road.id], acceptedTerms: [{ categoryId: road.id, ...revised }] },
  });
  expect(done.status(), await done.text()).toBe(200);

  await publishChange(api, eventUrl, (draft) => {
    draft.categories.find((category) => category.id === road.id)!.addendum = { title: 'Fictional course terms, later', text: revised.text };
  }, 'Fictional course terms renamed again');
  const title = { categoryId: road.id, title: revised.title };
  expect((await getOrder(api, order.id, { Authorization: `Bearer test:${RECIPIENT}` })).addenda).toEqual([title]);
  expect((await getOrder(api, order.id)).addenda).toEqual([title]);
});

test('a cancelled, expired, or stale offer cannot hand the registration over', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-closed-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const recipient = { Authorization: `Bearer test:${RECIPIENT}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const before = await getOrder(api, order.id, sender);

  const first = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  expect(await (await cancelTransfer(api, order.id, first.id, sender)).json()).toEqual({ cancelled: true });
  const cancelled = await api.get(`/api/rider/transfers/${first.token}`, { headers: recipient });
  expect(cancelled.headers()['cache-control']).toBe('no-store');
  expect(await cancelled.json()).toMatchObject({ status: 'cancelled', categories: [], eventId });
  // The named account is checked before the body, so a bad body is still a validation error.
  expect((await api.post(`/api/rider/transfers/${first.token}/accept`, { headers: recipient, data: { rider: {}, waiver: {} } })).status()).toBe(400);
  const cancelledAccept = await acceptTransfer(api, first.token, config, [road.id]);
  expect(cancelledAccept.status()).toBe(409);
  expect((await cancelledAccept.json()).error).toContain('cancelled');

  const second = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const db = openDb(DATABASE_URL);
  try {
    // expires_at has to stay after offered_at, so both move into the past together.
    expect(await db.run('UPDATE rider_transfers SET offered_at = $2, expires_at = $3 WHERE id = $1', [second.id, '2020-01-01T00:00:00.000Z', '2020-01-08T00:00:00.000Z'])).toBe(1);
  } finally {
    await db.close();
  }
  expect(await (await api.get(`/api/rider/transfers/${second.token}`, { headers: recipient })).json()).toMatchObject({ status: 'expired', categories: [] });
  const expired = await acceptTransfer(api, second.token, config, [road.id]);
  expect(expired.status()).toBe(409);
  expect((await expired.json()).error).toContain('expired');

  const third = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const moved = openDb(DATABASE_URL);
  try {
    const account = await moved.get<{ id: string }>('SELECT id FROM accounts WHERE lower(email) = $1', [RECIPIENT]);
    expect(account?.id).toBeTruthy();
    expect(await moved.run('UPDATE orders SET account_id = $2 WHERE id = $1', [order.id, account!.id])).toBe(1);
  } finally {
    await moved.close();
  }
  // An offer from someone who no longer manages the order shows nothing more of it.
  const voided = await api.get(`/api/rider/transfers/${third.token}`, { headers: recipient });
  expect(voided.headers()['cache-control']).toBe('no-store');
  expect(await voided.json()).toMatchObject({ status: 'cancelled', categories: [], eventId });
  const changed = await acceptTransfer(api, third.token, config, [road.id]);
  expect(changed.status(), await changed.text()).toBe(409);
  expect((await changed.json()).error).toContain('changed hands');
  const after = await getOrder(api, order.id);
  expect(after.rider.email).toBe(senderEmail);
  expect(after.checkInCode).toBe(before.checkInCode);
  expect(after.entries.map((entry) => entry.status)).toEqual(['confirmed']);
});

test('a rider who already races that category cannot accept the transfer', async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const own = await placeOrder(api, eventId, config, RECIPIENT, [road.id], true, true);
  const senderEmail = `transfer-duplicate-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const before = await getOrder(api, order.id, sender);
  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const clash = await acceptTransfer(api, offer.token, config, [road.id]);
  expect(clash.status(), await clash.text()).toBe(409);
  expect((await clash.json()).error).toContain('already have an entry');
  const after = await getOrder(api, order.id, sender);
  expect(after.rider.email).toBe(senderEmail);
  expect(after.checkInCode).toBe(before.checkInCode);
  expect((await getOrder(api, own.id, { Authorization: `Bearer test:${RECIPIENT}` })).rider.email).toBe(RECIPIENT);
});

test('the recipient must use the signed-in email and be a known adult', { tag: '@smoke' }, async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-adult-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const before = await getOrder(api, order.id, sender);
  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;

  const wrongEmail = await acceptTransfer(api, offer.token, config, [road.id], { rider: { ...nextRider(), email: 'someone.else@example.test' } });
  expect(wrongEmail.status()).toBe(422);
  expect((await wrongEmail.json()).error).toContain('signed in with');
  const unknownAge = await acceptTransfer(api, offer.token, config, [road.id], { rider: { ...nextRider(), racingAge: null } });
  expect(unknownAge.status()).toBe(400);
  const withGuardian = await acceptTransfer(api, offer.token, config, [road.id], {
    rider: { ...nextRider(), guardian: { name: 'Pat Fictional', relationship: 'Parent', email: 'pat.fictional@example.test', phone: '' } },
  });
  expect(withGuardian.status()).toBe(422);
  expect((await withGuardian.json()).error).toContain('parent or guardian');

  const after = await getOrder(api, order.id, sender);
  expect(after.rider.email).toBe(senderEmail);
  expect(after.checkInCode).toBe(before.checkInCode);
  expect(after.entries.map((entry) => entry.status)).toEqual(['confirmed']);
});

test('an entry booked under the recipient email by someone else blocks the transfer', async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const teammate = `transfer-booked-${eventId}@example.test`;
  const booked = await placeOrder(api, eventId, config, teammate, [road.id], true, false, { riderEmail: RECIPIENT });
  expect(booked.rider.email).toBe(RECIPIENT);
  const senderEmail = `transfer-clash-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const before = await getOrder(api, order.id, sender);
  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const clash = await acceptTransfer(api, offer.token, config, [road.id]);
  expect(clash.status(), await clash.text()).toBe(409);
  expect((await clash.json()).error).toContain('already have an entry');
  const after = await getOrder(api, order.id, sender);
  expect(after.rider.email).toBe(senderEmail);
  expect(after.checkInCode).toBe(before.checkInCode);
  expect((await getOrder(api, booked.id, { Authorization: `Bearer test:${teammate}` })).rider.email).toBe(RECIPIENT);
});

test('a parent whose email is on their junior entry can still accept a transfer into that category', async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const cat45 = categoryByTiming(config, 'RR-45');
  const parent = { Authorization: `Bearer test:${RECIPIENT}` };
  const waiver = { version: config.registration.waiverVersion, read: true, agreed: true };
  const emergencyContact = { name: 'Fictional Contact', phone: '555-555-0199' };

  // The parent books their junior under the parent's own email, as a guardian.
  const junior = await api.post(`/api/rider/events/${eventId}/orders`, { headers: parent, data: {
    clientRequestId: `xfer-family-${eventId}`.slice(0, 64),
    categoryIds: [cat45.id],
    rider: {
      firstName: 'Sam', lastName: 'Rider', email: RECIPIENT, team: '', racingAge: 17, licenseCategory: '5', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: { name: 'Next Rider', relationship: 'Parent', email: RECIPIENT, phone: '' },
      emergencyContact,
    },
    waiver: { ...waiver, signatureName: 'Next Rider', signerRole: 'guardian' },
  } });
  expect(junior.status(), await junior.text()).toBe(201);
  const juniorOrder = await pay(api, ((await junior.json()) as OrderView).id, parent);
  expect(juniorOrder.status).toBe('confirmed');

  const senderEmail = `transfer-family-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const created = await api.post(`/api/rider/events/${eventId}/orders`, { headers: sender, data: {
    clientRequestId: `xfer-${senderEmail}`.slice(0, 64),
    selfRegistrationConfirmed: true,
    categoryIds: [cat45.id],
    rider: {
      firstName: 'Fictional', lastName: 'Sender', email: senderEmail, team: '', racingAge: 40, licenseCategory: '4', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact,
    },
    waiver: { ...waiver, signatureName: 'Fictional Sender', signerRole: 'rider' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const order = await pay(api, ((await created.json()) as OrderView).id, sender);
  const offered = await offerTransfer(api, order.id, sender);
  expect(offered.ok(), await offered.text()).toBe(true);
  const offer = (await offered.json()) as OfferView;

  // The junior's entry carries the parent's email but names the junior, so it is not the parent's own entry.
  const done = await acceptTransfer(api, offer.token, config, [cat45.id], { rider: { ...nextRider(), licenseCategory: '4' } });
  expect(done.status(), await done.text()).toBe(200);
  expect(await done.json()).toEqual({ orderId: order.id, accepted: true });
  expect(await getOrder(api, order.id, parent)).toMatchObject({ status: 'confirmed', rider: { firstName: 'Next', email: RECIPIENT } });
  const stillJunior = await getOrder(api, juniorOrder.id, parent);
  expect(stillJunior).toMatchObject({ status: 'confirmed', rider: { firstName: 'Sam', email: RECIPIENT } });
  expect(stillJunior.entries.map((entry) => entry.status)).toEqual(['confirmed']);

  // The parent now holds an entry of their own, so a second checkout in that category is refused.
  const again = await api.post(`/api/rider/events/${eventId}/orders`, { headers: parent, data: {
    clientRequestId: `xfer-again-${eventId}`.slice(0, 64),
    categoryIds: [cat45.id],
    rider: { ...nextRider(), licenseCategory: '4' },
    waiver: { ...waiver, signatureName: 'Next Rider', signerRole: 'rider' },
  } });
  expect(again.status(), await again.text()).toBe(409);
  expect((await again.json()).error).toContain('already have an entry or checkout hold');
});

test('a discount code, a same-rider link, or a cancelled race blocks a transfer offer', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const crit = categoryByTiming(config, 'CR-M35-34');
  const coupon = await api.post(`${eventUrl}/coupons`, { data: {
    kind: 'percent', code: 'XFER10', percent: 10, categoryIds: [],
    validFrom: null, validUntil: null, maxRedemptions: null, maxPerRider: null,
  } });
  expect(coupon.status(), await coupon.text()).toBe(201);
  const discountedEmail = `transfer-coupon-${eventId}@example.test`;
  const discountedHeaders = { Authorization: `Bearer test:${discountedEmail}` };
  const discounted = await placeOrder(api, eventId, config, discountedEmail, [crit.id], true, false, { couponCode: 'XFER10' });
  const discountedStatus = await transferStatus(api, discounted.id, discountedHeaders);
  expect(discountedStatus).toMatchObject({ offer: null, canOffer: false, reasons: [expect.stringContaining('discount code')] });
  const discountedOffer = await offerTransfer(api, discounted.id, discountedHeaders);
  expect(discountedOffer.status()).toBe(409);
  expect((await discountedOffer.json()).error).toContain('discount code');

  const firstEmail = `transfer-link-a-${eventId}@example.test`;
  const secondEmail = `transfer-link-b-${eventId}@example.test`;
  const first = await placeOrder(api, eventId, config, firstEmail, [crit.id], true);
  const second = await placeOrder(api, eventId, config, secondEmail, [crit.id], true);
  const linked = await api.post(`${eventUrl}/rider-identity/link`, { data: { orderIds: [first.id, second.id], shown: { names: ['Fictional Rider', 'Fictional Rider'], reasons: [] } } });
  expect(linked.status(), await linked.text()).toBe(200);
  for (const [order, email] of [[first, firstEmail], [second, secondEmail]] as const) {
    const status = await transferStatus(api, order.id, { Authorization: `Bearer test:${email}` });
    expect(status).toMatchObject({ offer: null, canOffer: false, reasons: [expect.stringContaining('same rider')] });
    const refused = await offerTransfer(api, order.id, { Authorization: `Bearer test:${email}` });
    expect(refused.status()).toBe(409);
    expect((await refused.json()).error).toContain('same rider');
  }

  const cancelledEmail = `transfer-cancelled-${eventId}@example.test`;
  const cancelledHeaders = { Authorization: `Bearer test:${cancelledEmail}` };
  const cancelledOrder = await placeOrder(api, eventId, config, cancelledEmail, [road.id], true);
  await cancelRace(api, eventId, road.raceId);
  // Execution withdraws the entry, which hides the cancelled-race rule behind "no active entry".
  // The closure row stays; restoring the place is what makes that rule the one the rider sees.
  const restored = openDb(DATABASE_URL);
  try {
    expect(await restored.run(
      "UPDATE order_entries SET status = 'confirmed', cancelled_at = NULL WHERE order_id = $1 AND status = 'cancelled'",
      [cancelledOrder.id],
    )).toBe(1);
  } finally {
    await restored.close();
  }
  expect((await getOrder(api, cancelledOrder.id, cancelledHeaders)).entries.map((entry) => entry.status)).toEqual(['confirmed']);
  const cancelledStatus = await transferStatus(api, cancelledOrder.id, cancelledHeaders);
  expect(cancelledStatus).toMatchObject({ offer: null, canOffer: false, reasons: [expect.stringContaining('cancelled this race or day')] });
  const cancelledOffer = await offerTransfer(api, cancelledOrder.id, cancelledHeaders);
  expect(cancelledOffer.status()).toBe(409);
  expect((await cancelledOffer.json()).error).toContain('cancelled this race or day');
  // The crit registration was not in the cancelled race, so its earlier block is still the discount.
  expect(await transferStatus(api, discounted.id, discountedHeaders)).toMatchObject({
    offer: null, canOffer: false, reasons: [expect.stringContaining('discount code')],
  });
});

test('acceptance keeps earlier change reasons in the organizer audit and refuses another payment', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const crit = categoryByTiming(config, 'CR-M35-34');
  const senderEmail = `transfer-audit-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const recipient = { Authorization: `Bearer test:${RECIPIENT}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const moved = await api.post(`/api/order-entries/${order.entries[0].id}/transfer`, { data: {
    toCategoryId: crit.id, reason: 'Fictional note about the first rider',
  } });
  expect(moved.status(), await moved.text()).toBe(200);
  const corrected = await api.post(`/api/orders/${order.id}/rider-corrections`, { data: {
    changes: { phone: '555-555-0102' }, reason: 'Fictional earlier fix',
  } });
  expect(corrected.status(), await corrected.text()).toBe(200);
  const before = await getOrder(api, order.id);
  const changeId = before.entries[0].changes[0]?.id;
  expect(changeId).toBeTruthy();
  expect(before.entries[0].changes[0].reason).toBe('Fictional note about the first rider');

  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const done = await acceptTransfer(api, offer.token, config, [crit.id]);
  expect(done.status(), await done.text()).toBe(200);
  const recipientOrder = await getOrder(api, order.id, recipient);
  const organizerOrder = await getOrder(api, order.id);
  expect(recipientOrder.entries[0].changes).toEqual([expect.objectContaining({ id: changeId, reason: '' })]);
  expect(organizerOrder.entries[0].changes).toEqual([expect.objectContaining({ id: changeId, reason: '' })]);
  expect(JSON.stringify(recipientOrder)).not.toContain('Fictional note about the first rider');
  expect(JSON.stringify(organizerOrder)).not.toContain('Fictional note about the first rider');

  const audit = await api.get(`${eventUrl}/rider-transfers`);
  expect(audit.status(), await audit.text()).toBe(200);
  expect(audit.headers()['cache-control']).toBe('no-store');
  const listed = (await audit.json()) as TransferAudit[];
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ id: offer.id, orderId: order.id, recipientEmail: RECIPIENT, previous: { rider_json: { firstName: 'Fictional' } } });
  expect(listed[0].previous.entryChanges).toEqual([expect.objectContaining({ id: changeId, reason: 'Fictional note about the first rider' })]);
  expect(listed[0].previous.corrections).toEqual([expect.objectContaining({ reason: 'Fictional earlier fix' })]);
  expect(JSON.stringify(listed)).not.toContain('Fictional Contact');
  expect(JSON.stringify(listed)).not.toContain('555-555-0199');
  expect((await api.get(`${eventUrl}/rider-transfers`, { headers: recipient })).status()).toBe(404);

  const paidAgain = await api.post(`/api/orders/${order.id}/payment`, {
    headers: recipient, data: { attemptId: `xfer-again-${order.id}`.slice(0, 64), outcome: 'success' },
  });
  expect(paidAgain.status()).toBe(409);
  expect((await paidAgain.json()).error).toContain('already paid');

  const third = `third.rider.${eventId}@example.test`;
  const second = await offerTransfer(api, order.id, recipient, { recipientEmail: third, acknowledgeHandover: true });
  expect(second.status(), await second.text()).toBe(201);
  const thirdToken = ((await second.json()) as OfferView).token;
  const thirdDone = await api.post(`/api/rider/transfers/${thirdToken}/accept`, {
    headers: { Authorization: `Bearer test:${third}` },
    data: {
      rider: { ...nextRider(), firstName: 'Third', email: third },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Third Rider', signerRole: 'rider' },
      categoryIds: [crit.id],
      reviewedVersion: ((await (await api.get(`/api/rider/transfers/${thirdToken}`, { headers: { Authorization: `Bearer test:${third}` } })).json()) as { publishedVersion: number }).publishedVersion,
    },
  });
  expect(thirdDone.status(), await thirdDone.text()).toBe(200);
  const audits = (await (await api.get(`${eventUrl}/rider-transfers`)).json()) as TransferAudit[];
  expect(audits).toHaveLength(2);
  expect(audits[0].previous.rider_json.firstName).toBe('Next');
  expect(audits[0].previous.entryChanges).toEqual([]);
  expect(audits[0].previous.corrections).toEqual([]);
  expect(audits[1].previous.rider_json.firstName).toBe('Fictional');
  expect(audits[1].previous.entryChanges).toEqual([expect.objectContaining({ id: changeId, reason: 'Fictional note about the first rider' })]);
  expect(audits[1].previous.corrections).toEqual([expect.objectContaining({ reason: 'Fictional earlier fix' })]);
});

test('a handed-over registration is not offered a credit withdrawal, and a category change stays available', async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    draft.registration.refundRules = { tiers: [{ daysBefore: 0, percent: 100 }], returnAs: 'credit', organizerCancellation: 'credit' };
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-credit-only-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const recipient = { Authorization: `Bearer test:${RECIPIENT}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const entryId = order.entries[0].id;
  const shown = await api.get(`/api/rider/order-entries/${entryId}/withdrawal`, { headers: sender });
  expect(shown.status(), await shown.text()).toBe(200);
  expect((await shown.json()).preview.entitlement.returnAs).toBe('credit');
  const offer = (await (await offerTransfer(api, order.id, sender)).json()) as OfferView;
  const done = await acceptTransfer(api, offer.token, config, [road.id]);
  expect(done.status(), await done.text()).toBe(200);
  const preview = await api.get(`/api/rider/order-entries/${entryId}/withdrawal`, { headers: recipient });
  expect(preview.status()).toBe(409);
  expect((await preview.json()).error).toContain('cannot receive');
  const options = await api.get(`/api/rider/order-entries/${entryId}/transfer-options`, { headers: recipient });
  expect(options.status(), await options.text()).toBe(200);
  expect((await options.json()).options.length).toBeGreaterThan(0);
});

test('a registration with withdrawal or category-change requests on record cannot be handed over', async ({ page }) => {
  test.setTimeout(90_000);
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-retry-${eventId}@example.test`;
  const sender = { Authorization: `Bearer test:${senderEmail}` };
  const recipient = { Authorization: `Bearer test:${RECIPIENT}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const entryId = order.entries[0].id;
  const previewResponse = await api.get(`/api/rider/order-entries/${entryId}/withdrawal`, { headers: sender });
  expect(previewResponse.status(), await previewResponse.text()).toBe(200);
  const { preview } = await previewResponse.json();
  const withdrawal = {
    clientRequestId: `xfer-retry-${eventId}`.slice(0, 64),
    reason: 'Fictional schedule conflict',
    expectedCategoryId: preview.categoryId,
    expectedReturnAs: preview.entitlement?.returnAs ?? null,
    expectedAmountCents: preview.entitlement?.amountCents ?? null,
  };
  const asked = await api.post(`/api/rider/order-entries/${entryId}/withdrawal-requests`, { headers: sender, data: withdrawal });
  expect(asked.status(), await asked.text()).toBe(201);
  // While the request is open, the registration cannot be offered.
  const whileOpen = await offerTransfer(api, order.id, sender);
  expect(whileOpen.status()).toBe(409);
  expect((await whileOpen.json()).error).toContain('request on record');
  const declined = await api.post(`${eventUrl}/withdrawal-requests/${(await asked.json()).id}/decline`, { data: { reason: 'Private organizer note' } });
  expect(declined.status(), await declined.text()).toBe(200);

  const optionsResponse = await api.get(`/api/rider/order-entries/${entryId}/transfer-options`, { headers: sender });
  expect(optionsResponse.status(), await optionsResponse.text()).toBe(200);
  const option = ((await optionsResponse.json()) as { options: { categoryId: string; newPriceCents: number }[] }).options[0];
  expect(option?.categoryId).toBeTruthy();
  const move = {
    clientRequestId: `xfer-move-${eventId}`.slice(0, 64),
    reason: 'Fictional category move',
    toCategoryId: option.categoryId,
    expectedCategoryId: preview.categoryId,
    expectedNewPriceCents: option.newPriceCents,
  };
  const askedMove = await api.post(`/api/rider/order-entries/${entryId}/transfer-requests`, { headers: sender, data: move });
  expect(askedMove.status(), await askedMove.text()).toBe(201);
  const declinedMove = await api.post(`${eventUrl}/withdrawal-requests/${(await askedMove.json()).id}/decline`, { data: { reason: 'Private move note' } });
  expect(declinedMove.status(), await declinedMove.text()).toBe(200);

  // Before any handover, the sender's exact retries answer with the existing requests.
  const askedId = (await asked.json()).id as string;
  const askedMoveId = (await askedMove.json()).id as string;
  const senderRetry = await api.post(`/api/rider/order-entries/${entryId}/withdrawal-requests`, { headers: sender, data: withdrawal });
  expect(senderRetry.ok(), await senderRetry.text()).toBe(true);
  expect((await senderRetry.json()).id).toBe(askedId);
  const senderMoveRetry = await api.post(`/api/rider/order-entries/${entryId}/transfer-requests`, { headers: sender, data: move });
  expect(senderMoveRetry.ok(), await senderMoveRetry.text()).toBe(true);
  expect((await senderMoveRetry.json()).id).toBe(askedMoveId);

  // A registration with requests on record, even declined ones, cannot be handed over: their history names the sender.
  const refused = await offerTransfer(api, order.id, sender);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toContain('request on record');
  expect((await api.get(`/api/rider/order-entries/${entryId}/withdrawal`, { headers: recipient })).status()).toBe(404);
});

function openRegistrationWindows(config: EventConfig) {
  for (const category of config.categories) {
    category.registration.opensAt = '2020-01-01T00:00';
    category.registration.closesAt = null; // open-ended, so the test never ages out
  }
}

async function publishedDemo(api: APIRequestContext) {
  const created = await api.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = (await created.json()) as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  expect((await api.delete(`${eventUrl}/test-entries`)).status()).toBe(200);
  expect((await publishReviewed(api, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  return { eventId, eventUrl };
}

async function currentConfig(api: APIRequestContext, eventUrl: string) {
  return ((await (await api.get(eventUrl)).json()) as { config: EventConfig }).config;
}

async function publishChange(api: APIRequestContext, eventUrl: string, change: (config: EventConfig) => void, waiverChangeReason?: string) {
  const current = (await (await api.get(eventUrl)).json()) as { config: EventConfig; revision: number };
  const config = structuredClone(current.config);
  change(config);
  const saved = await api.put(`${eventUrl}/config`, { data: { config, revision: current.revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  const published = await publishReviewed(api, eventUrl, {
    acknowledgeWarnings: true,
    acknowledgeImpact: true,
    ...(waiverChangeReason ? { waiverChangeReason } : {}),
  });
  expect(published.status(), await published.text()).toBe(200);
  return currentConfig(api, eventUrl);
}

async function cancelRace(api: APIRequestContext, eventId: string, raceId: string) {
  const selection = { scope: 'race', raceId };
  const preview = await api.post(`/api/events/${eventId}/cancellation-confirmation-preview`, { data: selection });
  expect(preview.status(), await preview.text()).toBe(200);
  const plan = await api.post(`/api/events/${eventId}/cancellation-confirmations`, { data: {
    clientRequestId: `xfer-cancel-${eventId}`.slice(0, 64),
    selection,
    previewFingerprint: (await preview.json()).fingerprint,
    reason: 'Fictional weather cancellation',
    acknowledgePlanOnly: true,
  } });
  expect(plan.status(), await plan.text()).toBe(200);
  const execution = await api.post(`/api/events/${eventId}/cancellation-executions`, { data: {
    clientRequestId: `xfer-cancel-run-${eventId}`.slice(0, 64),
    confirmationId: (await plan.json()).id,
    acknowledgeSimulatedCancellation: true,
  } });
  expect(execution.status(), await execution.text()).toBe(200);
}

async function closeWindow(api: APIRequestContext, eventUrl: string, categoryId: string) {
  await publishChange(api, eventUrl, (config) => {
    const category = config.categories.find((item) => item.id === categoryId);
    if (!category) throw new Error(`Missing category ${categoryId}`);
    category.registration.closesAt = '2026-01-01T00:00';
  });
}

function categoryByTiming(config: EventConfig, timingCode: string) {
  const found = config.categories.find((category) => category.timingCode === timingCode);
  if (!found) throw new Error(`Missing ${timingCode}`);
  return found;
}

async function placeOrder(
  api: APIRequestContext, eventId: string, config: EventConfig, email: string, categoryIds: string[], payOrder: boolean,
  selfRegistration = false, options?: { couponCode?: string; riderEmail?: string },
) {
  const headers = { Authorization: `Bearer test:${email}` };
  const ids = categoryIds.map((id) => (id.startsWith('RR-') || id.startsWith('CR-') ? categoryByTiming(config, id).id : id));
  const created = await api.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: `xfer-${email}`.slice(0, 64),
    ...(selfRegistration ? { selfRegistrationConfirmed: true } : {}),
    ...(options?.couponCode ? { couponCode: options.couponCode } : {}),
    categoryIds: ids,
    rider: {
      firstName: 'Fictional', lastName: 'Rider', email: options?.riderEmail ?? email, team: '', racingAge: 40,
      licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
      emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const held = (await created.json()) as OrderView;
  if (!payOrder) return held;
  return pay(api, held.id, headers);
}

async function pay(api: APIRequestContext, orderId: string, headers: Record<string, string>) {
  const paid = await api.post(`/api/orders/${orderId}/payment`, { headers, data: { attemptId: `xfer-pay-${orderId}`.slice(0, 64), outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  return paid.json() as Promise<OrderView>;
}

async function getOrder(api: APIRequestContext, orderId: string, headers?: Record<string, string>) {
  const response = await api.get(`/api/orders/${orderId}`, headers ? { headers } : {});
  expect(response.status(), await response.text()).toBe(200);
  return response.json() as Promise<OrderView>;
}

async function transferStatus(api: APIRequestContext, orderId: string, headers: Record<string, string>) {
  const response = await api.get(`/api/rider/orders/${orderId}/transfer`, { headers });
  expect(response.status(), await response.text()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  return response.json() as Promise<TransferStatus>;
}

function offerTransfer(api: APIRequestContext, orderId: string, headers: Record<string, string>, body?: Record<string, unknown>) {
  return api.post(`/api/rider/orders/${orderId}/transfer`, {
    headers,
    data: body ?? { recipientEmail: RECIPIENT, acknowledgeHandover: true },
  });
}

function cancelTransfer(api: APIRequestContext, orderId: string, offerId: string, headers?: Record<string, string>) {
  return api.post(`/api/rider/orders/${orderId}/transfer/${offerId}/cancel`, headers ? { headers } : {});
}

function nextRider(racingAge = 45) {
  return {
    firstName: 'Next', lastName: 'Rider', email: RECIPIENT, team: '', racingAge, phone: '',
    licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
    emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
  };
}

async function acceptTransfer(api: APIRequestContext, token: string, config: EventConfig, categoryIds: string[], patch: { rider?: Record<string, unknown>; waiver?: Record<string, unknown>; extras?: unknown } = {}) {
  const headers = { Authorization: `Bearer test:${RECIPIENT}` };
  // The recipient opens the offer page first; acceptance names the publication it showed.
  const view = await api.get(`/api/rider/transfers/${token}`, { headers });
  const reviewedVersion = view.ok() ? ((await view.json()) as { publishedVersion: number }).publishedVersion : 1;
  return api.post(`/api/rider/transfers/${token}/accept`, {
    headers,
    data: {
      reviewedVersion,
      rider: patch.rider ?? nextRider(),
      waiver: patch.waiver ?? { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Next Rider', signerRole: 'rider' },
      categoryIds,
      ...(patch.extras !== undefined ? { extras: patch.extras } : {}),
    },
  });
}

async function publishCopy(api: APIRequestContext, eventUrl: string, name: string, alter: (config: EventConfig) => void) {
  const copy = await api.post(`${eventUrl}/copy`, { data: { name } });
  expect(copy.status(), await copy.text()).toBe(201);
  const target = (await copy.json()) as { id: string; revision: number; config: EventConfig };
  const config = structuredClone(target.config);
  alter(config);
  const url = `/api/events/${target.id}`;
  const saved = await api.put(`${url}/config`, { data: { config, revision: target.revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  const published = await publishReviewed(api, url, { acknowledgeWarnings: true, acknowledgeCopiedReview: true, acknowledgeImpact: true });
  expect(published.status(), await published.text()).toBe(200);
  return { id: target.id, config: await currentConfig(api, url) };
}

function shiftDays(config: EventConfig, days: number) {
  for (const day of config.days) {
    const [year, month, dayOfMonth] = day.date.split('-').map(Number);
    day.date = new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
  }
}

async function findOrderId(api: APIRequestContext, eventId: string, email: string) {
  const orders = (await (await api.get(`/api/events/${eventId}/orders`)).json()) as OrderView[];
  const match = orders.find((order) => order.rider.email === email);
  if (!match) throw new Error(`No order for ${email}`);
  return match.id;
}

async function eventBodyVersion(api: APIRequestContext, eventUrl: string) {
  return ((await (await api.get(eventUrl)).json()) as { publishedVersion: number }).publishedVersion;
}

test('the sender creates and cancels a private transfer offer from the receipt', async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const email = `transfer-sender-${eventId}@example.test`;
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), email, ['RR-M35-34'], true);
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
  try {
    await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const rider = await context.newPage();
    await rider.goto(`/#/orders/${paid.id}`);

    const panel = rider.getByRole('region', { name: 'Transfer registration' });
    await panel.getByLabel('Email the other rider signs in with').fill(RECIPIENT);
    await panel.getByRole('checkbox').check();
    await panel.getByRole('button', { name: 'Create transfer offer' }).click();
    await expect(panel.getByRole('status')).toContainText(RECIPIENT);
    const privateLink = panel.getByRole('textbox', { name: 'Private transfer link' });
    await expect(privateLink).toHaveValue(/#\/rider-transfers\/[A-Za-z0-9_-]+$/);
    await rider.reload();
    await expect(privateLink).toBeVisible();
    await panel.getByRole('button', { name: 'Cancel transfer offer' }).click();
    await expect(privateLink).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Create transfer offer' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('the receipt shows no transfer controls when the event does not allow transfers', async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = false;
    openRegistrationWindows(config);
  });
  const email = `transfer-disabled-${eventId}@example.test`;
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), email, ['RR-M35-34'], true);
  const status = await transferStatus(page.request, paid.id, { Authorization: `Bearer test:${email}` });
  expect(status.canOffer).toBe(false);
  expect(status.offer).toBeNull();

  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
  try {
    await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const rider = await context.newPage();
    const statusLoaded = rider.waitForResponse((r) => r.url().includes(`/api/rider/orders/${paid.id}/transfer`) && r.request().method() === 'GET');
    await rider.goto(`/#/orders/${paid.id}`);
    await statusLoaded;
    await expect(rider.getByRole('heading', { name: /receipt/i, level: 2 })).toBeVisible();
    await expect(rider.getByRole('region', { name: 'Transfer registration' })).toHaveCount(0);
    await expect(rider.getByRole('button', { name: 'Create transfer offer' })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('the named recipient opens the transfer link and accepts on a phone', async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const sender = `transfer-handover-${eventId}@example.test`;
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), sender, ['RR-M35-34'], true);
  const response = await offerTransfer(page.request, paid.id, { Authorization: `Bearer test:${sender}` });
  expect(response.status(), await response.text()).toBe(201);
  const { token } = await response.json() as OfferView;

  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: { Authorization: `Bearer test:${RECIPIENT}` } });
  try {
    await context.addInitScript((email) => sessionStorage.setItem('cyclereg.test-session', email), RECIPIENT);
    const rider = await context.newPage();
    await rider.goto(`/#/rider-transfers/${token}`);
    await rider.getByLabel('First name').fill('Robin');
    await rider.getByLabel('Last name').fill('Fictional');
    await rider.getByLabel('Racing age').fill('40');
    await rider.getByLabel('License category').selectOption('3');
    await rider.getByLabel('License type').selectOption('annual');
    await rider.getByLabel('Competition class').selectOption('men');
    await rider.getByLabel('Emergency contact name').fill('Fictional Contact');
    await rider.getByLabel('Emergency contact phone').fill('555-555-0199');
    await rider.getByRole('checkbox', { name: 'I have read the whole waiver.' }).check();
    await rider.getByRole('checkbox', { name: 'I agree to the waiver.' }).check();
    await rider.getByLabel('Type your full name to sign').fill('Robin Fictional');
    await rider.getByRole('button', { name: 'Accept registration transfer' }).click();
    await expect(rider).toHaveURL(new RegExp(`#/orders/${paid.id}$`));
    await expect(rider.getByText(/Robin Fictional/).first()).toBeVisible();
    await rider.goto(`/#/rider-transfers/${token}`);
    await expect(rider.getByText('This offer is accepted.')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('a cancelled transfer link shows its status and another account cannot open it', { tag: '@smoke' }, async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const sender = `transfer-cancelled-link-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${sender}` };
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), sender, ['RR-M35-34'], true);
  const response = await offerTransfer(page.request, paid.id, headers);
  expect(response.status(), await response.text()).toBe(201);
  const { id, token } = await response.json() as OfferView;

  const stranger = `transfer-stranger-${eventId}@example.test`;
  const strangerContext = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${stranger}` } });
  try {
    await strangerContext.addInitScript((email) => sessionStorage.setItem('cyclereg.test-session', email), stranger);
    const other = await strangerContext.newPage();
    await other.goto(`/#/rider-transfers/${token}`);
    await expect(other.getByRole('heading', { name: 'Registration transfer', level: 1 })).toBeVisible();
    await expect(other.getByRole('alert')).toContainText('This transfer offer was not found.');
    await expect(other.getByRole('button', { name: 'Reload offer' })).toBeVisible();
    await expect(other.getByRole('button', { name: 'Accept registration transfer' })).toHaveCount(0);
  } finally {
    await strangerContext.close();
  }

  expect((await cancelTransfer(page.request, paid.id, id, headers)).ok()).toBe(true);
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${RECIPIENT}` } });
  try {
    await context.addInitScript((email) => sessionStorage.setItem('cyclereg.test-session', email), RECIPIENT);
    const rider = await context.newPage();
    await rider.goto(`/#/rider-transfers/${token}`);
    await expect(rider.getByText('This offer is cancelled.')).toBeVisible();
    await expect(rider.getByRole('link', { name: 'My registrations' })).toHaveAttribute('href', '#/my-registrations');
    await expect(rider.getByRole('button', { name: 'Accept registration transfer' })).toHaveCount(0);
    await expect(rider.getByLabel('First name')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('a recipient whose event changed while the form was open sees why and accepts after reloading', async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const sender = `transfer-republished-${eventId}@example.test`;
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), sender, ['RR-M35-34'], true);
  const response = await offerTransfer(page.request, paid.id, { Authorization: `Bearer test:${sender}` });
  expect(response.status(), await response.text()).toBe(201);
  const { token } = await response.json() as OfferView;

  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${RECIPIENT}` } });
  try {
    await context.addInitScript((email) => sessionStorage.setItem('cyclereg.test-session', email), RECIPIENT);
    const rider = await context.newPage();
    await rider.goto(`/#/rider-transfers/${token}`);
    const fill = async () => {
      await rider.getByLabel('First name').fill('Robin');
      await rider.getByLabel('Last name').fill('Fictional');
      await rider.getByLabel('Racing age').fill('40');
      await rider.getByLabel('License category').selectOption('3');
      await rider.getByLabel('License type').selectOption('annual');
      await rider.getByLabel('Competition class').selectOption('men');
      await rider.getByLabel('Emergency contact name').fill('Fictional Contact');
      await rider.getByLabel('Emergency contact phone').fill('555-555-0199');
      await rider.getByRole('checkbox', { name: 'I have read the whole waiver.' }).check();
      await rider.getByRole('checkbox', { name: 'I agree to the waiver.' }).check();
      await rider.getByLabel('Type your full name to sign').fill('Robin Fictional');
    };
    await fill();

    // The organizer publishes again after the recipient opened the offer.
    await publishChange(page.request, eventUrl, (config) => { config.event.name = `${config.event.name} (updated)`; });
    await rider.getByRole('button', { name: 'Accept registration transfer' }).click();
    await expect(rider.getByRole('alert')).toContainText('The organizer updated this event since you opened the offer.');
    await expect(rider).toHaveURL(new RegExp(`#/rider-transfers/${token}$`));
    expect((await getOrder(page.request, paid.id)).rider.email).toBe(sender);

    await rider.getByRole('button', { name: 'Reload offer' }).click();
    await expect(rider.getByRole('heading', { level: 2 })).toContainText('(updated)');
    await expect(rider.getByRole('alert')).toHaveCount(0);
    await fill();
    await rider.getByRole('button', { name: 'Accept registration transfer' }).click();
    await expect(rider).toHaveURL(new RegExp(`#/orders/${paid.id}$`));
    expect((await getOrder(page.request, paid.id)).rider.email).toBe(RECIPIENT);
  } finally {
    await context.close();
  }
});

test('the receipt transfer form needs the handover agreement and shows a refused offer', async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const email = `transfer-refused-${eventId}@example.test`;
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), email, ['RR-M35-34'], true);
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
  try {
    await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const rider = await context.newPage();
    await rider.goto(`/#/orders/${paid.id}`);
    const panel = rider.getByRole('region', { name: 'Transfer registration' });
    const create = panel.getByRole('button', { name: 'Create transfer offer' });

    let offerPosts = 0;
    rider.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith(`/api/rider/orders/${paid.id}/transfer`)) offerPosts += 1;
    });
    await panel.getByLabel('Email the other rider signs in with').fill(RECIPIENT);
    await create.click();
    expect(await panel.getByRole('checkbox').evaluate((box: HTMLInputElement) => box.validity.valueMissing)).toBe(true);
    expect(offerPosts).toBe(0);

    await panel.getByLabel('Email the other rider signs in with').fill(email);
    await panel.getByRole('checkbox').check();
    const refused = rider.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/rider/orders/${paid.id}/transfer`));
    await create.click();
    expect((await refused).status()).toBe(422);
    await expect(panel.getByRole('alert')).toContainText('Enter the other rider’s email, not your own.');
    await expect(panel.getByRole('textbox', { name: 'Private transfer link' })).toHaveCount(0);
    await expect(create).toBeEnabled();

    const status = await transferStatus(page.request, paid.id, { Authorization: `Bearer test:${email}` });
    expect(status.offer).toBeNull();
  } finally {
    await context.close();
  }
});

test('the private link copied from the receipt opens the named rider acceptance page', { tag: '@smoke' }, async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const email = `transfer-link-${eventId}@example.test`;
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), email, ['RR-M35-34'], true);
  const senderContext = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
  let link: string;
  try {
    await senderContext.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const sender = await senderContext.newPage();
    await sender.goto(`/#/orders/${paid.id}`);
    const panel = sender.getByRole('region', { name: 'Transfer registration' });
    await panel.getByLabel('Email the other rider signs in with').fill(RECIPIENT);
    await panel.getByRole('checkbox').check();
    await panel.getByRole('button', { name: 'Create transfer offer' }).click();
    const privateLink = panel.getByRole('textbox', { name: 'Private transfer link' });
    await expect(privateLink).toHaveValue(/#\/rider-transfers\//);
    link = await privateLink.inputValue();
  } finally {
    await senderContext.close();
  }

  const status = await transferStatus(page.request, paid.id, { Authorization: `Bearer test:${email}` });
  expect(status.offer?.recipientEmail).toBe(RECIPIENT);
  expect(link).toContain(`#/rider-transfers/${encodeURIComponent(status.offer!.token)}`);

  const recipientContext = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${RECIPIENT}` } });
  try {
    await recipientContext.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), RECIPIENT);
    const recipient = await recipientContext.newPage();
    await recipient.goto(link);
    await expect(recipient.getByRole('heading', { name: 'Registration transfer', level: 1 })).toBeVisible();
    await expect(recipient.getByRole('button', { name: 'Accept registration transfer' })).toBeVisible();
  } finally {
    await recipientContext.close();
  }
});

test('the sender receipt recovers after the server cancels an offer but the response is lost', async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const email = `transfer-recovery-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), email, ['RR-M35-34'], true);
  const offered = await offerTransfer(page.request, paid.id, headers);
  expect(offered.status()).toBe(201);
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: headers });
  try {
    await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const rider = await context.newPage();
    await rider.route(`**/api/rider/orders/${paid.id}/transfer/*/cancel`, async (route) => {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await rider.goto(`/#/orders/${paid.id}`);
    const panel = rider.getByRole('region', { name: 'Transfer registration' });
    await expect(panel.getByRole('textbox', { name: 'Private transfer link' })).toBeVisible();
    await panel.getByRole('button', { name: 'Cancel transfer offer' }).click();
    await expect(panel.getByRole('textbox', { name: 'Private transfer link' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Create transfer offer' })).toBeEnabled();
    expect((await transferStatus(page.request, paid.id, headers)).offer).toBeNull();
  } finally {
    await context.close();
  }
});

test('the sender receipt shows the saved offer after the create response is lost', { tag: '@smoke' }, async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const email = `transfer-create-lost-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), email, ['RR-M35-34'], true);
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: headers });
  try {
    await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const rider = await context.newPage();
    let offerPosts = 0;
    await rider.route(`**/api/rider/orders/${paid.id}/transfer`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      offerPosts += 1;
      expect((await route.fetch()).status()).toBe(201);
      await route.abort();
    });
    await rider.goto(`/#/orders/${paid.id}`);
    const panel = rider.getByRole('region', { name: 'Transfer registration' });
    await panel.getByLabel('Email the other rider signs in with').fill(RECIPIENT);
    await panel.getByRole('checkbox').check();
    await panel.getByRole('button', { name: 'Create transfer offer' }).click();

    await expect(panel.getByRole('alert')).toContainText('Cannot reach the CycleReg server.');
    await expect(panel.getByRole('status')).toContainText(`Offer open for ${RECIPIENT}.`);
    const status = await transferStatus(page.request, paid.id, headers);
    expect(status.offer?.recipientEmail).toBe(RECIPIENT);
    await expect(panel.getByRole('textbox', { name: 'Private transfer link' }))
      .toHaveValue(new RegExp(`#/rider-transfers/${encodeURIComponent(status.offer!.token)}$`));
    await expect(panel.getByRole('button', { name: 'Create transfer offer' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Check transfer offer again' })).toHaveCount(0);
    expect(offerPosts).toBe(1);
  } finally {
    await context.close();
  }
});

test('the sender receipt lets the rider check the offer again after the status read fails', async ({ baseURL, browser, page }) => {
  const { eventId, eventUrl } = await publishedDemo(page.request);
  await publishChange(page.request, eventUrl, (config) => {
    config.registration.riderTransfersEnabled = true;
    openRegistrationWindows(config);
  });
  const email = `transfer-read-retry-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const paid = await placeOrder(page.request, eventId, await currentConfig(page.request, eventUrl), email, ['RR-M35-34'], true);
  expect((await offerTransfer(page.request, paid.id, headers)).status()).toBe(201);
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: headers });
  try {
    await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
    const rider = await context.newPage();
    let failReads = true;
    await rider.route(`**/api/rider/orders/${paid.id}/transfer`, async (route) => {
      if (route.request().method() !== 'GET' || !failReads) return route.continue();
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary failure' }) });
    });
    await rider.goto(`/#/orders/${paid.id}`);
    const panel = rider.getByRole('region', { name: 'Transfer registration' });
    const retry = panel.getByRole('button', { name: 'Check transfer offer again' });

    await expect(panel.getByRole('alert')).toContainText('Transfer options could not load.');
    await expect(retry).toBeEnabled();
    await expect(panel.getByRole('textbox', { name: 'Private transfer link' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Cancel transfer offer' })).toHaveCount(0);

    await retry.click();
    await expect(panel.getByRole('alert')).toContainText('Try checking the offer again.');
    await expect(retry).toBeEnabled();

    failReads = false;
    await retry.click();
    await expect(panel.getByRole('alert')).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    await expect(panel.getByRole('status')).toContainText(`Offer open for ${RECIPIENT}.`);
    await expect(panel.getByRole('button', { name: 'Cancel transfer offer' })).toBeEnabled();
  } finally {
    await context.close();
  }
});

test('a transfer link needs sign-in and refuses a malformed link', { tag: '@smoke' }, async ({ baseURL, browser, page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-signin-${eventId}@example.test`;
  const paid = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const offer = (await (await offerTransfer(api, paid.id, { Authorization: `Bearer test:${senderEmail}` })).json()) as OfferView;

  const short = await api.get('/api/rider/transfers/too-short-token');
  expect(short.status()).toBe(400);
  expect(short.headers()['cache-control']).toBe('no-store');
  expect((await short.json()).error).toBe('Some fields are not valid.');
  const long = await api.get(`/api/rider/transfers/${'x'.repeat(65)}`);
  expect(long.status()).toBe(400);
  expect((await long.json()).error).toBe('Some fields are not valid.');
  const missing = await api.get('/api/rider/transfers/missing-transfer-token-value');
  expect(missing.status()).toBe(404);
  expect(missing.headers()['cache-control']).toBe('no-store');
  expect((await missing.json()).error).toBe('This transfer offer was not found.');

  await page.goto('/#/rider-transfers/too-short-token');
  await expect(page.getByRole('heading', { name: 'Registration transfer', level: 1 })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Some fields are not valid.');
  await expect(page.getByRole('button', { name: 'Accept registration transfer' })).toHaveCount(0);
  await expect(page.getByText(road.name)).toHaveCount(0);
  await expect(page.getByText(senderEmail)).toHaveCount(0);

  const anonymous = await browser.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    const unsigned = await anonymous.request.get(`/api/rider/transfers/${offer.token}`);
    expect(unsigned.status()).toBe(401);
    expect((await unsigned.json()).error).toBe('Sign in to continue.');

    const visitor = await anonymous.newPage();
    await visitor.goto(`/#/rider-transfers/${offer.token}`);
    await expect(visitor.getByRole('heading', { name: 'Sign in to CycleReg' })).toBeVisible();
    await expect(visitor.getByRole('heading', { name: 'Registration transfer', level: 1 })).toHaveCount(0);
    await expect(visitor.getByRole('button', { name: 'Accept registration transfer' })).toHaveCount(0);
    await expect(visitor.getByText(road.name)).toHaveCount(0);
    await expect(visitor.getByText(senderEmail)).toHaveCount(0);

    await visitor.getByRole('button', { name: 'Sign in with email' }).click();
    await visitor.getByLabel('Test email').fill(RECIPIENT);
    await visitor.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(visitor.getByRole('heading', { name: 'Registration transfer', level: 1 })).toBeVisible();
    await expect(visitor.getByRole('listitem')).toHaveText(road.name);
    await expect(visitor.getByRole('button', { name: 'Accept registration transfer' })).toBeVisible();
    await expect(visitor.getByText(senderEmail)).toHaveCount(0);
    await expect(visitor.getByText(paid.checkInCode!)).toHaveCount(0);
  } finally {
    await anonymous.close();
  }
});

test('an open transfer stops showing an entry the organizer withdrew', async ({ baseURL, browser, page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const crit = categoryByTiming(config, 'CR-M35-34');
  const senderEmail = `transfer-current-${eventId}@example.test`;
  const paid = await placeOrder(api, eventId, config, senderEmail, [road.id, crit.id], true);
  const offer = (await (await offerTransfer(api, paid.id, { Authorization: `Bearer test:${senderEmail}` })).json()) as OfferView;
  const recipient = { Authorization: `Bearer test:${RECIPIENT}` };
  const preview = async () => {
    const opened = await api.get(`/api/rider/transfers/${offer.token}`, { headers: recipient });
    expect(opened.status(), await opened.text()).toBe(200);
    expect(opened.headers()['cache-control']).toBe('no-store');
    return opened.json() as Promise<TransferLinkView>;
  };
  const reviewed = (entries: { id: string; categoryId: string }[]) => [...entries]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((entry) => ({ id: entry.categoryId, name: config.categories.find((category) => category.id === entry.categoryId)!.name }));
  const publishedVersion = await eventBodyVersion(api, eventUrl);
  const fields = { status: 'open', eventId, eventName: config.event.name, expiresAt: offer.expiresAt, waiverVersion: config.registration.waiverVersion, publishedVersion };

  expect(await preview()).toEqual({ ...fields, categories: reviewed(paid.entries) });

  const context = await browser.newContext({ baseURL, extraHTTPHeaders: recipient });
  try {
    await context.addInitScript((email) => sessionStorage.setItem('cyclereg.test-session', email), RECIPIENT);
    const rider = await context.newPage();
    await rider.goto(`/#/rider-transfers/${offer.token}`);
    const items = rider.getByRole('listitem');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toHaveText(road.name);
    await expect(items.nth(1)).toHaveText(crit.name);
    await expect(rider.getByText(senderEmail)).toHaveCount(0);
    await expect(rider.getByText(paid.checkInCode!)).toHaveCount(0);

    const other = paid.entries.find((entry) => entry.categoryId === crit.id)!;
    const withdrawn = await api.post(`/api/order-entries/${other.id}/withdraw`, { data: { reason: 'Fictional withdrawal while the offer is open' } });
    expect(withdrawn.status(), await withdrawn.text()).toBe(200);
    expect(await preview()).toEqual({ ...fields, categories: reviewed(paid.entries.filter((entry) => entry.id !== other.id)) });

    await rider.reload();
    await expect(items).toHaveCount(1);
    await expect(items).toHaveText(road.name);
    await expect(rider.getByRole('button', { name: 'Accept registration transfer' })).toBeVisible();
    await expect(rider.getByText(senderEmail)).toHaveCount(0);
    await expect(rider.getByText(paid.checkInCode!)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('acceptance is stored only with the publication and terms, and a later cancel is refused', async ({ page }) => {
  const api = page.request;
  const { eventId, eventUrl } = await publishedDemo(api);
  const config = await publishChange(api, eventUrl, (draft) => {
    draft.registration.riderTransfersEnabled = true;
    openRegistrationWindows(draft);
  });
  const road = categoryByTiming(config, 'RR-M35-34');
  const senderEmail = `transfer-record-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${senderEmail}` };
  const order = await placeOrder(api, eventId, config, senderEmail, [road.id], true);
  const first = (await (await offerTransfer(api, order.id, headers)).json()) as OfferView;
  expect((await cancelTransfer(api, order.id, first.id, headers)).status()).toBe(200);
  const second = (await (await offerTransfer(api, order.id, headers)).json()) as OfferView;

  const db = openDb(DATABASE_URL);
  try {
    const record = (id: string) => db.get<{ seq: string; accepted_at: string | null; accepted_version: number | null; accepted_terms_json: unknown; previous_json: unknown }>(
      'SELECT seq::text AS seq, accepted_at, accepted_version, accepted_terms_json, previous_json FROM rider_transfers WHERE id = $1', [id]);
    const open = await record(second.id);
    expect(open).toMatchObject({ accepted_at: null, accepted_version: null, accepted_terms_json: null, previous_json: null });
    expect(BigInt(open!.seq) > BigInt((await record(first.id))!.seq)).toBe(true);

    // previous_json travels with accepted_at because of the earlier pair check. These partial writes omit the publication or the terms.
    const at = `accepted_at = now(), previous_json = '{}'::jsonb`;
    const terms = `accepted_terms_json = '{}'::jsonb`;
    for (const change of ['accepted_version = 1', terms, at, `${at}, accepted_version = 1`, `${at}, ${terms}`]) {
      await expect(db.run(`UPDATE rider_transfers SET ${change} WHERE id = $1`, [second.id]), change)
        .rejects.toMatchObject({ code: '23514', constraint: 'rider_transfers_accepted_terms' });
    }
    expect(await record(second.id)).toEqual(open);

    expect(await db.run(`UPDATE rider_transfers SET ${at}, ${terms}, accepted_version = 1 WHERE id = $1`, [second.id])).toBe(1);
    for (const change of ['accepted_version = NULL', 'accepted_terms_json = NULL']) {
      await expect(db.run(`UPDATE rider_transfers SET ${change} WHERE id = $1`, [second.id]), change)
        .rejects.toMatchObject({ code: '23514', constraint: 'rider_transfers_accepted_terms' });
    }
  } finally {
    await db.close();
  }

  // The sender still manages the order, so cancel reaches the accepted offer instead of a missing registration.
  expect((await transferStatus(api, order.id, headers)).offer).toBeNull();
  const late = await cancelTransfer(api, order.id, second.id, headers);
  expect(late.status()).toBe(409);
  expect((await late.json()).error).toBe('The other rider already accepted this transfer.');
});
