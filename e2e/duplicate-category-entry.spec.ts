// @covers src/server/liveRiderEntry.ts
// @covers src/server/orders.ts
import { E2E_ORGANIZER, expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';
import { seedRegistrationCase } from './support/registration-case';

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

  // A live hold blocks the same email regardless of case, including in an all-or-nothing bundle.
  for (const categories of [[code('RR-M35-34')], [code('CR-M35-34'), code('RR-M35-34')]]) {
    const refused = await order(categories, { rider: { ...RIDER, email: RIDER.email.toUpperCase() } });
    expect(refused.status(), await refused.text()).toBe(409);
    expect((await refused.json()).error).toMatch(DUPLICATE);
  }
  expect(await entryCount()).toBe(before);

  const replay = await order([code('RR-M35-34')], { clientRequestId: reference });
  expect(replay.status(), await replay.text()).toBe(201);
  expect((await replay.json()).id).toBe(firstOrder.id);

  const paid = await pay(firstOrder.id);
  expect(paid.status(), await paid.text()).toBe(200);
  expect((await paid.json()).status).toBe('confirmed');

  // Once confirmed, the category stays closed to that rider; another category is fine.
  const afterPaid = await order([code('RR-M35-34')]);
  expect(afterPaid.status(), await afterPaid.text()).toBe(409);
  expect((await afterPaid.json()).error).toMatch(DUPLICATE);
  const otherCategory = await order([code('CR-M35-34')]);
  expect(otherCategory.status(), await otherCategory.text()).toBe(201);

  const otherRider = await order([code('RR-M35-34')], {
    rider: { ...RIDER, firstName: 'Other', email: 'other.duplicate@example.test' },
    waiver: { ...waiver, signatureName: 'Other Fictional' },
  });
  expect(otherRider.status(), await otherRider.text()).toBe(201);
});

test('siblings and a parent can share an email in one category, with one entry each', async ({ page }) => {
  const { code, waiver, order, pay } = await demoEvent(page);
  const email = 'family.duplicate@example.test';
  const guardian = { name: 'Fictional Parent', relationship: 'Parent', email, phone: '' };
  const junior = { ...RIDER, email, racingAge: 17, licenseCategory: '5', guardian };
  const signed = { ...waiver, signatureName: guardian.name, signerRole: 'guardian' };
  const family = [
    { rider: { ...junior, firstName: 'Alex' }, waiver: signed },
    { rider: { ...junior, firstName: 'Jamie' }, waiver: signed },
    { rider: { ...RIDER, firstName: 'Fictional', lastName: 'Parent', email, licenseCategory: '4' }, waiver: { ...waiver, signatureName: guardian.name } },
  ];
  const categories = [code('RR-45')];
  for (const member of family) {
    const created = await order(categories, member);
    expect(created.status(), await created.text()).toBe(201);
    if (member.rider.guardian) {
      const paid = await pay((await created.json()).id);
      expect((await paid.json()).status).toBe('confirmed');
    }
  }
  for (const member of family) {
    const repeat = await order(categories, { ...member, rider: { ...member.rider, email: email.toUpperCase() } });
    expect(repeat.status(), await repeat.text()).toBe(409);
    expect((await repeat.json()).error).toMatch(DUPLICATE);
  }
});

test('a junior with no email of their own gets one entry per category, and a sibling can still enter @smoke', async ({ page }) => {
  const { code, waiver, order, pay, entryCount } = await demoEvent(page);
  const guardian = { name: 'Fictional Parent', relationship: 'Parent', email: 'guardian.duplicate@example.test', phone: '' };
  const junior = { ...RIDER, firstName: 'Alex', email: '', racingAge: 17, licenseCategory: '5', guardian };
  const signed = { ...waiver, signatureName: guardian.name, signerRole: 'guardian' };
  const categories = [code('RR-45')];

  const first = await order(categories, { rider: junior, waiver: signed });
  expect(first.status(), await first.text()).toBe(201);
  const held = await entryCount();

  const repeats = [
    { ...junior, firstName: 'ALEX', guardian: { ...guardian, email: guardian.email.toUpperCase() } },
    // The same junior, now with their own email beside the same guardian.
    { ...junior, email: 'alex.duplicate@example.test' },
  ];
  const refuseRepeats = async () => {
    for (const rider of repeats) {
      const repeat = await order(categories, { rider, waiver: signed });
      expect(repeat.status(), await repeat.text()).toBe(409);
      expect((await repeat.json()).error).toMatch(DUPLICATE);
    }
  };
  await refuseRepeats();
  expect((await (await pay((await first.json()).id)).json()).status).toBe('confirmed');
  await refuseRepeats();
  expect(await entryCount()).toBe(held);

  // The guardian email alone does not identify a rider: a sibling, or the same name under another guardian, can enter.
  const otherGuardian = 'other.guardian@example.test';
  for (const [rider, account] of [
    [{ ...junior, firstName: 'Jamie' }, E2E_ORGANIZER],
    [{ ...junior, guardian: { ...guardian, email: otherGuardian } }, otherGuardian],
  ] as const) {
    const other = await order(categories, { rider, waiver: signed }, { Authorization: `Bearer test:${account}` });
    expect(other.status(), await other.text()).toBe(201);
  }
});

test('two guardian registrations match when a contact email is shared across rider and guardian, and another category stays open', async ({ page }) => {
  const { code, waiver, order, entryCount } = await demoEvent(page);
  const signed = { ...waiver, signatureName: 'Fictional Parent', signerRole: 'guardian' as const };
  const junior = (firstName: string, email: string, guardianEmail: string, lastName = 'Fictional') => ({
    ...RIDER,
    firstName,
    lastName,
    email,
    racingAge: 17,
    licenseCategory: '5',
    guardian: { name: 'Fictional Parent', relationship: 'Parent', email: guardianEmail, phone: '' },
  });
  const road = [code('RR-45')];

  // The later registration's own email is the earlier guardian address. Guardian addresses differ.
  const blankFirst = await order(road, { rider: junior('Quinn', '', 'guardian.quinn@example.test'), waiver: signed });
  expect(blankFirst.status(), await blankFirst.text()).toBe(201);
  const held = await entryCount();
  const ownEmailIsGuardian = await order(road, {
    rider: junior('QUINN', 'Guardian.Quinn@example.test', 'other.guardian.quinn@example.test'),
    waiver: signed,
  });
  expect(ownEmailIsGuardian.status(), await ownEmailIsGuardian.text()).toBe(409);
  expect((await ownEmailIsGuardian.json()).error).toMatch(DUPLICATE);
  expect(await entryCount()).toBe(held);

  // The later guardian email is the earlier registration's own email. The later rider email is blank.
  const withOwnEmail = await order(road, { rider: junior('Riley', 'riley.own@example.test', 'guardian.riley@example.test'), waiver: signed });
  expect(withOwnEmail.status(), await withOwnEmail.text()).toBe(201);
  const afterRiley = await entryCount();
  const guardianUsesOwnEmail = await order(road, {
    rider: junior('Riley', '', 'RILEY.OWN@example.test', 'FICTIONAL'),
    waiver: signed,
  });
  expect(guardianUsesOwnEmail.status(), await guardianUsesOwnEmail.text()).toBe(409);
  expect((await guardianUsesOwnEmail.json()).error).toMatch(DUPLICATE);
  expect(await entryCount()).toBe(afterRiley);

  // One entry per category: the same junior can enter a different category, then a repeat of it is refused.
  const otherCategory = await order([code('CR-45')], { rider: junior('Riley', 'riley.own@example.test', 'guardian.riley@example.test'), waiver: signed });
  expect(otherCategory.status(), await otherCategory.text()).toBe(201);
  const repeatOther = await order([code('CR-45')], { rider: junior('riley', '', 'guardian.riley@example.test'), waiver: signed });
  expect(repeatOther.status(), await repeatOther.text()).toBe(409);
  expect((await repeatOther.json()).error).toMatch(DUPLICATE);
  expect(await entryCount()).toBe(afterRiley + 1);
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
