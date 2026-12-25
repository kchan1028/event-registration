// @covers src/server/liveRiderEntry.ts
// @covers src/server/orders.ts
// @covers src/shared/riderIdentity.ts
import pg from 'pg';
import { E2E_ORGANIZER, expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';
import { seedRegistrationCase } from './support/registration-case';

const DUPLICATE = /You already have an entry or checkout hold in one of these categories\. Check My registrations or contact the organizer\./;
const RIDER = { firstName: 'Duplicate', lastName: 'Fictional', email: 'duplicate.rider@example.test', team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' } };
const accountHeaders = (email: string) => ({ Authorization: `Bearer test:${email}` });

/** A junior with no email of their own. License comparison ignores case, spaces, and hyphens. */
function blankEmailJunior(firstName: string, guardianEmail: string, licenseNumber = '') {
  return {
    ...RIDER,
    firstName,
    email: '',
    racingAge: 17,
    licenseCategory: '5',
    licenseNumber,
    guardian: { name: 'Fictional Parent', relationship: 'Parent', email: guardianEmail, phone: '' },
  };
}

function e2eDatabaseUrl(): string {
  const url = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(url.hostname);
  return url.toString();
}

async function withE2eDb<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: e2eDatabaseUrl() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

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

test('two guardians with the same junior name and license number get one entry, including a late payment @smoke', async ({ page }) => {
  const { code, waiver, order, pay, entryCount } = await demoEvent(page);
  const other = 'other.license.guardian@example.test';
  const signed = { ...waiver, signatureName: 'Fictional Parent', signerRole: 'guardian' as const };
  const categories = [code('RR-45')];
  const junior = (firstName: string, guardianEmail: string, licenseNumber: string) => blankEmailJunior(firstName, guardianEmail, licenseNumber);

  const first = await order(categories, { rider: junior('Sam', E2E_ORGANIZER, 'TEST-100 200'), waiver: signed }, accountHeaders(E2E_ORGANIZER));
  expect(first.status(), await first.text()).toBe(201);
  const firstId = (await first.json()).id as string;
  const held = await entryCount();

  // Case, spaces, and hyphens in the license number still count as the same junior.
  const repeat = await order(categories, { rider: junior('SAM', other, 'test100200'), waiver: signed }, accountHeaders(other));
  expect(repeat.status(), await repeat.text()).toBe(409);
  expect((await repeat.json()).error).toMatch(DUPLICATE);
  expect(await entryCount()).toBe(held);

  // The first hold has ended, so the other guardian can take the place. Paying the first order would add a second entry.
  await withE2eDb(async (client) => {
    const updated = await client.query(`UPDATE orders SET hold_expires_at = now() - interval '1 minute' WHERE id = $1`, [firstId]);
    expect(updated.rowCount).toBe(1);
  });
  expect(await entryCount()).toBe(held - 1);
  const replacement = await order(categories, { rider: junior('Sam', other, 'TEST-100200'), waiver: signed }, accountHeaders(other));
  expect(replacement.status(), await replacement.text()).toBe(201);
  const replacementId = (await replacement.json()).id as string;

  const late = await pay(firstId);
  expect(late.status(), await late.text()).toBe(409);
  expect((await late.json()).error).toMatch(DUPLICATE);
  expect((await (await page.request.get(`/api/orders/${firstId}`)).json()).status).toBe('expired');
  expect((await (await page.request.get(`/api/orders/${replacementId}`, { headers: accountHeaders(other) })).json()).status).toBe('held');
  expect(await entryCount()).toBe(held);
});

test('an unlinked guardian can enter a different name or a different license number', async ({ page }) => {
  const { code, waiver, order, entryCount } = await demoEvent(page);
  const other = 'unlinked.license.guardian@example.test';
  const signed = { ...waiver, signatureName: 'Fictional Parent', signerRole: 'guardian' as const };
  const categories = [code('RR-45')];
  const place = (firstName: string, guardianEmail: string, licenseNumber: string, account: string) =>
    order(categories, { rider: blankEmailJunior(firstName, guardianEmail, licenseNumber), waiver: signed }, accountHeaders(account));

  const first = await place('Sam', E2E_ORGANIZER, 'TEST-100200', E2E_ORGANIZER);
  expect(first.status(), await first.text()).toBe(201);
  const held = await entryCount();

  // A license number or a name on its own is not the same junior. A missing license is covered above.
  const otherName = await place('Jamie', other, 'test-100 200', other);
  expect(otherName.status(), await otherName.text()).toBe(201);
  const otherLicense = await place('Sam', other, 'TEST-999999', other);
  expect(otherLicense.status(), await otherLicense.text()).toBe(201);
  expect(await entryCount()).toBe(held + 2);
});

test('a linked guardian, or the same account with a new contact email, is refused the same junior without a license number @smoke', async ({ page }) => {
  const { code, waiver, order, entryCount } = await demoEvent(page);
  const other = 'linked.guardian@example.test';
  const signed = { ...waiver, signatureName: 'Fictional Parent', signerRole: 'guardian' as const };
  const road = [code('RR-45')];
  const place = (firstName: string, guardianEmail: string, categories: string[], account: string) =>
    order(categories, { rider: blankEmailJunior(firstName, guardianEmail), waiver: signed }, accountHeaders(account));

  const first = await place('Lark', E2E_ORGANIZER, road, E2E_ORGANIZER);
  expect(first.status(), await first.text()).toBe(201);
  const firstId = (await first.json()).id as string;
  const held = await entryCount();

  // The placing account already manages this junior, so a new contact email is still the same rider.
  const newEmail = await place('Lark', 'new-address@family-a.test', road, E2E_ORGANIZER);
  expect(newEmail.status(), await newEmail.text()).toBe(409);
  expect((await newEmail.json()).error).toMatch(DUPLICATE);
  expect(await entryCount()).toBe(held);

  const profileId = await withE2eDb(async (client) => {
    const { rows } = await client.query<{ junior_profile_id: string | null }>(`SELECT junior_profile_id FROM orders WHERE id = $1`, [firstId]);
    expect(rows[0]?.junior_profile_id).toEqual(expect.any(String));
    return rows[0].junior_profile_id as string;
  });
  const invitations = await (await page.request.post(`/api/rider/juniors/${profileId}/guardian-invitations`, {
    headers: accountHeaders(E2E_ORGANIZER),
    data: { email: other },
  })).json();
  expect((await page.request.post(`/api/rider/guardian-invitations/${invitations[0].id}/accept`, {
    headers: accountHeaders(other),
    data: { acknowledge: true },
  })).status()).toBe(200);

  const linked = await place('Lark', other, road, other);
  expect(linked.status(), await linked.text()).toBe(409);
  expect((await linked.json()).error).toMatch(DUPLICATE);
  expect(await entryCount()).toBe(held);

  // A sibling and another category stay open to the linked guardian.
  const sibling = await place('Jamie', other, road, other);
  expect(sibling.status(), await sibling.text()).toBe(201);
  const otherCategory = await place('Lark', other, [code('CR-45')], other);
  expect(otherCategory.status(), await otherCategory.text()).toBe(201);
  expect(await entryCount()).toBe(held + 2);
});
