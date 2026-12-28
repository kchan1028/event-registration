// @covers src/web/Register.tsx
import { expect, test, type Page } from './fixtures';
import { seedRegistrationCase } from './support/registration-case';

/* Leaving the review step releases the held places. The rider keeps the order until that is known, also when the answer
 * is late, lost, or arrives after they left checkout. */

const step = {
  details: (page: Page) => page.getByRole('heading', { name: 'Racer details' }),
  waiver: (page: Page) => page.getByRole('heading', { name: 'Waiver', exact: true }),
  review: (page: Page) => page.getByRole('heading', { name: 'Review your order' }),
};
const progress = (page: Page, name: RegExp) => page.getByRole('navigation', { name: 'Registration progress' }).getByRole('button', { name });

/** Opens a race and holds its place. */
async function toReview(page: Page) {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  await page.goto(`/#/register/${eventId}`);
  await page.getByLabel('Use a demo rider (fake data)').selectOption('rider-alex');
  await page.getByRole('checkbox', { name: /DVC-M45/ }).click();
  await page.getByRole('button', { name: 'Continue to racer details' }).click();
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await page.getByLabel('I have read the whole waiver').check();
  await page.getByLabel(/Type your full name to sign/).fill('Alex Demo');
  await page.getByLabel(/agree to this waiver/).check();
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/rider/events/${eventId}/orders`));
  await page.getByRole('button', { name: 'Sign and review the order' }).click();
  const { id } = (await (await response).json()) as { id: string };
  await expect(page.getByRole('timer')).toContainText('Your places are held');
  const status = async () => ((await (await page.request.get(`/api/orders/${id}`)).json()) as { status: string }).status;
  const pay = async () => expect((await page.request.post(`/api/orders/${id}/payment`, { data: { attemptId: `paid-elsewhere-${id}`, outcome: 'success' } })).ok()).toBe(true);
  return { eventId, id, status, pay };
}

/** Keeps a release waiting until the returned function is called. */
async function holdRelease(page: Page) {
  let finish = () => {};
  const held = new Promise<void>((resolve) => { finish = resolve; });
  await page.route('**/api/orders/*/cancel', async (route) => { await held; await route.continue(); });
  return finish;
}

async function leaveCheckout(page: Page) {
  await page.getByRole('link', { name: 'All events' }).first().click();
  await expect(page.getByRole('heading', { name: 'Choose an event' })).toBeVisible();
}

test('leaving review shows the registration when its payment already went through', { tag: '@smoke' }, async ({ page }) => {
  const { pay, status } = await toReview(page);
  await pay();
  await progress(page, /Waiver/).click();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
  expect(await status()).toBe('confirmed');
});

test('the order stays on review when its places cannot be released, and the next try works', { tag: '@smoke' }, async ({ page }) => {
  const { id, status } = await toReview(page);
  const notice = page.getByRole('alert').filter({ hasText: 'may still be held' });
  await page.route('**/api/orders/*/cancel', (route) => route.fulfill({ status: 404, json: { error: 'Order not found.' } }), { times: 1 });
  await page.route(`**/api/orders/${id}`, (route) => route.fulfill({ status: 404, json: { error: 'Order not found.' } }), { times: 1 });
  await progress(page, /Waiver/).click();
  await expect(notice).toContainText('Order not found.');
  await page.route('**/api/orders/*/cancel', (route) => route.abort('failed'), { times: 1 });
  await progress(page, /Waiver/).click();
  await expect(notice).toContainText('Cannot reach');
  await expect(step.review(page)).toBeVisible();
  expect(await status()).toBe('held');
  expect(await page.evaluate(() => Object.values(sessionStorage).join())).toContain(id);
  await progress(page, /Waiver/).click();
  await expect(step.waiver(page)).toBeVisible();
  expect(await status()).toBe('cancelled');
});

test('a release whose answer was lost still leaves review', async ({ page }) => {
  const { status } = await toReview(page);
  await page.route('**/api/orders/*/cancel', async (route) => { await route.fetch(); await route.abort('failed'); }, { times: 1 });
  await progress(page, /Waiver/).click();
  await expect(step.waiver(page)).toBeVisible();
  await expect(page.getByLabel('I have read the whole waiver')).toBeChecked();
  expect(await status()).toBe('cancelled');
});

test('choosing another step during the release opens the last one chosen', async ({ page }) => {
  await toReview(page);
  const finish = await holdRelease(page);
  let cancels = 0;
  page.on('request', (r) => { if (r.url().endsWith('/cancel')) cancels += 1; });
  await progress(page, /Waiver/).click();
  await progress(page, /details/i).click();
  finish();
  await expect(step.details(page)).toBeVisible();
  expect(cancels).toBe(1);
});

for (const reopen of ['before', 'after'] as const) {
  test(`checkout reopened ${reopen} the release finishes does not keep the released hold`, async ({ page }) => {
    const { eventId, status } = await toReview(page);
    const finish = await holdRelease(page);
    await progress(page, /Waiver/).click();
    await leaveCheckout(page);
    const open = () => page.locator(`a[href="#/register/${eventId}"]`).click();
    if (reopen === 'before') {
      await open();
      await expect(step.review(page)).toBeVisible();
    }
    finish();
    await expect.poll(() => page.evaluate((event) => (JSON.parse(sessionStorage.getItem(`cyclereg.register.${event}`)!) as { orderId: string | null }).orderId, eventId)).toBeNull();
    if (reopen === 'after') await open();
    await expect(step.waiver(page)).toBeVisible();
    // The terms may have changed while checkout was closed, so the rider agrees again.
    await expect(page.getByLabel('I have read the whole waiver')).not.toBeChecked();
    expect(await status()).toBe('cancelled');
  });
}

test('a late answer that the payment went through leaves the rider on the page they chose, and checkout then shows the registration', async ({ page }) => {
  const { eventId, pay } = await toReview(page);
  await pay();
  const finish = await holdRelease(page);
  await progress(page, /Waiver/).click();
  await leaveCheckout(page);
  const answer = page.waitForResponse('**/api/orders/*/cancel');
  finish();
  await (await answer).finished();
  await expect(page.getByRole('heading', { name: 'Choose an event' })).toBeVisible();
  await page.locator(`a[href="#/register/${eventId}"]`).click();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
  expect(await page.evaluate((event) => sessionStorage.getItem(`cyclereg.register.${event}`), eventId)).toBeNull();
});

test('checkout reopened before a late answer that the payment went through shows the registration', async ({ page }) => {
  const { eventId, pay } = await toReview(page);
  const finish = await holdRelease(page);
  await progress(page, /Waiver/).click();
  await leaveCheckout(page);
  await page.locator(`a[href="#/register/${eventId}"]`).click();
  await expect(page.getByRole('timer')).toContainText('Your places are held');
  await pay();
  finish();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
});

test('checkout reopened during a release follows it: the last step chosen wins, and a failure is shown', async ({ page }) => {
  const { eventId, status } = await toReview(page);
  let cancels = 0;
  page.on('request', (r) => { if (r.url().endsWith('/cancel')) cancels += 1; });
  let fail = () => {};
  const held = new Promise<void>((resolve) => { fail = resolve; });
  await page.route('**/api/orders/*/cancel', async (route) => { await held; await route.abort('failed'); }, { times: 1 });
  const reopen = async () => {
    await leaveCheckout(page);
    await page.locator(`a[href="#/register/${eventId}"]`).click();
    await expect(page.getByRole('timer')).toContainText('Your places are held');
  };
  await progress(page, /Waiver/).click();
  await reopen();
  fail();
  await expect(page.getByRole('alert').filter({ hasText: 'may still be held' })).toBeVisible();
  expect(await status()).toBe('held');

  const finish = await holdRelease(page);
  await progress(page, /Waiver/).click();
  await reopen();
  await progress(page, /details/i).click();
  finish();
  await expect(step.details(page)).toBeVisible();
  expect(await status()).toBe('cancelled');
  expect(cancels).toBe(2);
});

test('a release that fails while checkout is closed is shown when it is reopened', async ({ page }) => {
  const { eventId, status } = await toReview(page);
  let fail = () => {};
  const held = new Promise<void>((resolve) => { fail = resolve; });
  await page.route('**/api/orders/*/cancel', async (route) => { await held; await route.fulfill({ status: 503, json: { error: 'Try again in a minute.' } }); }, { times: 1 });
  await progress(page, /Waiver/).click();
  await leaveCheckout(page);
  const lookup = page.waitForResponse((r) => r.request().method() === 'GET' && /\/api\/orders\/[^/]+$/.test(r.url()));
  fail();
  await (await lookup).finished();
  await page.locator(`a[href="#/register/${eventId}"]`).click();
  const notice = page.getByRole('alert').filter({ hasText: 'may still be held' });
  await expect(notice).toContainText('Try again in a minute.');
  await progress(page, /Waiver/).click();
  await expect(step.waiver(page)).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(await status()).toBe('cancelled');
});

for (const leave of ['closes checkout', 'reloads the page'] as const) {
  test(`a release and the step chosen since are kept when the rider ${leave} before the event is refreshed`, async ({ page }) => {
    const { eventId, status } = await toReview(page);
    let finish = () => {};
    const held = new Promise<void>((resolve) => { finish = resolve; });
    let refreshing = 0;
    await page.route(`**/api/public/events/${eventId}`, async (route) => {
      refreshing += 1;
      if (refreshing === 1) await held;
      await route.continue().catch(() => undefined); // A reload ends the first request.
    });
    await progress(page, /Waiver/).click();
    await expect.poll(() => refreshing).toBe(1);
    await progress(page, /details/i).click();
    if (leave === 'reloads the page') await page.reload();
    else {
      await leaveCheckout(page);
      await page.locator(`a[href="#/register/${eventId}"]`).click();
    }
    await expect(step.details(page)).toBeVisible();
    // The closed checkout's own refresh ends later and must not undo what the rider does next.
    await page.getByRole('button', { name: 'Continue to the waiver' }).click();
    await expect(step.waiver(page)).toBeVisible();
    finish();
    await page.waitForLoadState('networkidle');
    await page.reload();
    await expect(step.waiver(page)).toBeVisible();
    await expect(page.getByLabel('I have read the whole waiver')).not.toBeChecked();
    expect(await status()).toBe('cancelled');
  });
}

for (const reached of ['reached', 'never reached'] as const) {
  test(`a reload during a release that ${reached} the server finishes it and opens the last step chosen`, async ({ page }) => {
    const { status } = await toReview(page);
    let sent = 0;
    await page.route('**/api/orders/*/cancel', async (route) => {
      if (reached === 'reached') await route.fetch();
      sent += 1; // No answer: the reload ends the request.
    }, { times: 1 });
    await progress(page, /Waiver/).click();
    await progress(page, /details/i).click();
    await expect.poll(() => sent).toBe(1);
    expect(await status()).toBe(reached === 'reached' ? 'cancelled' : 'held');
    await page.reload();
    await expect(step.details(page)).toBeVisible();
    expect(await status()).toBe('cancelled');
    // The required details were kept, so the waiver opens at once.
    await page.getByRole('button', { name: 'Continue to the waiver' }).click();
    await expect(page.getByLabel('I have read the whole waiver')).not.toBeChecked();
  });
}

test('a release that fails after a reload keeps the order, and the next reload does not repeat it', async ({ page }) => {
  const { status } = await toReview(page);
  let cancels = 0;
  await page.route('**/api/orders/*/cancel', async (route) => {
    cancels += 1;
    if (cancels === 2) await route.abort('failed'); // The first gets no answer before the reload.
  });
  await progress(page, /Waiver/).click();
  await expect.poll(() => cancels).toBe(1);
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: 'may still be held' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('timer')).toContainText('Your places are held');
  await page.waitForLoadState('networkidle');
  expect(cancels).toBe(2);
  expect(await status()).toBe('held');
});

test('a reload stays on review until the release is known, then opens the last step chosen', { tag: '@smoke' }, async ({ page }) => {
  const { status } = await toReview(page);
  let sent = 0;
  let finish = () => {};
  const held = new Promise<void>((resolve) => { finish = resolve; });
  await page.route('**/api/orders/*/cancel', async (route) => {
    sent += 1;
    if (sent === 1) return; // No answer: the reload ends the request.
    await held;
    await route.continue();
  });
  await progress(page, /Waiver/).click();
  await progress(page, /details/i).click();
  await expect.poll(() => sent).toBe(1);
  expect(await status()).toBe('held');
  await page.reload();
  await expect.poll(() => sent).toBe(2);
  await expect(step.review(page)).toBeVisible();
  await expect(page.getByRole('timer')).toContainText('Your places are held');
  await expect(step.details(page)).toHaveCount(0);
  finish();
  await expect(step.details(page)).toBeVisible();
  expect(await status()).toBe('cancelled');
  // The required details were kept, so the waiver opens at once.
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(page.getByLabel('I have read the whole waiver')).not.toBeChecked();
});

test('a reload during a release shows the registration when its payment already went through', async ({ page }) => {
  const { eventId, pay, status } = await toReview(page);
  let sent = 0;
  let releaseRead = () => {};
  const readHeld = new Promise<void>((resolve) => { releaseRead = resolve; });
  // Hold the order read after the first cancel so the review screen cannot leave on its own.
  await page.route('**/api/orders/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.endsWith('/cancel')) {
      sent += 1;
      if (sent === 1) return; // No answer: the reload ends the request.
      await route.continue();
      return;
    }
    if (request.method() === 'GET' && /^\/api\/orders\/[^/]+$/.test(path)) await readHeld;
    await route.continue();
  });
  await progress(page, /Waiver/).click();
  await expect.poll(() => sent).toBe(1);
  await pay();
  expect(await status()).toBe('confirmed');
  await page.reload();
  await expect.poll(() => sent).toBe(2);
  releaseRead();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
  expect(await status()).toBe('confirmed');
  expect(await page.evaluate((event) => sessionStorage.getItem(`cyclereg.register.${event}`), eventId)).toBeNull();
});
