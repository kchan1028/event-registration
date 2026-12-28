// @covers src/web/checkoutHistory.ts
// @covers src/web/Register.tsx
// @covers src/web/KioskRegistration.tsx
import { expect, test, type Page } from './fixtures';
import { seedRegistrationCase } from './support/registration-case';

/* The browser's Back and Forward move between checkout steps. Back leaves checkout only from the first step,
 * and leaving the review step releases the held places, as the page's own Back does. A page opened from
 * payment still lets Back leave until the rider uses it, and the hold stays. The shared kiosk keeps ordinary Back. */

const step = {
  races: (page: Page) => page.getByRole('heading', { name: 'About you', exact: true }),
  details: (page: Page) => page.getByRole('heading', { name: 'Racer details' }),
  waiver: (page: Page) => page.getByRole('heading', { name: 'Waiver', exact: true }),
  review: (page: Page) => page.getByRole('heading', { name: 'Review your order' }),
};

/** Opens a race from the event list, so there is a page before checkout, and stops at the waiver. */
async function toWaiver(page: Page) {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  await page.goto('/#/register');
  await page.locator(`a[href="#/register/${eventId}"]`).click();
  await page.getByLabel('Use a demo rider (fake data)').selectOption('rider-alex');
  await page.getByRole('checkbox', { name: /DVC-M45/ }).click();
  await page.getByRole('button', { name: 'Continue to racer details' }).click();
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(step.waiver(page)).toBeFocused();
  return eventId;
}

async function sign(page: Page) {
  await page.getByLabel('I have read the whole waiver').check();
  await page.getByLabel(/Type your full name to sign/).fill('Alex Demo');
  await page.getByLabel(/agree to this waiver/).check();
  await page.getByRole('button', { name: 'Sign and review the order' }).click();
}

async function toReview(page: Page) {
  const eventId = await toWaiver(page);
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/rider/events/${eventId}/orders`));
  await sign(page);
  const { id } = (await (await response).json()) as { id: string };
  await expect(step.review(page)).toBeFocused();
  const status = async () => ((await (await page.request.get(`/api/orders/${id}`)).json()) as { status: string }).status;
  expect(await status()).toBe('held');
  return { eventId, id, status };
}

const entry = (page: Page) => page.evaluate(() => (history.state as { checkoutStep: number }).checkoutStep);

test('Back and Forward move one step at a time, and Back leaves only from the first step', { tag: '@smoke' }, async ({ page }) => {
  await toWaiver(page);
  await page.goBack();
  await expect(step.details(page)).toBeFocused();
  await page.getByLabel('Team (optional)', { exact: true }).fill('Fictional Wheelers');
  await page.goBack();
  await expect(step.races(page)).toBeVisible();
  await page.goForward();
  await expect(step.details(page)).toBeVisible();
  await expect(page.getByLabel('Team (optional)', { exact: true })).toHaveValue('Fictional Wheelers');
  await page.goForward();
  await expect(step.waiver(page)).toBeVisible();

  // The page's own Back leaves the history where the browser's Back would.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(step.details(page)).toBeVisible();
  await page.goBack();
  await expect(step.races(page)).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Choose an event' })).toBeVisible();

  // Coming back opens the step the rider left.
  await page.goForward();
  await expect(step.races(page)).toBeVisible();
});

test('Back from review releases the held places, and Forward does not show that hold again', { tag: '@smoke' }, async ({ page }) => {
  const { status } = await toReview(page);
  await page.goBack();
  await expect(step.waiver(page)).toBeVisible();
  expect(await status()).toBe('cancelled');
  await page.goForward();
  await expect.poll(() => entry(page)).toBe(2);
  await expect(step.waiver(page)).toBeVisible();
  await expect(step.review(page)).toHaveCount(0);

  await page.getByRole('button', { name: 'Sign and review the order' }).click();
  await expect(step.review(page)).toBeVisible();
  await expect(page.getByRole('timer')).toContainText('Your places are held');
});

test('pressing Back twice while the places are being released goes back two steps', async ({ page }) => {
  await toReview(page);
  let finish = () => {};
  const releasing = new Promise<void>((resolve) => { finish = resolve; });
  let cancels = 0;
  await page.route('**/api/orders/*/cancel', async (route) => { cancels += 1; await releasing; await route.continue(); });
  await page.evaluate(() => history.back());
  await expect.poll(() => cancels).toBe(1);
  await page.evaluate(() => history.back());
  await expect.poll(() => entry(page)).toBe(1);
  finish();
  await expect(step.details(page)).toBeVisible();
  expect(cancels).toBe(1);
});

test('Back stays with an unresolved reservation, also after a refresh', async ({ page }) => {
  await toWaiver(page);
  await page.route('**/api/rider/events/*/orders', async (route) => { await route.fetch(); await route.abort('failed'); }, { times: 1 });
  await sign(page);
  await expect(page.locator('.error-summary')).toContainText('Cannot reach');
  const retry = page.getByRole('button', { name: 'Retry reservation' });
  await page.evaluate(() => history.back());
  await expect(step.waiver(page)).toBeFocused();
  await expect(retry).toBeVisible();
  await page.reload();
  await expect(retry).toBeVisible();
  // Nothing on the refreshed page has been clicked, and pressing Back again and again still stays.
  for (let press = 0; press < 4; press += 1) {
    await page.evaluate(() => new Promise<void>((resolve) => { addEventListener('popstate', () => resolve(), { once: true }); history.back(); }));
    await expect.poll(() => entry(page)).toBe(2);
    await expect(step.waiver(page)).toBeFocused();
  }
  await retry.click();
  await expect(step.review(page)).toBeVisible();
});

test('a refresh and a return from the payment page keep Back on the earlier steps', async ({ page }) => {
  const { eventId, status } = await toReview(page);
  await page.reload();
  await expect(step.review(page)).toBeVisible();

  // The payment page is another site. Its own cancel link opens checkout as a new page in the history.
  await page.goto('about:blank');
  await page.goBack();
  await expect(step.review(page)).toBeVisible();
  await page.goto('about:blank');
  await page.goto(`/#/register/${eventId}`);
  await expect(step.review(page)).toBeVisible();
  expect(await status()).toBe('held');
  // Browsers skip history entries added before the rider uses the page, so the earlier steps wait for the first click.
  expect(await entry(page)).toBe(0);
  await step.review(page).click();
  expect(await entry(page)).toBe(3);
  await page.goBack();
  await expect(step.waiver(page)).toBeVisible();
  expect(await status()).toBe('cancelled');
  await page.goBack();
  await expect(step.details(page)).toBeVisible();
});

test('Back keeps the order on review when the places cannot be released, and works on the next try', async ({ page }) => {
  const { id, status } = await toReview(page);
  await page.route('**/api/orders/*/cancel', (route) => route.abort('failed'), { times: 1 });
  await page.evaluate(() => history.back());
  await expect(page.getByRole('alert').filter({ hasText: 'may still be held' })).toBeVisible();
  await expect(step.review(page)).toBeVisible();
  await expect.poll(() => entry(page)).toBe(3);
  expect(await status()).toBe('held');
  expect(await page.evaluate(() => Object.values(sessionStorage).join())).toContain(id);
  await page.goBack();
  await expect(step.waiver(page)).toBeVisible();
  expect(await status()).toBe('cancelled');
});

test('Back from review shows the registration when its payment already went through', async ({ page }) => {
  const { id, status } = await toReview(page);
  expect((await page.request.post(`/api/orders/${id}/payment`, { data: { attemptId: `paid-elsewhere-${id}`, outcome: 'success' } })).ok()).toBe(true);
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
  expect(await status()).toBe('confirmed');
  // Checkout is finished, so going back to it starts at the first step.
  await page.goBack();
  await expect(step.races(page)).toBeVisible();
  await expect.poll(() => entry(page)).toBe(0);
});

test('before the rider uses a page opened from payment, Back leaves checkout and the hold lasts', async ({ page }) => {
  const { eventId, status } = await toReview(page);
  await page.goto('about:blank');
  await page.goto(`/#/register/${eventId}`);
  await expect(step.review(page)).toBeVisible();
  expect(await entry(page)).toBe(0);
  await page.goBack();
  await expect(page).toHaveURL('about:blank');
  expect(await status()).toBe('held');
});

test('the shared kiosk keeps the browser\'s ordinary Back', async ({ page, browser, baseURL }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  const kioskContext = await browser.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    const kiosk = await kioskContext.newPage();
    await kiosk.goto('/#/register');
    await expect(kiosk.getByRole('heading', { name: 'Choose an event' })).toBeVisible();
    await kiosk.goto(`/?kiosk=${eventId}`);
    await kiosk.getByRole('button', { name: 'Sign in to register' }).click();
    await kiosk.getByLabel('Test email').fill(`kiosk.back.${eventId}@example.test`);
    await kiosk.getByRole('button', { name: 'Sign in', exact: true }).click();
    await kiosk.getByLabel('Use a demo rider (fake data)').selectOption('rider-alex');
    await kiosk.getByRole('checkbox', { name: /DVC-M45/ }).click();
    await kiosk.getByRole('button', { name: 'Continue to racer details' }).click();
    await kiosk.getByRole('button', { name: 'Continue to the waiver' }).click();
    await expect(step.waiver(kiosk)).toBeVisible();
    expect(await kiosk.evaluate(() => (history.state as { checkoutStep?: unknown } | null)?.checkoutStep ?? null)).toBeNull();
    await kiosk.goBack();
    await expect(kiosk.getByRole('heading', { name: 'Choose an event' })).toBeVisible();
    await expect(step.details(kiosk)).toHaveCount(0);
  } finally {
    await kioskContext.close();
  }
});
