// @covers src/server/app.ts
// @covers src/server/orders.ts
// @covers src/web/api.ts
// @covers src/web/registrations/OrderRow.tsx
import type { APIRequestContext } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { expectedRider } from './support/license';
import { publishReviewed } from './support/publish';

const OLD_LICENSE = 'OLD-1111';
const NEW_LICENSE = 'NEW-9999';
const RELOAD = 'Reload this page and review the license again.';
const STALE = "This rider's details changed since you opened this page. Reload and review the license again.";

type ShownRider = ReturnType<typeof expectedRider>;

/** A paid fictional entry whose license the organizer has not reviewed. */
async function paidRider(api: APIRequestContext) {
  const { eventId } = await (await api.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(api, eventUrl, { acknowledgeWarnings: true })).ok()).toBe(true);
  const { config } = await (await api.get(eventUrl)).json();
  const category = config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  const created = await api.post(`/api/rider/events/${eventId}/orders`, {
    data: {
      clientRequestId: `license-shown-${eventId}`,
      categoryIds: [category.id],
      rider: {
        firstName: 'Riley', lastName: 'Ledger', email: `riley.ledger.${eventId}@example.test`, team: '',
        licenseNumber: OLD_LICENSE,
        racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
        collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
      },
      waiver: {
        version: config.registration.waiverVersion, read: true, agreed: true,
        signatureName: 'Riley Ledger', signerRole: 'rider',
      },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const held = await created.json();
  const paid = await api.post(`/api/orders/${held.id}/payment`, {
    data: { attemptId: `license-shown-paid-${held.id}`, outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  const loaded = await api.get(`/api/orders/${held.id}`);
  expect(loaded.status(), await loaded.text()).toBe(200);
  const order = await loaded.json();
  return { eventId, order, shown: expectedRider(order.rider) as ShownRider, entryId: order.entries[0].id as string };
}

function review(api: APIRequestContext, entryId: string, data: Record<string, unknown>) {
  return api.post(`/api/order-entries/${entryId}/license-review`, { data });
}

test('a license review is refused without the rider the page showed, or after that license changed (#678)', { tag: '@smoke' }, async ({ page }) => {
  const api = page.request;
  const { order, shown, entryId } = await paidRider(api);
  const reviewUrl = `/api/order-entries/${entryId}/license-review`;

  const missing = await api.post(reviewUrl, { data: { note: 'Fictional review from a page that did not name the rider' } });
  expect(missing.status()).toBe(400);
  expect((await missing.json()).details).toContainEqual({ path: 'expectedRider', message: RELOAD });
  expect((await api.post(reviewUrl, { data: {} })).status()).toBe(400);
  expect((await (await api.get(`/api/orders/${order.id}`)).json()).entries[0].licenseReviewed).toBe(false);

  const named = await review(api, entryId, { note: 'Fictional review of the license on the page', expectedRider: shown });
  expect(named.status(), await named.text()).toBe(200);
  expect((await named.json()).entries[0].licenseReviewed).toBe(true);

  const fixed = await api.post(`/api/orders/${order.id}/rider-corrections`, {
    data: { changes: { licenseNumber: NEW_LICENSE }, reason: 'Fictional license typo' },
  });
  expect(fixed.status(), await fixed.text()).toBe(200);

  const stale = await review(api, entryId, { note: 'Fictional review of the old license', expectedRider: shown });
  expect(stale.status()).toBe(409);
  expect((await stale.json()).error).toBe(STALE);
  const untouched = await (await api.get(`/api/orders/${order.id}`)).json();
  expect(untouched.rider.licenseNumber).toBe(NEW_LICENSE);
  expect(untouched.entries[0]).toMatchObject({ licenseReviewed: false, licenseReviewNote: null });

  const current = await review(api, entryId, {
    note: 'Fictional review of the corrected license',
    expectedRider: { ...shown, licenseNumber: NEW_LICENSE },
  });
  expect(current.status(), await current.text()).toBe(200);
  expect((await current.json()).entries[0]).toMatchObject({
    licenseReviewed: true,
    licenseReviewNote: 'Fictional review of the corrected license',
  });
});

test('the registrations page reviews the rider it loaded, and a stale page has to reload', async ({ page }) => {
  const api = page.request;
  const { eventId, order, shown, entryId } = await paidRider(api);
  const orderRow = () => page.locator('.order', { hasText: 'Riley Ledger' });

  await openRegistration(page, eventId);
  await orderRow().getByRole('button', { name: 'Review license' }).click();
  const fixed = await api.post(`/api/orders/${order.id}/rider-corrections`, {
    data: { changes: { licenseNumber: NEW_LICENSE }, reason: 'Fictional license typo' },
  });
  expect(fixed.status(), await fixed.text()).toBe(200);

  const staleResponse = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().endsWith(`/api/order-entries/${entryId}/license-review`));
  await orderRow().getByRole('button', { name: 'Mark reviewed' }).click();
  const stale = await staleResponse;
  expect(stale.status()).toBe(409);
  expect(stale.request().postDataJSON()).toEqual({ expectedRider: shown });
  await expect(orderRow().getByRole('alert')).toHaveText(STALE);
  await expect(orderRow().getByText('License reviewed')).toHaveCount(0);
  const untouched = await (await api.get(`/api/orders/${order.id}`)).json();
  expect(untouched.entries[0].licenseReviewed).toBe(false);

  // The same address does not remount the list, so reload the way the refusal tells the organizer to.
  await page.reload();
  await page.getByLabel('Find a registration').fill('Riley Ledger');
  await expect(orderRow().getByRole('button', { name: 'Review license' })).toBeVisible();
  await orderRow().getByRole('button', { name: 'Review license' }).click();
  const currentResponse = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().endsWith(`/api/order-entries/${entryId}/license-review`));
  await orderRow().getByRole('button', { name: 'Mark reviewed' }).click();
  const current = await currentResponse;
  expect(current.status()).toBe(200);
  expect(current.request().postDataJSON()).toEqual({ expectedRider: { ...shown, licenseNumber: NEW_LICENSE } });
  await expect(orderRow().getByText('License reviewed')).toBeVisible();
});

async function openRegistration(page: Page, eventId: string) {
  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByLabel('Find a registration').fill('Riley Ledger');
  await expect(page.locator('.order', { hasText: 'Riley Ledger' }).getByRole('button', { name: 'Review license' })).toBeVisible();
}
