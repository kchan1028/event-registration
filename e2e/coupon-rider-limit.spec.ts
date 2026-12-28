// @covers src/server/coupons.ts
// @covers src/shared/coupons.ts
// @covers src/shared/riderIdentity.ts
// @covers src/web/Coupons.tsx
// @covers src/web/Registrations.tsx
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

/* A per-rider coupon also counts a junior who has no email of their own, matched by name and a
 * shared rider or guardian email. A sibling on the same guardian email is a different rider.
 * A new code whose end has already passed is refused, and a code past its end is marked Ended. */

const RIDER = {
  firstName: 'Ana', lastName: 'Fictional', email: '', team: '', racingAge: 17, licenseCategory: '5',
  licenseType: 'annual', competitionClass: 'men', collegiateDivision: null,
  guardian: { name: 'Pat Fictional', relationship: 'Parent', email: 'pat.guardian@example.test', phone: '' },
  emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
};

async function publishedDemo(page: Page) {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json();
  const categoryId = (timingCode: string) => config.categories.find((c: { timingCode: string }) => c.timingCode === timingCode).id as string;
  const waiver = { version: config.registration.waiverVersion as string, read: true, agreed: true, signatureName: 'Pat Fictional', signerRole: 'guardian' as const };
  return { eventId, categoryId, waiver };
}

test('a junior with no email uses a per-rider coupon once, and a sibling can still use it', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, categoryId, waiver } = await publishedDemo(page);
  const coupon = await page.request.post(`/api/events/${eventId}/coupons`, {
    data: { kind: 'percent', code: 'ONCE', percent: 20, categoryIds: [], validFrom: null, validUntil: null, maxRedemptions: null, maxPerRider: 1 },
  });
  expect(coupon.status(), await coupon.text()).toBe(201);

  const order = (id: string, timingCode: string, rider: object) => page.request.post(`/api/rider/events/${eventId}/orders`, {
    data: { clientRequestId: `junior-limit-${id}`, categoryIds: [categoryId(timingCode)], rider, waiver, couponCode: 'ONCE' },
  });
  const held = await order('first', 'RR-J1718', RIDER);
  expect(held.status(), await held.text()).toBe(201);
  expect((await held.json()).couponCode).toBe('ONCE');

  for (const [id, rider] of [
    ['same-guardian', RIDER],
    ['own-email', { ...RIDER, email: 'ana.fictional@example.test' }],
  ] as const) {
    const again = await order(id, 'CR-45', rider);
    expect(again.status(), id).toBe(409);
    expect((await again.json()).error, id).toMatch(/once per rider.*Nothing was held/);
  }

  const orders = () => page.request.get(`/api/events/${eventId}/orders`).then(async (response) => {
    expect(response.status()).toBe(200);
    return response.json() as Promise<{ couponCode: string | null; rider: { firstName: string } }[]>;
  });
  expect(await orders()).toHaveLength(1);

  const sibling = await order('sibling', 'CR-45', { ...RIDER, firstName: 'Ben' });
  expect(sibling.status(), await sibling.text()).toBe(201);
  expect((await sibling.json()).couponCode).toBe('ONCE');
  const placed = await orders();
  expect(placed.map((row) => row.rider.firstName).sort()).toEqual(['Ana', 'Ben']);
  expect(placed.every((row) => row.couponCode === 'ONCE')).toBe(true);
});

test('a new coupon whose end has passed is refused, and a code past its end is marked Ended', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await publishedDemo(page);
  const body = (code: string, validUntil: string | null) => ({
    kind: 'percent' as const, code, percent: 10, categoryIds: [] as string[], validFrom: null, validUntil, maxRedemptions: null, maxPerRider: null,
  });
  const past = await page.request.post(`/api/events/${eventId}/coupons`, { data: body('PAST', '2020-01-01T00:00') });
  expect(past.status()).toBe(422);
  expect((await past.json()).error).toMatch(/end time has already passed/);
  expect(await (await page.request.get(`/api/events/${eventId}/coupons`)).json()).toEqual([]);

  const soon = await page.request.post(`/api/events/${eventId}/coupons`, { data: body('SOON', '2099-06-01T12:00') });
  expect(soon.status(), await soon.text()).toBe(201);
  const open = await page.request.post(`/api/events/${eventId}/coupons`, { data: body('OPEN', null) });
  expect(open.status(), await open.text()).toBe(201);

  await page.goto(`/#/events/${eventId}/registrations`);
  const coupons = page.locator('section', { has: page.getByRole('heading', { name: 'Coupon codes' }) });
  const soonRow = coupons.getByRole('row', { name: /SOON/ });
  const openRow = coupons.getByRole('row', { name: /OPEN/ });
  await expect(soonRow).toBeVisible();
  await expect(soonRow).not.toContainText('Ended');
  await expect(openRow).not.toContainText('Ended');

  await coupons.getByRole('button', { name: 'Add a coupon code' }).click();
  await coupons.getByRole('textbox', { name: 'Code', exact: true }).fill('late');
  await coupons.getByLabel('Ends (optional)').fill('2020-01-01T00:00');
  await coupons.getByRole('button', { name: 'Save coupon code' }).click();
  await expect(coupons.getByRole('alert')).toContainText('end time has already passed');
  await expect(coupons.getByRole('row', { name: /LATE/ })).toHaveCount(0);

  // The Ended mark is read in the browser from the event time zone. June 2099 is after SOON's end.
  await page.clock.setFixedTime(new Date('2099-06-01T20:00:00Z'));
  await page.reload();
  await expect(coupons.getByRole('row', { name: /SOON/ })).toContainText('Ended');
  await expect(coupons.getByRole('row', { name: /OPEN/ })).not.toContainText('Ended');

  // Turning an ended code off keeps the mark: turning it back on would not make it usable.
  await coupons.getByRole('button', { name: 'Turn off SOON' }).click();
  await expect(coupons.getByRole('button', { name: 'Turn on SOON' })).toBeVisible();
  await expect(coupons.getByRole('row', { name: /SOON/ })).toContainText('Off');
  await expect(coupons.getByRole('row', { name: /SOON/ })).toContainText('Ended');
});
