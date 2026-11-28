// @covers src/server/auth.ts
import { E2E_ORGANIZER, expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

// Organizer roles need a session with a verified second factor. The local test sign-in
// (Bearer test:<address>) counts as verified. Bearer test-no-mfa:<address> is the same
// fictional account without it. Riders stay on email sign-in. Someone with no role still
// gets 404, so the refusal does not reveal that an event or order exists.

const SECOND_FACTOR_REQUIRED =
  'Organizer roles need two-step verification. Turn it on in your account settings, sign in again, then retry.';

function withoutMfa(email: string) {
  return { Authorization: `Bearer test-no-mfa:${email}` };
}

test('an organizer without two-step verification cannot open the event', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();

  const context = await browser.newContext({ baseURL });
  await context.addInitScript((email) => sessionStorage.setItem('cyclereg.test-session', email), E2E_ORGANIZER);
  const organizer = await context.newPage();
  await organizer.route('**/api/**', async (route) => {
    const headers = route.request().headers();
    headers.authorization = `Bearer test-no-mfa:${E2E_ORGANIZER}`;
    await route.continue({ headers });
  });
  try {
    await organizer.goto(`/#/events/${eventId}`);
    await expect(organizer.getByRole('alert')).toHaveText(SECOND_FACTOR_REQUIRED);
    await expect(organizer.getByRole('heading', { name: 'Saturday road race' })).toHaveCount(0);
  } finally {
    await context.close();
  }

  await page.goto(`/#/events/${eventId}`);
  await expect(page.getByRole('heading', { name: 'Saturday road race', level: 2 })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('organizer orders stay hidden without two-step verification, and a non-member still gets nothing', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const orders = `/api/events/${eventId}/orders`;

  const refused = await page.request.get(orders, { headers: withoutMfa(E2E_ORGANIZER) });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error).toBe(SECOND_FACTOR_REQUIRED);
  expect((await page.request.get(orders)).status()).toBe(200);

  const outsider = 'outsider@example.test';
  expect((await page.request.get(orders, { headers: withoutMfa(outsider) })).status()).toBe(404);
  expect((await page.request.get(orders, { headers: { Authorization: `Bearer test:${outsider}` } })).status()).toBe(404);
});

test('a rider registers and reads their order without two-step verification', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const category = config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  const email = 'mfa.rider@example.test';
  const rider = withoutMfa(email);
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
    headers: rider,
    data: {
      clientRequestId: 'mfa-rider-0001',
      categoryIds: [category.id],
      rider: {
        firstName: 'Test', lastName: 'Rider', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
        competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Test Contact', phone: '555-555-0199' },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Test Rider', signerRole: 'rider' },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id: orderId } = await created.json();

  expect((await page.request.get(`/api/orders/${orderId}`, { headers: rider })).status()).toBe(200);
  const organizer = await page.request.get(`/api/orders/${orderId}`, { headers: withoutMfa(E2E_ORGANIZER) });
  expect(organizer.status()).toBe(403);
  expect((await organizer.json()).error).toBe(SECOND_FACTOR_REQUIRED);
  expect((await page.request.get(`/api/orders/${orderId}`)).status()).toBe(200);
});
