// @covers src/web/Register.tsx
// @covers src/shared/pricing.ts
// @covers src/server/orders.ts
import { expect, test, type Page } from './fixtures';
import { openDb } from '../src/server/db';
import { publishReviewed } from './support/publish';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e';

/**
 * Overall participation is offered on the package (product.md "Omnium and stage-race setup").
 * The discount can apply on its own. A nomination is recorded only when the rider checks the package.
 */

type HeldBody = { bundleIntent: string | null; rider: { firstName: string } };
type PaidOrder = {
  status: string;
  totalCents: number;
  rider: { firstName: string; lastName: string };
  quote: {
    subtotalCents: number;
    discountCents: number;
    bundle: { name: string; discountCents: number; omnium?: { code: string; label: string; status: string } } | null;
  };
};

async function chooseMastersPair(page: Page) {
  await page.getByLabel('Racing age').fill('40');
  await page.getByLabel('License category').selectOption('3');
  await page.getByRole('checkbox', { name: /RR-M35-34/ }).click();
  await page.getByRole('checkbox', { name: /CR-M35-34/ }).click();
  await expect(page.locator('.tray .quote__total')).toHaveText('Total$130');
  await expect(page.locator('.tray .quote__saved')).toContainText('You save $10');
}

async function payFor(page: Page, firstName: string, email: string, creditId?: string, expectedCash = creditId ? 100 : 130) {
  await reviewOrder(page, firstName, email, creditId);
  await page.getByRole('button', { name: `Complete simulated payment ($${expectedCash})`, exact: true }).click();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
}

async function reviewOrder(page: Page, firstName: string, email: string, creditId?: string) {
  await page.getByRole('button', { name: 'Continue to racer details' }).click();
  await page.getByLabel('First name (required)').fill(firstName);
  await page.getByLabel('Last name (required)').fill('Fictional');
  await page.getByLabel('Email for the receipt (required)').fill(email);
  await page.getByLabel('Contact name').fill('Pat Fictional');
  await page.getByLabel('Contact phone').fill('555-555-0199');
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  const waiverRead = page.getByLabel('I have read the whole waiver');
  const waiverText = page.getByLabel('Waiver text. Scroll to the end to enable signing.');
  const needsScroll = await waiverText.evaluate((element) => element.scrollHeight > element.clientHeight + 4);
  if (needsScroll) await waiverText.press('End');
  await expect(waiverRead).toBeChecked();
  await page.getByLabel(/Type your full name to sign/).fill(`${firstName} Fictional`);
  await page.getByLabel(/agree to this waiver/).check();
  if (creditId) {
    await page.getByRole('checkbox', { name: 'I’m registering myself' }).check();
    const credit = page.getByLabel('Demo credit');
    await expect(credit).toContainText('$30 until');
    await credit.selectOption(creditId);
  }
  await page.getByRole('button', { name: 'Sign and review the order' }).click();
}

test('a rider is nominated for overall participation only by choosing the package', { tag: '@smoke' }, async ({ page }) => {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json() as {
    config: { registration: { bundles: { id: string }[] } };
  };
  const bundleId = config.registration.bundles[0].id;
  const held: HeldBody[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !/\/api\/rider\/events\/[^/]+\/orders$/.test(new URL(request.url()).pathname)) return;
    held.push(request.postDataJSON() as HeldBody);
  });

  await page.goto(`/#/register/${eventId}`);
  const offer = page.getByRole('checkbox', { name: /Request overall participation for Berkeley Omnium podium/ });
  await expect(offer).toBeVisible();
  await expect(offer).not.toBeChecked();
  await chooseMastersPair(page);
  await expect(offer).not.toBeChecked();
  await payFor(page, 'Quinn', 'quinn.automatic@example.test');

  const orders = async () => (await (await page.request.get(`${eventUrl}/orders`)).json()) as PaidOrder[];
  const quinn = (await orders()).find((order) => order.rider.firstName === 'Quinn');
  expect(quinn).toMatchObject({
    status: 'confirmed',
    totalCents: 13000,
    quote: { subtotalCents: 14000, discountCents: 1000, bundle: { name: 'Berkeley Omnium package + podium nomination', discountCents: 1000 } },
  });
  expect(quinn?.quote.bundle?.omnium).toBeUndefined();
  expect(await (await page.request.get(`${eventUrl}/omnium-nominations`)).json()).toEqual([]);
  await page.goto(`/#/events/${eventId}/registrations`);
  await expect(page.getByRole('region', { name: /^Omnium nominations/ })).toHaveCount(0);

  await page.evaluate((id) => sessionStorage.removeItem(`cyclereg.register.${id}`), eventId);
  await page.goto(`/#/register/${eventId}`);
  await expect(offer).toBeVisible();
  await offer.check();
  await chooseMastersPair(page);
  await payFor(page, 'Riley', 'riley.explicit@example.test');

  const riley = (await orders()).find((order) => order.rider.firstName === 'Riley');
  expect(riley?.quote.bundle?.omnium).toMatchObject({
    code: 'BERKELEY-OMNIUM',
    label: 'Berkeley Omnium podium',
    status: 'needs_review',
  });
  const nominations = await (await page.request.get(`${eventUrl}/omnium-nominations`)).json() as { riderName: string; label: string; code: string }[];
  expect(nominations.map((row) => row.riderName)).toEqual(['Riley Fictional']);
  expect(nominations[0]).toMatchObject({ label: 'Berkeley Omnium podium', code: 'BERKELEY-OMNIUM' });
  await page.goto(`/#/events/${eventId}/registrations`);
  const section = page.getByRole('region', { name: /^Omnium nominations/ });
  await expect(section.getByRole('heading', { level: 3 })).toHaveText('Omnium nominations (1 to review)');
  await expect(section).toContainText('Riley Fictional');
  await expect(section).toContainText('Berkeley Omnium podium');
  await expect(section).not.toContainText('Quinn Fictional');
  expect(held.map((body) => [body.rider.firstName, body.bundleIntent])).toEqual([
    ['Quinn', null],
    ['Riley', bundleId],
  ]);
});

test('a rider can see allowed package combinations and keep unmatched entries as standalone purchases', async ({ page }) => {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const { config, revision } = await (await page.request.get(eventUrl)).json() as {
    config: import('../src/shared/schema').EventConfig;
    revision: number;
  };
  const allowed = ['RR-M35-34', 'CR-M35-34'].map((code) => config.categories.find((category) => category.timingCode === code)!);
  config.registration.bundles[0].categoryCombinations = [allowed.map((category) => category.id)];
  const save = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(save.status(), await save.text()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  await page.goto(`/#/register/${eventId}`);
  await page.getByLabel('Racing age').fill('52');
  await page.getByLabel('License category').selectOption('3');
  await page.getByRole('checkbox', { name: /RR-M50-34/ }).click();
  await page.getByRole('checkbox', { name: /CR-M35-34/ }).click();
  const packageChoice = page.getByRole('checkbox', { name: /I want the.*omnium/i });
  await packageChoice.check();
  await page.getByText('Allowed category combinations', { exact: true }).click();
  await expect(page.locator('details[open]')).toContainText(allowed.map((category) => category.name).join(' · '));
  const next = page.getByRole('button', { name: 'Continue to racer details' });
  await next.click();
  await expect(page.getByText(/These categories are not an allowed combination/)).toBeVisible();
  await packageChoice.uncheck();
  await next.click();
  await expect(page.getByLabel('First name (required)')).toBeVisible();
});

test('a rider whose entries match an allowed package combination gets the package discount', { tag: '@smoke' }, async ({ page }) => {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const { config, revision } = await (await page.request.get(eventUrl)).json() as {
    config: import('../src/shared/schema').EventConfig;
    revision: number;
  };
  const byCode = (code: string) => config.categories.find((category) => category.timingCode === code)!;
  const allowed = [byCode('RR-M35-34'), byCode('CR-M35-34')];
  const other = [byCode('RR-M50-34'), byCode('CR-M50-34')];
  config.registration.bundles[0].categoryCombinations = [other.map((c) => c.id), allowed.map((c) => c.id)];
  const save = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(save.status(), await save.text()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);

  await page.goto(`/#/register/${eventId}`);
  const packageChoice = page.getByRole('checkbox', { name: /I want the.*omnium/i });
  await packageChoice.check();
  await page.getByText('Allowed category combinations', { exact: true }).click();
  const listed = page.locator('details[open] li');
  await expect(listed).toHaveText([other.map((c) => c.name).join(' · '), allowed.map((c) => c.name).join(' · ')]);
  await chooseMastersPair(page);
  await expect(packageChoice).toBeChecked();
  await payFor(page, 'Parker', 'matching-package@example.test');
  const orders = await (await page.request.get(`${eventUrl}/orders`)).json() as PaidOrder[];
  expect(orders).toHaveLength(1);
  expect(orders[0]).toMatchObject({
    status: 'confirmed', totalCents: 13000,
    quote: { subtotalCents: 14000, discountCents: 1000, bundle: { discountCents: 1000 } },
  });
});

test('a package without category combinations shows no combination list', async ({ page }) => {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  await page.goto(`/#/register/${eventId}`);
  await expect(page.getByRole('checkbox', { name: /I want the.*omnium/i })).toBeVisible();
  await expect(page.getByText('Allowed category combinations', { exact: true })).toHaveCount(0);
});

async function issuedCredit(page: Page, expiresAt = '2099-01-01T00:00:00Z') {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const { config, revision } = await (await page.request.get(eventUrl)).json() as { config: import('../src/shared/schema').EventConfig; revision: number };
  config.registration.refundRules = REFUND_TEMPLATES.full_until_deadline.rules;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config, revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const seed = await page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `fictional-credit-receiving-${eventId}`.slice(0, 64), selfRegistrationConfirmed: true,
    categoryIds: [config.categories.find((category) => category.timingCode === 'RR-M35-123')!.id],
    rider: {
      firstName: 'Jamie', lastName: 'Fictional', email: 'organizer@example.test', team: '', racingAge: 40,
      licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null,
      guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Jamie Fictional', signerRole: 'rider' },
  } });
  expect(seed.status(), await seed.text()).toBe(201);
  const { id: recipientOrderId } = await seed.json() as { id: string };
  expect((await page.request.post(`/api/orders/${recipientOrderId}/payment`, {
    data: { attemptId: `fictional-credit-pay-${eventId}`.slice(0, 64), outcome: 'success' },
  })).status()).toBe(200);
  const credit = await page.request.post(`${eventUrl}/demo-credits`, { data: {
    requestId: `demo-ui-credit-${eventId}`.slice(0, 120), recipientOrderId, cents: 3000, expiresAt, reason: 'Fictional test credit',
  } });
  expect(credit.status(), await credit.text()).toBe(201);
  const { id: creditId } = await credit.json() as { id: string };
  return { eventId, creditId };
}

test('a fictional rider selects credit, pays the simulated remainder and sees the split on the receipt', async ({ page }) => {
  const { eventId, creditId } = await issuedCredit(page);
  await page.goto(`/#/register/${eventId}`);
  await chooseMastersPair(page);
  await payFor(page, 'Parker', 'organizer@example.test', creditId);
  const breakdown = page.getByRole('list', { name: 'Payment breakdown' });
  await expect(breakdown).toContainText('Credit used$30');
  await expect(breakdown).toContainText('Simulated cash portion$100');
});

test('a partial return of a mixed single-entry payment shows credit restored and cash refunded on the receipt', async ({ page }) => {
  const { eventId, creditId } = await issuedCredit(page);
  const eventUrl = `/api/events/${eventId}`;
  await page.goto(`/#/register/${eventId}`);
  await page.getByLabel('Racing age').fill('40');
  await page.getByLabel('License category').selectOption('3');
  await page.getByRole('checkbox', { name: /RR-M35-34/ }).click();
  const paidResponse = page.waitForResponse((response) => response.request().method() === 'POST' && /\/api\/orders\/[^/]+\/payment$/.test(new URL(response.url()).pathname));
  await payFor(page, 'Parker', 'organizer@example.test', creditId, 50);
  const breakdown = page.getByRole('list', { name: 'Payment breakdown' });
  await expect(breakdown).toContainText('Credit used$30');
  await expect(breakdown).toContainText('Simulated cash portion$50');

  const order = await (await paidResponse).json() as { entries: { id: string }[] };
  const entryId = order.entries[0].id;
  const withdrawn = await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional withdrawal' } });
  expect(withdrawn.status(), await withdrawn.text()).toBe(200);
  const refunded = await page.request.post(`${eventUrl}/demo-mixed-returns`, { data: {
    entryId, requestId: 'fictional-receipt-return', amountCents: 4000, reason: 'Fictional partial return',
  } });
  expect(refunded.status(), await refunded.text()).toBe(201);
  expect(await refunded.json()).toMatchObject({ cashCents: 2500, creditCents: 1500 });
  await page.reload();
  const receipt = page.getByRole('region', { name: 'Demo receipt' });
  await expect(receipt).toContainText('Cash refunded−$25');
  await expect(receipt).toContainText('Credit returned−$15');
  await expect(receipt.getByText('Net paid').locator('..')).toHaveText('Net paid$40');
});

test('a declined credit payment returns the credit and sends the rider back to start checkout again', async ({ page }) => {
  const { eventId, creditId } = await issuedCredit(page);
  await page.goto(`/#/register/${eventId}`);
  await chooseMastersPair(page);
  await reviewOrder(page, 'Parker', 'organizer@example.test', creditId);
  await page.getByRole('button', { name: 'Simulate a declined payment' }).click();
  await expect(page.getByRole('alert')).toContainText('any credit it used was returned to your balance');
  await expect(page.getByRole('button', { name: /Complete simulated payment/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Simulate a declined payment' })).toBeDisabled();
});

test('a credit hold that runs out while the review page is open disables payment', async ({ page }) => {
  const { eventId, creditId } = await issuedCredit(page);
  await page.clock.install();
  await page.goto(`/#/register/${eventId}`);
  await chooseMastersPair(page);
  await reviewOrder(page, 'Parker', 'organizer@example.test', creditId);
  await expect(page.getByRole('button', { name: 'Complete simulated payment ($100)', exact: true })).toBeEnabled();
  await page.clock.fastForward('11:00');
  await expect(page.getByRole('alert').first()).toContainText('Start a new registration to pay');
  await expect(page.getByRole('button', { name: /Complete simulated payment/ })).toBeDisabled();
});

test('credit that expires before the hold disables payment while the review page is open', async ({ page }) => {
  const { eventId, creditId } = await issuedCredit(page, new Date(Date.now() + 3 * 60_000).toISOString());
  await page.clock.install();
  await page.goto(`/#/register/${eventId}`);
  await chooseMastersPair(page);
  await reviewOrder(page, 'Parker', 'organizer@example.test', creditId);
  await expect(page.getByRole('button', { name: 'Complete simulated payment ($100)', exact: true })).toBeEnabled();
  await page.clock.fastForward('04:00');
  await expect(page.getByRole('alert')).toContainText('The time to use your credit on this order ran out');
  await expect(page.getByRole('button', { name: /Complete simulated payment/ })).toBeDisabled();
});

test('an older failed credit order stays unpayable and says the credit is still set aside', async ({ page }) => {
  const { eventId, creditId } = await issuedCredit(page);
  await page.goto(`/#/register/${eventId}`);
  await chooseMastersPair(page);
  const created = page.waitForResponse((response) =>
    response.request().method() === 'POST' && /\/api\/rider\/events\/[^/]+\/orders$/.test(new URL(response.url()).pathname) && response.ok());
  await reviewOrder(page, 'Parker', 'organizer@example.test', creditId);
  const orderId = ((await (await created).json()) as { id: string }).id;
  await expect(page.getByRole('button', { name: 'Complete simulated payment ($100)', exact: true })).toBeEnabled();
  const db = openDb(DATABASE_URL);
  try {
    await db.run(`UPDATE orders SET status = 'payment_failed' WHERE id = $1`, [orderId]);
  } finally {
    await db.close();
  }
  const view = await page.request.get(`/api/orders/${orderId}`);
  expect(view.status(), await view.text()).toBe(200);
  const failed = await view.json();
  expect(failed).toMatchObject({ status: 'payment_failed', creditCheckoutEnded: true });
  expect(failed.creditAllocation.reservedCents).toBeGreaterThan(0);
  const late = await page.request.post(`/api/orders/${orderId}/payment`, {
    data: { attemptId: `legacy-late-${orderId}`.slice(0, 64), outcome: 'success' },
  });
  expect(late.status(), await late.text()).toBe(409);
  expect((await late.json()).error).toContain('Start checkout again');
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: 'still set aside' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Complete simulated payment/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Simulate a declined payment' })).toBeDisabled();
});
