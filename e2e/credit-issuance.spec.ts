// @covers src/server/creditIssuance.ts
// @covers src/server/creditBalance.ts
// @covers src/server/app.ts
import type { APIRequestContext } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// Fictional credit issuance against published demo events in the browser-test server (simulated payments).

const EXPIRES_AT = '2030-10-01T00:00:00Z';

type Config = {
  event: { isDemo: boolean };
  categories: { id: string; timingCode: string }[];
  registration: { waiverVersion: string };
};

async function publishedDemo(page: Page, isDemo = true) {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId, organizationId } = await created.json();
  const eventUrl = `/api/events/${eventId}`;
  if (!isDemo) {
    const draft = await (await page.request.get(eventUrl)).json();
    draft.config.event.isDemo = false;
    expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  }
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const config = (await (await page.request.get(eventUrl)).json()).config as Config;
  return { eventId: eventId as string, organizationId: organizationId as string, eventUrl, config };
}

async function confirmedOrder(request: APIRequestContext, eventId: string, config: Config, email: string, pay = true) {
  const headers = { Authorization: `Bearer test:${email}` };
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34');
  expect(category).toBeTruthy();
  const ordered = await request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: `credit-${eventId}`.slice(0, 64),
    selfRegistrationConfirmed: true,
    categoryIds: [category!.id],
    rider: {
      firstName: 'Fictional', lastName: 'Creditee', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0181' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Creditee', signerRole: 'rider' },
  } });
  expect(ordered.status(), await ordered.text()).toBe(201);
  const orderId = (await ordered.json()).id as string;
  if (pay) {
    const paid = await request.post(`/api/orders/${orderId}/payment`, { headers, data: { attemptId: `credit-paid-${orderId}`, outcome: 'success' } });
    expect(paid.status(), await paid.text()).toBe(200);
  }
  return { orderId, headers };
}

test('finance issues one fictional credit and the rider sees it without the reason', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page);
  const riderEmail = `credit-rider-${eventId}@example.test`;
  const { orderId, headers: rider } = await confirmedOrder(page.request, eventId, config, riderEmail);
  const financeEmail = `credit-finance-${eventId}@example.test`;
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
  const finance = { Authorization: `Bearer test:${financeEmail}` };
  const payload = { requestId: 'issue-e2e-a', recipientOrderId: orderId, cents: 5000, expiresAt: EXPIRES_AT, reason: 'Fictional club credit' };
  const issue = (data: object, headers: Record<string, string>) => page.request.post(`${eventUrl}/demo-credits`, { headers, data });

  expect((await issue(payload, rider)).status()).toBe(404);
  expect((await issue({ ...payload, expiresAt: '2020-01-01T00:00:00Z' }, finance)).status()).toBe(422);
  expect((await issue({ ...payload, riderAccountId: 'account_other' }, finance)).status()).toBe(400);

  const first = await issue(payload, finance);
  expect(first.status(), await first.text()).toBe(201);
  const issued = await first.json();
  expect(issued).toEqual({ id: expect.any(String), issuedCents: 5000, expiresAt: '2030-10-01T00:00:00.000Z', reused: false });

  const replay = await issue(payload, finance);
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toEqual({ ...issued, reused: true });
  expect((await issue({ ...payload, cents: 6000 }, finance)).status()).toBe(409);
  expect((await issue({ ...payload, reason: 'Different fictional reason' }, finance)).status()).toBe(409);

  const listed = await page.request.get('/api/rider/demo-credits', { headers: rider });
  expect(listed.status()).toBe(200);
  expect(listed.headers()['cache-control']).toBe('no-store');
  const credits = await listed.json();
  expect(credits).toEqual([{ id: issued.id, organizationName: expect.any(String), issuedCents: 5000, availableCents: 5000, expiresAt: expect.any(String), expired: false }]);
  expect(credits[0]).not.toHaveProperty('reason');
  expect(await (await page.request.get('/api/rider/demo-credits', { headers: finance })).json()).toEqual([]);
});

test('refuses credit for unpaid orders, orders from other events, and non-demo events', async ({ page }) => {
  const demo = await publishedDemo(page);
  const unpaid = await confirmedOrder(page.request, demo.eventId, demo.config, `credit-unpaid-${demo.eventId}@example.test`, false);
  const base = { requestId: 'issue-e2e-refused', cents: 2500, expiresAt: EXPIRES_AT, reason: 'Fictional refusal check' };
  const unpaidIssue = await page.request.post(`${demo.eventUrl}/demo-credits`, { data: { ...base, recipientOrderId: unpaid.orderId } });
  expect(unpaidIssue.status()).toBe(404);

  const other = await publishedDemo(page);
  const otherOrder = await confirmedOrder(page.request, other.eventId, other.config, `credit-other-${other.eventId}@example.test`);
  const crossEvent = await page.request.post(`${demo.eventUrl}/demo-credits`, { data: { ...base, recipientOrderId: otherOrder.orderId } });
  expect(crossEvent.status()).toBe(404);

  const real = await publishedDemo(page, false);
  // The non-demo gate refuses before any order lookup (its registration window is not open yet).
  const refused = await page.request.post(`${real.eventUrl}/demo-credits`, { data: { ...base, recipientOrderId: otherOrder.orderId } });
  expect(refused.status()).toBe(409);
  expect(await (await page.request.get('/api/rider/demo-credits', { headers: otherOrder.headers })).json()).toEqual([]);
});
