// @covers src/web/App.tsx
// @covers src/web/Register.tsx
// @covers src/web/CheckIn.tsx
// @covers src/web/Roster.tsx
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

for (const address of ['/#/regsiter/abc', '/#/orders', '/#/%E0%A4%A']) {
  test(`an address that is not a page says so and offers a way on: ${address}`, { tag: '@smoke' }, async ({ page }) => {
    await page.goto(address);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    await expect(main).toContainText('This link may be incomplete or mistyped.');
    await expect(page).toHaveTitle('Page not found | CycleReg');
    await main.getByRole('link', { name: 'See all events' }).click();
    await expect(page).toHaveURL(/#\/register$/);
    await expect(page).toHaveTitle('Find a race | CycleReg');
    await expect(page.getByRole('main').getByRole('heading', { level: 1, name: 'Choose an event' })).toBeVisible();
  });
}

test('page not found also opens the signed-in rider’s registrations', { tag: '@smoke' }, async ({ page }) => {
  await page.goto('/#/not-a-page');
  await page.getByRole('main').getByRole('link', { name: 'My registrations' }).click();
  await expect(page).toHaveURL(/#\/my-registrations$/);
  await expect(page).toHaveTitle('My registrations | CycleReg');
  await expect(page.getByRole('heading', { level: 1, name: 'My registrations' })).toBeVisible();
});

test('the bare address and the events address still open the organizer workspace', { tag: '@smoke' }, async ({ page }) => {
  for (const address of ['/', '/#/', '/#/events']) {
    await page.goto('about:blank');
    await page.goto(address);
    await expect(page).toHaveTitle('Organizer workspace | CycleReg');
  }
});

test('an order that cannot be found links to the rider’s own registrations', { tag: '@smoke' }, async ({ page }) => {
  await page.goto('/#/orders/not-an-order');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'This order can’t be shown' })).toBeVisible();
  await expect(main.getByRole('alert')).toHaveText('Order not found.');
  await expect(main).toContainText('Check that you are signed in with the account that made the registration.');
  await main.getByRole('link', { name: 'My registrations' }).click();
  await expect(page).toHaveURL(/#\/my-registrations$/);
  await expect(page.getByRole('heading', { level: 1, name: 'My registrations' })).toBeVisible();
});

test('check-in and the fallback roster mark their main content', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true });
  await page.goto(`/#/events/${eventId}/check-in`);
  await expect(page.getByRole('main').getByRole('searchbox', { name: 'Find a rider' })).toBeVisible();
  await page.goto(`/#/events/${eventId}/roster`);
  await expect(page.getByRole('main').getByRole('heading', { level: 1 }).first()).toBeVisible();
});

test('a missing event keeps the check-in and roster failure inside the main landmark', async ({ page }) => {
  await page.goto('/#/events/missing-event/check-in');
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('Event not found.');
  await page.goto('/#/events/missing-event/roster');
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('Event not found.');
});

test('an empty selection on a phone shows $0, not Free', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { eventId } = await (await page.request.post('/api/demo')).json();
  await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true });
  await page.goto(`/#/register/${eventId}`);
  const total = page.getByRole('button', { name: /0 races/ });
  await expect(total).toContainText('$0');
  await expect(total).not.toContainText('Free');
});
