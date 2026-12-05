// @covers src/server/liveRiderEntry.ts
// @covers src/server/orders.ts
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';
import { seedRegistrationCase } from './support/registration-case';

/* One rider, one place per category: checkout refuses a second live entry for the same rider (issue 677). */

const DUPLICATE = /You already have an entry or checkout hold in one of these categories\. Check My registrations or contact the organizer\./;
const RIDER = { firstName: 'Duplicate', lastName: 'Fictional', email: 'duplicate.rider@example.test', team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' } };

async function demoEvent(page: Page) {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json();
  const code = (timingCode: string) => config.categories.find((c: { timingCode: string }) => c.timingCode === timingCode).id as string;
  const waiver = { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Duplicate Fictional', signerRole: 'rider' };
  let n = 0;
  const order = (categoryIds: string[], extra: Record<string, unknown> = {}, headers?: Record<string, string>) =>
    page.request.post(`/api/rider/events/${eventId}/orders`, { headers, data: { clientRequestId: `dup-${eventId}-${++n}`, categoryIds, rider: RIDER, waiver, ...extra } });
  const pay = (orderId: string) => page.request.post(`/api/orders/${orderId}/payment`, { data: { attemptId: `dup-pay-${orderId}`, outcome: 'success' } });
  const entryCount = async () => ((await (await page.request.get(`/api/events/${eventId}`)).json()).entries as unknown[]).length;
  return { eventId, code, waiver, order, pay, entryCount };
}

test('a second checkout for the same rider email in the same category is refused and holds nothing @smoke', async ({ page }) => {
  const { eventId, code, waiver, order, pay, entryCount } = await demoEvent(page);
  const reference = `dup-first-${eventId}`;
  const first = await order([code('RR-M35-34')], { clientRequestId: reference });
  expect(first.status(), await first.text()).toBe(201);
  const firstOrder = await first.json();
  const before = await entryCount();

  // The email match ignores case, and a live hold counts before anything is paid.
  const duplicate = await order([code('RR-M35-34')], { rider: { ...RIDER, email: RIDER.email.toUpperCase() } });
  expect(duplicate.status(), await duplicate.text()).toBe(409);
  expect((await duplicate.json()).error).toMatch(DUPLICATE);
  // A bundle that includes the taken category is refused all or nothing.
  const bundle = await order([code('CR-M35-34'), code('RR-M35-34')]);
  expect(bundle.status(), await bundle.text()).toBe(409);
  expect((await bundle.json()).error).toMatch(DUPLICATE);
  expect(await entryCount()).toBe(before);

  // Replaying the original request still returns the original order rather than a refusal.
  const replay = await order([code('RR-M35-34')], { clientRequestId: reference });
  expect(replay.status(), await replay.text()).toBe(201);
  expect((await replay.json()).id).toBe(firstOrder.id);

  // Paying the original hold is not blocked by the order itself.
  const paid = await pay(firstOrder.id);
  expect(paid.status(), await paid.text()).toBe(200);
  expect((await paid.json()).status).toBe('confirmed');

  // Once confirmed, the category stays closed to that rider; another category is fine.
  const afterPaid = await order([code('RR-M35-34')]);
  expect(afterPaid.status(), await afterPaid.text()).toBe(409);
  expect((await afterPaid.json()).error).toMatch(DUPLICATE);
  const otherCategory = await order([code('CR-M35-34')]);
  expect(otherCategory.status(), await otherCategory.text()).toBe(201);

  // A different rider can still take the first category.
  const otherRider = await order([code('RR-M35-34')], {
    rider: { ...RIDER, firstName: 'Other', email: 'other.duplicate@example.test' },
    waiver: { ...waiver, signatureName: 'Other Fictional' },
  });
  expect(otherRider.status(), await otherRider.text()).toBe(201);
});

test('siblings sharing an email can both enter, and a repeat for either sibling is refused', async ({ page }) => {
  const { code, waiver, order, pay } = await demoEvent(page);
  const guardian = { name: 'Fictional Parent', relationship: 'Parent', email: 'parent.duplicate@example.test', phone: '' };
  const junior = { ...RIDER, email: 'family.duplicate@example.test', racingAge: 17, licenseCategory: '5', guardian };
  const signed = { ...waiver, signatureName: guardian.name, signerRole: 'guardian' };
  for (const firstName of ['Alex', 'Jamie']) {
    const sibling = await order([code('RR-45')], { rider: { ...junior, firstName }, waiver: signed });
    expect(sibling.status(), await sibling.text()).toBe(201);
    const paid = await pay((await sibling.json()).id);
    expect((await paid.json()).status).toBe('confirmed');
  }
  for (const firstName of ['ALEX', 'jamie']) {
    const repeat = await order([code('RR-45')], { rider: { ...junior, firstName }, waiver: signed });
    expect(repeat.status(), await repeat.text()).toBe(409);
    expect((await repeat.json()).error).toMatch(DUPLICATE);
  }
});

test('a parent and the junior they booked under the same email can both enter one category, but neither twice', async ({ page }) => {
  const { code, waiver, order, pay } = await demoEvent(page);
  const familyEmail = 'shared.family.duplicate@example.test';
  const guardian = { name: 'Fictional Parent', relationship: 'Parent', email: 'guardian.duplicate@example.test', phone: '' };
  const junior = { ...RIDER, firstName: 'Sam', email: familyEmail, racingAge: 16, licenseCategory: '5', guardian };
  const juniorWaiver = { ...waiver, signatureName: guardian.name, signerRole: 'guardian' };
  const parent = { ...RIDER, firstName: 'Fictional', lastName: 'Parent', email: familyEmail, racingAge: 44, licenseCategory: '4' };
  const parentWaiver = { ...waiver, signatureName: 'Fictional Parent' };

  // The junior's order carries a guardian, so the shared email alone does not make the parent the same rider.
  const juniorOrder = await order([code('RR-45')], { rider: junior, waiver: juniorWaiver });
  expect(juniorOrder.status(), await juniorOrder.text()).toBe(201);
  expect((await (await pay((await juniorOrder.json()).id)).json()).status).toBe('confirmed');
  const parentOrder = await order([code('RR-45')], { rider: parent, waiver: parentWaiver });
  expect(parentOrder.status(), await parentOrder.text()).toBe(201);

  // A repeat for either of them is still refused, while the parent's entry is only a hold.
  const parentAgain = await order([code('RR-45')], { rider: { ...parent, email: familyEmail.toUpperCase() }, waiver: parentWaiver });
  expect(parentAgain.status(), await parentAgain.text()).toBe(409);
  expect((await parentAgain.json()).error).toMatch(DUPLICATE);
  const juniorAgain = await order([code('RR-45')], { rider: junior, waiver: juniorWaiver });
  expect(juniorAgain.status(), await juniorAgain.text()).toBe(409);
  expect((await juniorAgain.json()).error).toMatch(DUPLICATE);
});

test('a self-registered account cannot enter the same category again under another email', async ({ page }) => {
  const { code, order } = await demoEvent(page);
  const account = { Authorization: 'Bearer test:self-duplicate-rider@example.test' };
  const created = await order([code('RR-M35-34')], { selfRegistrationConfirmed: true }, account);
  expect(created.status(), await created.text()).toBe(201);
  const again = await order([code('RR-M35-34')], { selfRegistrationConfirmed: true, rider: { ...RIDER, email: 'alternate.duplicate@example.test' } }, account);
  expect(again.status(), await again.text()).toBe(409);
  expect((await again.json()).error).toMatch(DUPLICATE);
});

test('a rider who already entered sees the duplicate message when checking out the same race again @smoke', async ({ page }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  const register = async () => {
    await page.goto(`/#/register/${eventId}`);
    await expect(page.getByRole('heading', { name: 'About you' })).toBeVisible();
    await page.getByLabel('Use a demo rider (fake data)').selectOption('rider-alex');
    await page.getByRole('checkbox', { name: /DVC-M45/ }).click();
    await page.getByRole('button', { name: 'Continue to racer details' }).click();
    await page.getByRole('button', { name: 'Continue to the waiver' }).click();
    await page.getByLabel('I have read the whole waiver').check();
    await page.getByLabel(/Type your full name to sign/).fill('Alex Demo');
    await page.getByLabel(/agree to this waiver/).check();
    await page.getByRole('button', { name: 'Sign and review the order' }).click();
  };

  await register();
  await expect(page.getByRole('heading', { name: 'Review your order' })).toBeVisible();
  await page.getByRole('button', { name: /Complete simulated payment/ }).click();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();

  const refused = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`/api/rider/events/${eventId}/orders`));
  await register();
  expect((await refused).status()).toBe(409);
  await expect(page.getByText(DUPLICATE)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Review your order' })).toHaveCount(0);
});
