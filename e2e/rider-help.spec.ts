// @covers src/web/RiderHelp.tsx
// @covers src/web/Register.tsx
// @covers src/web/MyRegistrations.tsx
// @covers src/web/App.tsx
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';
import { seedRegistrationCase } from './support/registration-case';

/* Rider help panels: checkout recovery before payment, race-day readiness after, junior guide for guardians, none on a shared kiosk. */

const RECOVERY = 'Help with an interrupted checkout';
const RACE_DAY = 'Help getting ready for race day';
const JUNIOR = 'Help registering a junior rider';

test('a rider’s unfinished order offers checkout recovery help, and the paid order offers race-day help instead', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const category = config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  const email = `rider-help-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
    headers,
    data: {
      clientRequestId: `rider-help-${eventId}`.slice(0, 64),
      categoryIds: [category.id],
      rider: {
        firstName: 'Sam', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
        competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Sam Fictional', signerRole: 'rider' },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id: orderId, entries: [{ id: entryId }] } = await created.json();

  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 900 }, extraHTTPHeaders: headers });
  await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
  const rider = await context.newPage();
  try {
    await rider.goto(`/#/orders/${orderId}`);
    await expect(rider.getByRole('heading', { name: 'Registration not finished' })).toBeVisible();
    const recovery = rider.locator('details').filter({ has: rider.getByText(RECOVERY, { exact: true }) });
    await expect(recovery).toHaveCount(1);
    await expect(rider.getByText(RACE_DAY, { exact: true })).toHaveCount(0);
    // Collapsed until the rider asks for it.
    await expect(recovery).not.toHaveAttribute('open', /.*/);
    const recoveryToggle = recovery.locator('summary');
    await recoveryToggle.focus();
    await rider.keyboard.press('Enter');
    await expect(recoveryToggle).toBeFocused();
    await expect(recovery.getByText(/contact the event organizer before paying again/)).toBeVisible();
    await expect(recovery.getByText(/contact details in the event announcement/)).toBeVisible();
    await recovery.getByRole('link', { name: 'My registrations' }).click();

    await expect(rider.getByRole('heading', { name: 'My registrations' })).toBeVisible();
    await expect(rider.getByRole('link', { name: 'Rider help' })).toHaveAttribute('href', '#/help');
    const listGuide = rider.locator('details').filter({ has: rider.getByText(RECOVERY, { exact: true }) });
    await expect(listGuide).not.toHaveAttribute('open', /.*/);
    await listGuide.locator('summary').click();
    await expect(listGuide.getByText(/Open your registration below/)).toBeVisible();
    await expect(listGuide.getByRole('link', { name: 'My registrations' })).toHaveCount(0);
    await rider.getByRole('list', { name: 'Your registrations' }).getByRole('link').click();
    await expect(rider.getByRole('heading', { name: 'Registration not finished' })).toBeVisible();

    expect((await page.request.post(`/api/orders/${orderId}/payment`, { headers, data: { attemptId: `rider-help-paid-${orderId}`, outcome: 'success' } })).status()).toBe(200);
    await rider.reload();
    await expect(rider.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
    await expect(rider.getByText(RECOVERY, { exact: true })).toHaveCount(0);
    const raceDay = rider.locator('details').filter({ has: rider.getByText(RACE_DAY, { exact: true }) });
    await raceDay.getByText(RACE_DAY, { exact: true }).click();
    await expect(raceDay.getByText(/Bring the check-in code shown above/)).toBeVisible();
    await expect(raceDay.getByText(/contact details in the event announcement/)).toBeVisible();
    await rider.goto('/#/my-registrations');
    await expect(rider.getByRole('list', { name: 'Your registrations' })).toBeVisible();
    await expect(rider.getByText(RECOVERY, { exact: true })).toHaveCount(0);

    const withdrawn = await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional withdrawal for help audit' } });
    expect(withdrawn.status(), await withdrawn.text()).toBe(200);
    await rider.getByRole('list', { name: 'Your registrations' }).getByRole('link').click();
    await expect(rider.getByRole('heading', { name: 'Registration history' })).toBeVisible();
    await expect(rider.getByText(/No active entries remain/)).toBeVisible();
    await expect(rider.getByText(/Bring your check-in code on race morning/)).toHaveCount(0);
    await expect(rider.getByText(RACE_DAY, { exact: true })).toHaveCount(0);
    // A withdrawn order needs no checkout recovery, so My registrations still omits the guide.
    await rider.goto('/#/my-registrations');
    await expect(rider.getByRole('list', { name: 'Your registrations' })).toBeVisible();
    await expect(rider.getByText(RECOVERY, { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('a shared kiosk shows no rider help on review or on the receipt', async ({ page, browser, baseURL }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  const email = `kiosk.help.${eventId}@example.test`;
  const kioskContext = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: {} });
  try {
    const kiosk = await kioskContext.newPage();
    await kiosk.goto(`/?kiosk=${eventId}`);
    await kiosk.getByRole('button', { name: 'Sign in to register' }).click();
    await kiosk.getByLabel('Test email').fill(email);
    await kiosk.getByRole('button', { name: 'Sign in', exact: true }).click();
    await kiosk.getByLabel('Use a demo rider (fake data)').selectOption('rider-alex');
    await kiosk.getByRole('checkbox', { name: /DVC-M45/ }).check();
    await kiosk.getByRole('button', { name: 'Continue to racer details' }).click();
    await kiosk.getByRole('button', { name: 'Continue to the waiver' }).click();
    await kiosk.getByLabel('I have read the whole waiver').check();
    await kiosk.getByLabel(/Type your full name to sign/).fill('Alex Demo');
    await kiosk.getByLabel('I agree to this waiver', { exact: true }).check();
    await kiosk.getByRole('button', { name: 'Sign and review the order' }).click();
    const pay = kiosk.getByRole('button', { name: /Complete simulated payment/ });
    await expect(pay).toBeVisible();
    await expect(kiosk.getByText(RECOVERY, { exact: true })).toHaveCount(0);
    await expect(kiosk.getByText(RACE_DAY, { exact: true })).toHaveCount(0);
    await pay.click();
    await expect(kiosk.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
    await expect(kiosk.getByText(RACE_DAY, { exact: true })).toHaveCount(0);
    await expect(kiosk.getByText(RECOVERY, { exact: true })).toHaveCount(0);
  } finally {
    await kioskContext.close();
  }
});

test('a failed reservation on the waiver offers recovery help to a signed-in rider but not on a shared kiosk', async ({ page, browser, baseURL }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  const failReservation = (target: typeof page) => target.route('**/api/rider/events/*/orders', (route) => route.abort());
  const fillToWaiver = async (target: typeof page) => {
    await target.getByLabel('Use a demo rider (fake data)').selectOption('rider-alex');
    await target.getByRole('checkbox', { name: /DVC-M45/ }).check();
    await target.getByRole('button', { name: 'Continue to racer details' }).click();
    await target.getByRole('button', { name: 'Continue to the waiver' }).click();
    await target.getByLabel('I have read the whole waiver').check();
    await target.getByLabel(/Type your full name to sign/).fill('Alex Demo');
    await target.getByLabel('I agree to this waiver', { exact: true }).check();
    await target.getByRole('button', { name: 'Sign and review the order' }).click();
    await expect(target.locator('.error-summary')).toContainText('Cannot reach');
    await expect(target.getByRole('textbox', { name: 'Reservation reference' })).toBeVisible();
  };

  await page.goto(`/#/register/${eventId}`);
  await expect(page.getByRole('heading', { name: 'About you' })).toBeVisible();
  await failReservation(page);
  await fillToWaiver(page);
  const recovery = page.locator('details').filter({ has: page.getByText(RECOVERY, { exact: true }) });
  await expect(recovery).toHaveCount(1);
  await expect(recovery).not.toHaveAttribute('open', /.*/);
  await recovery.getByText(RECOVERY, { exact: true }).click();
  await expect(recovery.getByText(/use it from the same signed-in account/)).toBeVisible();
  await expect(recovery.getByText(/Share the reservation reference or order number/)).toBeVisible();
  await expect(page.getByText(RACE_DAY, { exact: true })).toHaveCount(0);

  const kioskContext = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: {} });
  try {
    const kiosk = await kioskContext.newPage();
    await kiosk.goto(`/?kiosk=${eventId}`);
    await kiosk.getByRole('button', { name: 'Sign in to register' }).click();
    await kiosk.getByLabel('Test email').fill(`kiosk.waiver.${eventId}@example.test`);
    await kiosk.getByRole('button', { name: 'Sign in', exact: true }).click();
    await failReservation(kiosk);
    await fillToWaiver(kiosk);
    await expect(kiosk.getByText(RECOVERY, { exact: true })).toHaveCount(0);
  } finally {
    await kioskContext.close();
  }
});

test('a junior’s guardian gets the collapsed junior guide on racer details and the waiver', { tag: '@smoke' }, async ({ page }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  await page.goto(`/#/register/${eventId}`);
  await expect(page.getByRole('heading', { name: 'About you' })).toBeVisible();
  await page.getByLabel('Use a demo rider (fake data)').selectOption('rider-casey');
  await page.getByRole('checkbox', { name: /DVC-J1014/ }).click();
  await page.getByRole('button', { name: 'Continue to racer details' }).click();

  const guardianFields = page.locator('fieldset.guardian');
  const detailsGuide = guardianFields.locator('details').filter({ has: page.getByText(JUNIOR, { exact: true }) });
  await expect(detailsGuide).toHaveCount(1);
  await expect(detailsGuide).not.toHaveAttribute('open', /.*/);
  await expect(detailsGuide.getByText(/Guardian signature recorded/)).toBeHidden();
  await detailsGuide.getByText(JUNIOR, { exact: true }).click();
  await expect(detailsGuide).toHaveAttribute('open', /.*/);
  await expect(detailsGuide.getByText(/The parent or guardian fills in their own contact details and signs the waiver/)).toBeVisible();
  await expect(detailsGuide.getByText(/check the entry on the receipt for/)).toContainText('Guardian signature recorded');
  await expect(detailsGuide.getByText(/contact details in the event announcement/)).toBeVisible();

  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(page.getByText('Signature of parent or guardian')).toBeVisible();
  const waiverGuide = page.locator('details').filter({ has: page.getByText(JUNIOR, { exact: true }) });
  await expect(waiverGuide).toHaveCount(1);
  await expect(waiverGuide).not.toHaveAttribute('open', /.*/);
  await waiverGuide.getByText(JUNIOR, { exact: true }).click();
  await expect(waiverGuide.getByText(/types their own full name as entered in/)).toContainText('Guardian name');
});

test('an adult rider sees no junior guide on racer details or the waiver', async ({ page }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  await page.goto(`/#/register/${eventId}`);
  await expect(page.getByRole('heading', { name: 'About you' })).toBeVisible();
  await page.getByLabel('Use a demo rider (fake data)').selectOption('rider-alex');
  await page.getByRole('checkbox', { name: /DVC-M45/ }).check();
  await page.getByRole('button', { name: 'Continue to racer details' }).click();
  await expect(page.getByRole('button', { name: 'Continue to the waiver' })).toBeVisible();
  await expect(page.getByLabel('Guardian name')).toHaveCount(0);
  await expect(page.getByText(JUNIOR, { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(page.getByText('Your signature')).toBeVisible();
  await expect(page.getByText(JUNIOR, { exact: true })).toHaveCount(0);
});

test('a shared kiosk shows no junior guide on racer details or the waiver', async ({ page, browser, baseURL }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  const kioskContext = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: {} });
  try {
    const kiosk = await kioskContext.newPage();
    await kiosk.goto(`/?kiosk=${eventId}`);
    await kiosk.getByRole('button', { name: 'Sign in to register' }).click();
    await kiosk.getByLabel('Test email').fill(`kiosk.junior.${eventId}@example.test`);
    await kiosk.getByRole('button', { name: 'Sign in', exact: true }).click();
    await kiosk.getByLabel('Use a demo rider (fake data)').selectOption('rider-casey');
    await kiosk.getByRole('checkbox', { name: /DVC-J1014/ }).click();
    await kiosk.getByRole('button', { name: 'Continue to racer details' }).click();
    await expect(kiosk.getByLabel('Guardian name')).toHaveValue('Jordan Demo');
    await expect(kiosk.getByText(JUNIOR, { exact: true })).toHaveCount(0);
    await kiosk.getByRole('button', { name: 'Continue to the waiver' }).click();
    await expect(kiosk.getByText('Signature of parent or guardian')).toBeVisible();
    await expect(kiosk.getByText(JUNIOR, { exact: true })).toHaveCount(0);
  } finally {
    await kioskContext.close();
  }
});

test('signed-out riders can find all three guides from the event list', async ({ browser, baseURL }) => {
  const visitor = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: {} });
  try {
    const page = await visitor.newPage();
    await page.goto('/#/register');
    const help = page.getByRole('link', { name: 'Rider help' });
    await help.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Rider help' })).toBeVisible();
    for (const title of [RECOVERY, RACE_DAY, JUNIOR]) {
      const guide = page.locator('details').filter({ hasText: title });
      await expect(guide).not.toHaveAttribute('open', /.*/);
      await guide.locator('summary').click();
      await expect(guide).toHaveAttribute('open', /.*/);
    }
    await expect(page.getByText(/Bring the check-in code from your receipt/)).toBeVisible();
    await page.getByRole('link', { name: 'All events' }).click();
    await expect(page.getByRole('heading', { name: 'Choose an event' })).toBeVisible();
  } finally {
    await visitor.close();
  }
});

test('a signed-out visitor opening the help link directly gets the help page with receipt wording', { tag: '@smoke' }, async ({ browser, baseURL }) => {
  const visitor = await browser.newContext({ baseURL });
  try {
    const page = await visitor.newPage();
    await page.goto('/#/help');
    await expect(page.getByRole('heading', { name: 'Rider help' })).toBeVisible();
    await expect(page).toHaveTitle('Rider help | CycleReg');
    await expect(page.getByRole('link', { name: 'All events' })).toHaveAttribute('href', '#/register');
    const raceDay = page.locator('details').filter({ hasText: RACE_DAY });
    await raceDay.locator('summary').click();
    await expect(raceDay.getByText('Check the readiness list for each entry on your registration receipt before you race.')).toBeVisible();
    await expect(raceDay.getByText(/shown above/)).toHaveCount(0);
    await expect(raceDay.getByText(/on this page/)).toHaveCount(0);
    await expect(page.locator('details')).toHaveCount(3);
  } finally {
    await visitor.close();
  }
});
