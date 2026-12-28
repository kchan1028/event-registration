// @covers src/web/WaitlistPlaces.tsx
// @covers src/web/MyRegistrations.tsx
// @covers src/web/Register.tsx
// @covers src/web/api.ts
// @covers src/server/waitlist.ts
import AxeBuilder from '@axe-core/playwright';
import type { Locator } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

/* A signed-in rider sees the waitlist places their account holds on the race list and on My registrations, and can give one up. */

/** A published demo event whose Masters 50+ road race is full, with Ruth and Sol waiting on this account. */
async function twoWaiting(page: Page) {
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  const url = `/api/events/${eventId}`;
  const read = async () => (await (await page.request.get(url)).json()) as { config: EventConfig; revision: number; entries: { categoryId: string }[] };
  const cat = (config: EventConfig) => config.categories.find((c) => c.timingCode === 'RR-M50')!;
  const { id: categoryId, name } = cat((await read()).config);
  if (!(await read()).entries.some((e) => e.categoryId === categoryId)) expect((await page.request.post(`${url}/test-entries`, { data: { categoryId, count: 1 } })).ok()).toBe(true);
  const used = (await read()).entries.filter((e) => e.categoryId === categoryId).length;
  const setRoom = async (room: number) => {
    const { config, revision } = await read();
    Object.assign(cat(config), { cap: used + room, waitlistEnabled: true });
    expect((await page.request.put(`${url}/config`, { data: { config, revision } })).ok()).toBe(true);
    expect((await publishReviewed(page.request, url, { acknowledgeWarnings: true, acknowledgeImpact: true })).ok()).toBe(true);
  };
  await setRoom(0);
  const ids: string[] = [];
  for (const firstName of ['Ruth', 'Sol']) {
    const joined = await page.request.post(`/api/rider/events/${eventId}/waitlist`, {
      data: { categoryId, firstName, lastName: 'Example', email: 'example.family@example.test', racingAge: 55, licenseCategory: '4', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null },
    });
    expect(joined.status(), await joined.text()).toBe(201);
    ids.push(((await joined.json()) as { id: string }).id);
  }
  return { eventId, name, ruth: ids[0], setRoom };
}

async function aboutYou(page: Page) {
  await page.getByLabel('Racing age').fill('55');
  await page.getByLabel('License category').selectOption('4');
  await page.getByLabel('Competition class').selectOption({ label: 'Men' });
}

const contact = (form: Locator) => ['First name', 'Last name', 'Email'].map((label) => form.getByLabel(label, { exact: true }));
const placesOf = (page: Page) => page.getByRole('list', { name: 'Your waitlist places' });

test('the race list shows each rider’s place after a reload, and leaving asks first', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, name } = await twoWaiting(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/#/register/${eventId}`);
  const places = placesOf(page);
  await expect(places.getByRole('listitem').filter({ hasText: 'Ruth Example' })).toContainText('Number 1 on the waitlist');
  await expect(places.getByRole('listitem').filter({ hasText: 'Sol Example' })).toContainText('Number 2 on the waitlist');
  await expect(page.getByRole('button', { name: 'Add another rider' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect((await new AxeBuilder({ page }).include('.waitlist-places').analyze()).violations).toEqual([]);

  const leave = places.getByRole('button', { name: `Leave the waitlist: Ruth Example, ${name}` });
  await leave.click();
  const question = places.getByRole('group', { name: `Leave the waitlist: Ruth Example, ${name}` });
  await expect(question).toBeFocused();
  await expect(question).toContainText('Ruth loses this place in line.');
  await expect(question).toContainText('You cannot undo this.');
  await question.getByRole('button', { name: 'Keep this place' }).click();
  await expect(leave).toBeFocused();
  await leave.click();
  await question.getByRole('button', { name: 'Leave the waitlist' }).click();
  const category = page.getByRole('checkbox', { name });
  await expect(category).toBeFocused();
  await expect(places.getByRole('listitem')).toHaveCount(1);
  await expect(places).toContainText('Number 1 on the waitlist');
  await expect(places).toContainText('Sol Example');
  await expect(page.getByText('1 rider is waiting.')).toBeVisible();

  // The last place goes too, so the list closes and the first join label returns.
  await places.getByRole('button', { name: `Leave the waitlist: Sol Example, ${name}` }).click();
  await places.getByRole('group', { name: `Leave the waitlist: Sol Example, ${name}` }).getByRole('button', { name: 'Leave the waitlist' }).click();
  await expect(places).toHaveCount(0);
  await expect(category).toBeFocused();
  await expect(category.locator('..').getByRole('button', { name: 'Add another rider' })).toHaveCount(0);
  await expect(category.locator('..').getByRole('button', { name: 'Join the waitlist', exact: true })).toBeVisible();
});

test('My registrations opens an offer and lets the rider give it up', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, name, ruth, setRoom } = await twoWaiting(page);
  await setRoom(1);
  expect((await page.request.post(`/api/events/${eventId}/waitlist/${ruth}/offer`)).ok()).toBe(true);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/#/register/${eventId}`);
  const onRaceList = placesOf(page).getByRole('listitem').filter({ hasText: 'Ruth Example' });
  await expect(onRaceList).toContainText('Place offered until');
  await expect(onRaceList.getByRole('link', { name: 'Register Ruth' })).toHaveAttribute('href', /[?&]offer=/);
  await page.goto('/#/my-registrations');
  // The account may hold places in events from other tests, so the row is found by the link into this event.
  const waitlists = page.getByRole('region', { name: 'Waitlists' });
  await expect(waitlists).toContainText('A waitlist place is not an entry.');
  const mine = waitlists.getByRole('listitem').filter({ has: page.locator(`a[href*="${eventId}"]`) });
  await expect(mine).toContainText(`Ruth Example · ${name}`);
  await expect(mine).toContainText('Place offered until');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect((await new AxeBuilder({ page }).include('.settings__section').analyze()).violations).toEqual([]);
  await mine.getByRole('link', { name: 'Register Ruth' }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Waitlist offer:' })).toBeVisible();

  await page.goto('/#/my-registrations');
  await mine.getByRole('button', { name: 'Leave the waitlist: Ruth' }).click();
  const question = page.getByRole('group', { name: `Leave the waitlist: Ruth Example, ${name}` });
  await expect(question).toContainText('it can go to the next rider');
  // A refusal stays beside the question, and the place is still listed.
  await page.route('**/api/rider/waitlist/*/leave', (route) => route.fulfill({ status: 503, json: { error: 'Try again in a minute.' } }), { times: 1 });
  await question.getByRole('button', { name: 'Leave the waitlist' }).click();
  await expect(question.getByRole('alert')).toHaveText('Try again in a minute.');
  await question.getByRole('button', { name: 'Leave the waitlist' }).click();
  await expect(page.getByRole('heading', { name: 'My registrations' })).toBeFocused();
  await expect(mine).toHaveCount(0);
  await expect(question).toHaveCount(0);
  const { entries } = (await (await page.request.get(`/api/events/${eventId}/waitlist`)).json()) as { entries: { id: string; status: string }[] };
  expect(entries.find((entry) => entry.id === ruth)?.status).toBe('removed');
});

test('saved places stay on the race list while another rider is added, and the new place joins them', async ({ page }) => {
  const { eventId, name } = await twoWaiting(page);
  await page.goto(`/#/register/${eventId}`);
  const items = placesOf(page).getByRole('listitem');
  await expect(items).toHaveCount(2);
  await aboutYou(page);
  await page.getByRole('button', { name: 'Add another rider' }).click();
  await expect(items).toHaveCount(2);
  const form = page.getByRole('form', { name: `Join the waitlist for ${name}` });
  for (const [i, value] of ['Tess', 'Example', 'example.family@example.test'].entries()) await contact(form)[i].fill(value);
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'You are number 3' })).toBeFocused();
  await expect(items).toHaveCount(3);
  await expect(items.filter({ hasText: 'Tess Example' })).toContainText('Number 3 on the waitlist');

  // A family adds the next rider straight away, with the shared name and email still filled in.
  await page.getByRole('button', { name: 'Add another rider' }).click();
  await expect(form.getByLabel('First name')).toHaveValue('');
  await expect(form.getByLabel('Last name')).toHaveValue('Example');
  await expect(form.getByLabel('Email')).toHaveValue('example.family@example.test');
  await form.getByLabel('First name').fill('Uma');
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  const joined = page.getByRole('status').filter({ hasText: 'You are number 4' });
  await expect(joined).toBeFocused();
  await expect(items).toHaveCount(4);

  // Leaving changes the numbers, so the earlier confirmation goes.
  await items.filter({ hasText: 'Ruth Example' }).getByRole('button', { name: /^Leave the waitlist/ }).click();
  await items.filter({ hasText: 'Ruth Example' }).getByRole('group').getByRole('button', { name: 'Leave the waitlist' }).click();
  await expect(items.filter({ hasText: 'Tess Example' })).toContainText('Number 2 on the waitlist');
  await expect(joined).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add another rider' })).toBeVisible();
});

test('an offer that runs out while the page is open can no longer be used', async ({ page }) => {
  const { eventId, ruth, setRoom } = await twoWaiting(page);
  await setRoom(1);
  expect((await page.request.post(`/api/events/${eventId}/waitlist/${ruth}/offer`)).ok()).toBe(true);
  await page.clock.install();
  await page.goto('/#/my-registrations');
  const mine = page.getByRole('region', { name: 'Waitlists' }).getByRole('listitem').filter({ hasText: 'Ruth Example' }).filter({ has: page.getByRole('link', { name: 'Register Ruth' }).and(page.locator(`a[href*="${eventId}"]`)) });
  await expect(mine).toContainText('Place offered until');
  const ended = page.getByRole('region', { name: 'Waitlists' }).getByText('Offer ended');
  await expect(ended).toHaveCount(0);
  await page.clock.fastForward('25:00:00');
  await expect(ended.first()).toBeVisible();
  await expect(mine).toHaveCount(0);
});

test('the shared kiosk keeps no contact details after a rider joins', async ({ page, browser }, testInfo) => {
  const { eventId, name } = await twoWaiting(page);
  const kiosk = await (await browser.newContext({ baseURL: testInfo.project.use.baseURL, extraHTTPHeaders: {} })).newPage();
  await kiosk.goto(`/?kiosk=${eventId}`);
  await kiosk.getByRole('button', { name: 'Sign in to register' }).click();
  await kiosk.getByLabel('Test email').fill('kiosk.waitlist@example.test');
  await kiosk.getByRole('button', { name: 'Sign in', exact: true }).click();
  await aboutYou(kiosk);
  await kiosk.getByRole('button', { name: 'Join the waitlist', exact: true }).click();
  const form = kiosk.getByRole('form', { name: `Join the waitlist for ${name}` });
  for (const [i, value] of ['Vic', 'Kiosk', 'vic.kiosk@example.test'].entries()) await contact(form)[i].fill(value);
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  await expect(kiosk.getByRole('status').filter({ hasText: 'You are number 3' })).toBeVisible();
  await expect(placesOf(kiosk)).toHaveCount(0);
  await kiosk.getByRole('button', { name: 'Add another rider' }).click();
  for (const field of contact(form)) await expect(field).toHaveValue('');
  await kiosk.context().close();
});

test('a failed place list is explained on My registrations and does not block joining', async ({ page }) => {
  const { eventId, name } = await twoWaiting(page);
  await page.route('**/api/rider/waitlist', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 503, json: { error: 'Try again in a minute.' } });
  });
  await page.goto('/#/my-registrations');
  await expect(page.getByRole('alert').filter({ hasText: 'Could not load your waitlist places.' })).toHaveText('Could not load your waitlist places. Try again in a minute.');
  await expect(page.getByRole('region', { name: 'Waitlists' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'My registrations' })).toBeVisible();

  await page.goto(`/#/register/${eventId}`);
  const category = page.getByRole('checkbox', { name }).locator('..');
  await expect(category.getByRole('list', { name: 'Your waitlist places' })).toHaveCount(0);
  await expect(category.getByRole('button', { name: 'Join the waitlist', exact: true })).toBeVisible();
  await category.getByRole('button', { name: 'Join the waitlist', exact: true }).click();
  await expect(category.getByRole('form', { name: `Join the waitlist for ${name}` })).toBeVisible();
});
