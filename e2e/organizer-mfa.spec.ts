// @covers src/server/auth.ts
// @covers src/server/app.ts
// @covers src/web/App.tsx
// @covers src/web/auth.tsx
// @covers src/web/SecondFactorNotice.tsx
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
    const prompted = organizer.waitForResponse((r) => new URL(r.url()).pathname === '/api/me');
    await organizer.goto(`/#/events/${eventId}`);
    expect((await (await prompted).json()).secondFactorRequired).toBe(true);
    await expect(organizer.getByRole('alert')).toHaveText(SECOND_FACTOR_REQUIRED);
    await expect(organizer.getByRole('heading', { name: 'Saturday road race' })).toHaveCount(0);
    // The closed organizer page says why, before the rider looks for a missing event.
    const notice = organizer.getByRole('status').filter({ hasText: 'Turn on two-step verification to use your organizer roles.' });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Organizer pages stay closed until you add an authenticator app to your account as two-step verification and sign in again.');
    await expect(notice).toContainText('Your own registrations still work.');
    await expect(notice.getByRole('button', { name: 'Turn on two-step verification' })).toHaveCount(0);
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

test('an organizer without two-step verification sees how to turn it on; a rider does not', async ({ browser, baseURL }) => {
  const open = async (email: string, header: string) => {
    const context = await browser.newContext({ baseURL });
    await context.addInitScript((e) => sessionStorage.setItem('cyclereg.test-session', e), email);
    const page = await context.newPage();
    await page.route('**/api/**', async (route) => route.continue({ headers: { ...route.request().headers(), authorization: `${header}${email}` } }));
    return { context, page };
  };
  const organizer = await open(E2E_ORGANIZER, 'Bearer test-no-mfa:');
  const rider = await open('mfa.rider@example.test', 'Bearer test-no-mfa:');
  const verified = await open(E2E_ORGANIZER, 'Bearer test:');
  try {
    // A role is needed before the prompt applies: create an organization for the organizer.
    expect((await verified.page.request.post('/api/demo', { headers: { Authorization: `Bearer test:${E2E_ORGANIZER}` } })).ok()).toBe(true);
    const prompted = organizer.page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me');
    await organizer.page.goto('/#/');
    expect((await (await prompted).json()).secondFactorRequired).toBe(true);
    const notice = organizer.page.getByRole('status').filter({ hasText: 'Turn on two-step verification to use your organizer roles.' });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Organizer pages stay closed until you add an authenticator app to your account as two-step verification and sign in again.');
    await expect(notice).toContainText('Your own registrations still work.');
    // The test sign-in has no account settings to open, so only signing out is offered.
    await expect(notice.getByRole('button', { name: 'Sign out to sign in again' })).toBeVisible();
    await expect(notice.getByRole('button', { name: 'Turn on two-step verification' })).toHaveCount(0);
    await organizer.page.setViewportSize({ width: 390, height: 800 });
    expect(await organizer.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // Another signed-in page keeps the notice.
    // Their own registrations still load without a second factor. Other specs may have left orders for this shared
    // account, so the check is that the list loads without an error, not that it is empty.
    const ownList = organizer.page.waitForResponse((r) => new URL(r.url()).pathname === '/api/rider/registrations');
    await organizer.page.goto('/#/my-registrations');
    expect((await ownList).status()).toBe(200);
    await expect(organizer.page.getByRole('heading', { name: 'My registrations', level: 1 })).toBeVisible();
    await expect(notice).toBeVisible();
    await expect(organizer.page.getByRole('alert')).toHaveCount(0);
    expect(await organizer.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // Public pages do not mount the notice, even for this organizer.
    await organizer.page.goto('/#/register');
    await expect(organizer.page.getByRole('heading', { name: 'Choose an event', level: 1 })).toBeVisible();
    await expect(organizer.page.getByText('Turn on two-step verification to use your organizer roles.')).toHaveCount(0);

    // Wait for the account answer the notice reads, so its absence is checked after it could have appeared.
    const settled = async (page: typeof rider.page, url: string) => {
      const answer = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me');
      await page.goto(url);
      expect((await (await answer).json()).secondFactorRequired).toBe(false);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByText('Turn on two-step verification to use your organizer roles.')).toHaveCount(0);
    };
    await settled(rider.page, '/#/my-registrations');
    await settled(verified.page, '/#/');

    await organizer.page.goto('/#/');
    await expect(notice).toBeVisible();
    await notice.getByRole('button', { name: 'Sign out to sign in again' }).click();
    await expect(organizer.page.getByRole('heading', { name: 'Sign in to CycleReg' })).toBeVisible();
    await expect(organizer.page.getByText('Turn on two-step verification to use your organizer roles.')).toHaveCount(0);
    expect(await organizer.page.evaluate(() => sessionStorage.getItem('cyclereg.test-session'))).toBeNull();
  } finally {
    await Promise.all([organizer.context.close(), rider.context.close(), verified.context.close()]);
  }
});

test('an account given an organizer role during the session sees the notice on the next page', async ({ browser, baseURL }) => {
  // A fresh address each run, so a repeat run on the same database starts with no role.
  const email = `mfa.newcomer.${Date.now()}@example.test`;
  const context = await browser.newContext({ baseURL });
  await context.addInitScript((e) => sessionStorage.setItem('cyclereg.test-session', e), email);
  const page = await context.newPage();
  await page.route('**/api/**', async (route) => route.continue({ headers: { ...route.request().headers(), authorization: `Bearer test-no-mfa:${email}` } }));
  const notice = page.getByText('Turn on two-step verification to use your organizer roles.');
  try {
    const before = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me');
    await page.goto('/#/my-registrations');
    expect((await (await before).json()).secondFactorRequired).toBe(false);
    await expect(notice).toHaveCount(0);
    // A role arrives from elsewhere (a verified session of the same person creates an organization).
    expect((await page.request.post('/api/organizations', { headers: { Authorization: `Bearer test:${email}` }, data: { name: 'Newcomer Velo' } })).ok()).toBe(true);
    const after = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me');
    await page.evaluate(() => { window.location.hash = '#/'; });
    expect((await (await after).json()).secondFactorRequired).toBe(true);
    await expect(notice).toBeVisible();
  } finally {
    await context.close();
  }
});
