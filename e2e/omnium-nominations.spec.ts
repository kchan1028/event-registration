// @covers src/server/omniumNominations.ts
// @covers src/server/app.ts
// @covers src/server/db.ts
import type { APIResponse } from '@playwright/test';
import { parseCsv } from '../src/shared/csv';
import type { EventConfig } from '../src/shared/schema';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

/**
 * Omnium nomination review (product.md "Omnium and stage-race setup"). A paid package with a podium nomination
 * is listed for an owner or registration manager to accept or decline. The review is its own record: payment,
 * the quote, and the entries stay as they were, and a later withdrawal only flags the nomination for another look.
 */

const ORGANIZER = 'organizer@example.test';

type Review = { decision: string; reason: string; reviewedBy: string; reviewedAt: string };
type Nomination = {
  orderId: string;
  orderNumber: string;
  riderName: string;
  code: string;
  label: string;
  entriesActive: boolean;
  review: Review | null;
  history: Review[];
};
type HeldOrder = { id: string; orderNumber: string; entries: { id: string; categoryId: string; status: string }[] };

const rider = (firstName: string, email: string, racingAge = 40) => ({
  firstName,
  lastName: 'Fictional',
  email,
  team: '',
  racingAge,
  licenseCategory: '3',
  licenseType: 'annual',
  competitionClass: 'men',
  collegiateDivision: null,
  guardian: null,
  emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
});

async function publishedOmnium(page: Page) {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId, organizationId } = await created.json() as { eventId: string; organizationId: string };
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json() as {
    config: { categories: { id: string; timingCode: string }[]; registration: { waiverVersion: number; bundles: { id: string; omnium?: { code: string; label: string } }[] } };
  };
  const bundle = config.registration.bundles[0];
  expect(bundle?.omnium).toEqual({ code: 'BERKELEY-OMNIUM', label: 'Berkeley Omnium podium' });
  const categoryId = (code: string) => {
    const category = config.categories.find((row) => row.timingCode === code);
    expect(category, code).toBeTruthy();
    return category!.id;
  };
  return { eventId, organizationId, nominationsUrl: `${eventUrl}/omnium-nominations`, waiverVersion: config.registration.waiverVersion, bundleId: bundle.id, categoryId };
}

async function place(page: Page, event: Awaited<ReturnType<typeof publishedOmnium>>, key: string, categoryIds: string[], person: ReturnType<typeof rider>, options: { bundle?: boolean; pay?: boolean } = {}) {
  const created = await page.request.post(`/api/rider/events/${event.eventId}/orders`, { data: {
    clientRequestId: `nominate-${key}`,
    categoryIds,
    ...(options.bundle === false ? {} : { bundleIntent: event.bundleId }),
    rider: person,
    waiver: { version: event.waiverVersion, read: true, agreed: true, signatureName: `${person.firstName} Fictional`, signerRole: 'rider' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const held = await created.json() as HeldOrder;
  if (options.pay === false) return held;
  const paid = await page.request.post(`/api/orders/${held.id}/payment`, { data: { attemptId: `nominate-pay-${key}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  return paid.json() as Promise<HeldOrder>;
}

function review(page: Page, url: string, orderId: string, decision: string, reason: string, email?: string) {
  return page.request.post(`${url}/${orderId}/review`, { headers: email ? { Authorization: `Bearer test:${email}` } : undefined, data: { decision, reason } });
}

async function fieldError(response: APIResponse, path: string, message: string) {
  expect(response.status(), await response.text()).toBe(400);
  expect(await response.json()).toEqual({ error: 'Some fields are not valid.', details: [{ path, message }] });
}

test('an organizer accepts a paid omnium nomination and leaves payment and entries unchanged', { tag: '@smoke' }, async ({ page }) => {
  const event = await publishedOmnium(page);
  const road = event.categoryId('RR-M35-34');
  const crit = event.categoryId('CR-M35-34');
  const nominated = await place(page, event, 'paid-pkg', [road, crit], rider('Avery', 'avery.nomination@example.test'));
  // A single race is not a nominating package, so the paid order must stay off the list.
  const single = await place(page, event, 'single', [event.categoryId('RR-E3')], rider('Blake', 'blake.single@example.test'), { bundle: false });

  const waiting = await (await page.request.get(event.nominationsUrl)).json() as Nomination[];
  expect(waiting.map((row) => row.orderId)).toEqual([nominated.id]);
  expect(waiting.some((row) => row.orderId === single.id)).toBe(false);
  expect(waiting[0]).toMatchObject({
    orderId: nominated.id,
    orderNumber: nominated.orderNumber,
    riderName: 'Avery Fictional',
    code: 'BERKELEY-OMNIUM',
    label: 'Berkeley Omnium podium',
    entriesActive: true,
    review: null,
    history: [],
  });

  const accepted = await review(page, event.nominationsUrl, nominated.id, 'accepted', '  Both races entered in the masters field  ');
  expect(accepted.status(), await accepted.text()).toBe(200);
  const [row] = await accepted.json() as Nomination[];
  expect(row.review?.reviewedAt).toEqual(expect.any(String));
  expect(Number.isNaN(Date.parse(row.review!.reviewedAt))).toBe(false);
  expect(row.review).toEqual({
    decision: 'accepted',
    reason: 'Both races entered in the masters field',
    reviewedBy: ORGANIZER,
    reviewedAt: row.review!.reviewedAt,
  });
  expect(row.history).toEqual([row.review]);

  const order = await (await page.request.get(`/api/orders/${nominated.id}`)).json();
  expect(order.status).toBe('confirmed');
  expect(order.entries.map((entry: { status: string }) => entry.status)).toEqual(['confirmed', 'confirmed']);
  expect(order.quote.bundle.omnium).toMatchObject({ code: 'BERKELEY-OMNIUM', status: 'needs_review', categoryIds: [road, crit] });
});

test('a later decline supersedes an acceptance, and withdrawing a nominated entry only flags it', { tag: '@smoke' }, async ({ page }) => {
  const event = await publishedOmnium(page);
  const nominated = await place(page, event, 'flagged', [event.categoryId('RR-M35-34'), event.categoryId('CR-M35-34')], rider('Casey', 'casey.nomination@example.test'));
  const accepted = await review(page, event.nominationsUrl, nominated.id, 'accepted', 'Both races paid');
  expect(accepted.status(), await accepted.text()).toBe(200);
  const original = (await accepted.json() as Nomination[])[0].review;
  expect(original).toMatchObject({ decision: 'accepted', reason: 'Both races paid', reviewedBy: ORGANIZER });

  const crit = nominated.entries.find((entry) => entry.categoryId === event.categoryId('CR-M35-34'));
  expect(crit).toBeTruthy();
  const withdrawn = await page.request.post(`/api/order-entries/${crit!.id}/withdraw`, { data: { reason: 'Fictional withdrawal for the test' } });
  expect(withdrawn.status(), await withdrawn.text()).toBe(200);

  const flagged = (await (await page.request.get(event.nominationsUrl)).json() as Nomination[])[0];
  expect(flagged.entriesActive).toBe(false);
  expect(flagged.review).toEqual(original);
  expect(flagged.history).toEqual([original]);

  const declined = await review(page, event.nominationsUrl, nominated.id, 'declined', 'Withdrew from the criterium');
  expect(declined.status(), await declined.text()).toBe(200);
  const current = (await declined.json() as Nomination[])[0];
  expect(current.entriesActive).toBe(false);
  expect(current.review).toMatchObject({ decision: 'declined', reason: 'Withdrew from the criterium', reviewedBy: ORGANIZER });
  expect(current.history).toEqual([original, current.review]);

  const order = await (await page.request.get(`/api/orders/${nominated.id}`)).json() as HeldOrder & { status: string };
  expect(order.status).toBe('confirmed');
  expect(order.entries.find((entry) => entry.id === crit!.id)?.status).toBe('withdrawn');
  expect(order.entries.find((entry) => entry.id !== crit!.id)?.status).toBe('confirmed');
});

test('review refuses a bad reason, a nomination the list does not show, and anyone who is not an owner or registration manager', async ({ page }) => {
  const event = await publishedOmnium(page);
  const road = event.categoryId('RR-M50-34');
  const crit = event.categoryId('CR-M50-34');
  const nominated = await place(page, event, 'rules', [road, crit], rider('Drew', 'drew.nomination@example.test', 55));
  const single = await place(page, event, 'rules-single', [event.categoryId('RR-E3')], rider('Eden', 'eden.single@example.test'), { bundle: false });
  const unpaid = await place(page, event, 'rules-unpaid', [event.categoryId('RR-M35-34'), event.categoryId('CR-M35-34')], rider('Finn', 'finn.unpaid@example.test'), { pay: false });

  const post = (orderId: string, decision: string, reason: string, email?: string) => review(page, event.nominationsUrl, orderId, decision, reason, email);
  await fieldError(await post(nominated.id, 'declined', 'no'), 'reason', 'Give a reason of at least 3 characters.');
  // Two emoji are two characters, so the reason is too short. Three hundred emoji fit; three hundred and one do not.
  await fieldError(await post(nominated.id, 'declined', '🚴🚴'), 'reason', 'Give a reason of at least 3 characters.');
  await fieldError(await post(nominated.id, 'declined', '🚴'.repeat(301)), 'reason', 'Shorten the reason to 300 characters.');
  await fieldError(await post(nominated.id, 'declined', 'yes\u0000'), 'reason', 'Remove the hidden character from the reason.');
  await fieldError(await post(nominated.id, 'maybe', 'Not a decision'), 'decision', 'Invalid option: expected one of "accepted"|"declined"');
  expect((await (await page.request.get(event.nominationsUrl)).json() as Nomination[])[0].review).toBeNull();

  const manager = 'nom.manager@example.test';
  const volunteer = 'nom.volunteer@example.test';
  const finance = 'nom.finance@example.test';
  for (const [email, role] of [[manager, 'registration_manager'], [volunteer, 'check_in_volunteer'], [finance, 'finance']] as const) {
    expect((await page.request.post(`/api/organizations/${event.organizationId}/members`, { data: { email, role } })).status()).toBe(200);
  }

  const three = await post(nominated.id, 'accepted', '🚴🚴🚴', manager);
  expect(three.status(), await three.text()).toBe(200);
  expect((await three.json() as Nomination[])[0].review).toMatchObject({ decision: 'accepted', reason: '🚴🚴🚴', reviewedBy: manager });

  const threeHundred = '🚴'.repeat(300);
  const full = await post(nominated.id, 'accepted', threeHundred);
  expect(full.status(), await full.text()).toBe(200);
  const recorded = (await full.json() as Nomination[])[0];
  expect(recorded.review).toMatchObject({ decision: 'accepted', reason: threeHundred, reviewedBy: ORGANIZER });
  expect(recorded.history.map((item) => item.reason)).toEqual(['🚴🚴🚴', threeHundred]);

  await fieldError(await post(nominated.id, 'declined', '🚴'.repeat(301)), 'reason', 'Shorten the reason to 300 characters.');
  expect((await (await page.request.get(event.nominationsUrl)).json() as Nomination[])[0].history).toHaveLength(2);

  const noNomination = 'This order has no omnium nomination that can be reviewed: it needs a paid, live order bought with a nominating package.';
  for (const orderId of [single.id, unpaid.id]) {
    const refused = await post(orderId, 'accepted', 'Not on the list');
    expect(refused.status(), await refused.text()).toBe(409);
    expect(await refused.json()).toEqual({ error: noNomination });
  }
  const missing = await post('not-an-order', 'accepted', 'No such order');
  expect(missing.status(), await missing.text()).toBe(404);
  expect(await missing.json()).toEqual({ error: 'Order not found.' });

  for (const email of [volunteer, finance]) {
    const listed = await page.request.get(event.nominationsUrl, { headers: { Authorization: `Bearer test:${email}` } });
    expect(listed.status(), await listed.text()).toBe(403);
    expect(await listed.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    const attempted = await post(nominated.id, 'declined', 'Not allowed', email);
    expect(attempted.status(), await attempted.text()).toBe(403);
    expect(await attempted.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
  }
  const outsider = await page.request.get(event.nominationsUrl, { headers: { Authorization: 'Bearer test:outsider@example.test' } });
  expect(outsider.status(), await outsider.text()).toBe(404);
  expect(await outsider.json()).toEqual({ error: 'Event not found.' });
  expect((await (await page.request.get(event.nominationsUrl)).json() as Nomination[])[0].history).toHaveLength(2);
});

test('daily classifications and reviewed overall participation use one place in each race', async ({ page }) => {
  const event = await publishedOmnium(page);
  const eventUrl = `/api/events/${event.eventId}`;
  const { config, revision } = await (await page.request.get(eventUrl)).json() as { config: EventConfig; revision: number };
  const road = config.categories.find((category) => category.id === event.categoryId('RR-M35-34'))!;
  const crit = event.categoryId('CR-M35-34');
  const primary = road.classifications[0].code;
  road.cap = 40;

  road.classifications.push({ code: 'FICT-DAILY-CLASS', label: 'Fictional daily classification' });
  const unreviewed = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(unreviewed.status(), await unreviewed.text()).toBe(200);
  const refused = await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true });
  expect(refused.status(), await refused.text()).toBe(422);
  road.dualScoringApproved = true;
  const savedRevision = (await (await page.request.get(eventUrl)).json()).revision;
  const reviewed = await page.request.put(`${eventUrl}/config`, { data: { config, revision: savedRevision } });
  expect(reviewed.status(), await reviewed.text()).toBe(200);
  const published = await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true });
  expect(published.status(), await published.text()).toBe(200);

  const publicUrl = `/api/public/events/${event.eventId}`;
  const before = (await (await page.request.get(publicUrl)).json()).remaining[road.id] as number;
  const order = await place(page, event, 'one-place', [road.id, crit], rider('Jamie', 'jamie.daily-overall@example.test'));
  expect(order.entries.map((entry) => entry.categoryId).sort()).toEqual([road.id, crit].sort());
  const accepted = await review(page, event.nominationsUrl, order.id, 'accepted', 'Fictional two-day overall review');
  expect(accepted.status(), await accepted.text()).toBe(200);
  expect((await (await page.request.get(publicUrl)).json()).remaining[road.id]).toBe(before - 1);
  const startList = await page.request.get(`${eventUrl}/start-lists/${road.raceId}/csv`);
  expect(startList.ok()).toBe(true);
  const [columns, ...rows] = parseCsv(await startList.text());
  const forOrder = rows.filter((row) => row[columns.indexOf('entry_id')] === order.entries.find((entry) => entry.categoryId === road.id)?.id);
  expect(forOrder).toHaveLength(1);
  expect(forOrder[0][columns.indexOf('category_code')]).toBe(primary);
  expect(forOrder[0][columns.indexOf('overall_code')]).toBe('BERKELEY-OMNIUM');
});
