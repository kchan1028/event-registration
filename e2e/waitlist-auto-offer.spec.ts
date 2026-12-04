// @covers src/server/waitlist.ts
// @covers src/server/app.ts
// @covers src/shared/schema.ts
// @covers src/web/CategoryEditor.tsx
import { expect, test, type Page } from './fixtures';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

// Opt-in automatic offers: the setup API stores the flag, and the server's minute worker offers freed places.

const HOUR = 3_600_000;

type EventBody = { config: EventConfig; revision: number; entries: { categoryId: string }[] };
type WaitRow = { id: string; email: string; status: string; offerToken: string | null; offerExpiresAt: string | null };

function category(config: EventConfig, timingCode: string) {
  const found = config.categories.find((row) => row.timingCode === timingCode);
  expect(found, timingCode).toBeTruthy();
  return found!;
}

async function eventBody(page: Page, eventId: string) {
  const response = await page.request.get(`/api/events/${eventId}`);
  expect(response.status()).toBe(200);
  return (await response.json()) as EventBody;
}

async function updateEvent(page: Page, eventId: string, change: (config: EventConfig) => void) {
  const eventUrl = `/api/events/${eventId}`;
  const event = await eventBody(page, eventId);
  change(event.config);
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: event.config, revision: event.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true, acknowledgeImpact: true })).status()).toBe(200);
}

async function occupied(page: Page, eventId: string, categoryId: string) {
  const event = await eventBody(page, eventId);
  return event.entries.filter((entry) => entry.categoryId === categoryId).length;
}

async function fillCategory(page: Page, eventId: string, categoryId: string) {
  const count = await occupied(page, eventId, categoryId);
  if (count > 0) return count;
  expect((await page.request.post(`/api/events/${eventId}/test-entries`, { data: { categoryId, count: 1 } })).status()).toBe(200);
  return 1;
}

function rider(n: number, racingAge: number, licenseCategory: '2' | '3' | '4' | null) {
  return {
    firstName: 'Lane',
    lastName: `Rider${n}`,
    email: `lane.rider${n}@example.test`,
    racingAge,
    licenseCategory,
    licenseType: 'annual' as const,
    competitionClass: 'men' as const,
    collegiateDivision: null,
  };
}

async function join(page: Page, eventId: string, categoryId: string, body: ReturnType<typeof rider>) {
  const response = await page.request.post(`/api/rider/events/${eventId}/waitlist`, { data: { categoryId, ...body } });
  expect(response.status()).toBe(201);
  return (await response.json()) as WaitRow;
}

async function waitlist(page: Page, eventId: string) {
  const response = await page.request.get(`/api/events/${eventId}/waitlist`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { entries: WaitRow[] }).entries;
}

function waitlistGroup(page: Page, name: string) {
  return page.getByRole('region', { name: 'Waitlists' }).getByRole('heading', { level: 4, name, exact: true }).locator('..');
}

test('automatic offers stay off until the organizer turns them on for that category', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  const before = await eventBody(page, eventId);
  const masters = category(before.config, 'RR-M35-34');
  expect(masters.waitlistAutoOffer ?? false).toBe(false);

  await updateEvent(page, eventId, (config) => {
    category(config, 'RR-M35-34').waitlistAutoOffer = true;
  });
  expect(category((await eventBody(page, eventId)).config, 'RR-M35-34').waitlistAutoOffer).toBe(true);

  await updateEvent(page, eventId, (config) => {
    category(config, 'RR-M35-34').waitlistAutoOffer = false;
  });
  expect(category((await eventBody(page, eventId)).config, 'RR-M35-34').waitlistAutoOffer ?? false).toBe(false);

  const taken = await fillCategory(page, eventId, masters.id);
  await updateEvent(page, eventId, (config) => {
    const row = category(config, 'RR-M35-34');
    row.cap = taken;
    row.waitlistEnabled = true;
    row.waitlistAutoOffer = false;
  });
  const waiting = await join(page, eventId, masters.id, rider(1, 40, '4'));
  expect(waiting.status).toBe('waiting');

  await updateEvent(page, eventId, (config) => {
    const row = category(config, 'RR-M35-34');
    row.cap = taken + 1;
    row.waitlistEnabled = true;
    row.waitlistAutoOffer = false;
  });
  expect((await waitlist(page, eventId)).find((entry) => entry.id === waiting.id)?.status).toBe('waiting');

  await page.goto(`/#/events/${eventId}/registrations`);
  const group = waitlistGroup(page, 'Masters 35+ Cat 3/4');
  const row = group.locator('.order', { hasText: 'Lane Rider1' });
  await expect(row.getByText('Waiting', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Offer a place' })).toBeVisible();
  await expect(group.getByText('Offer open', { exact: true })).toHaveCount(0);
});

test('the server offers a freed place to the next rider and stops when that rider cannot take it', async ({ page }) => {
  test.setTimeout(180_000);
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  const seeded = await eventBody(page, eventId);
  const autoId = category(seeded.config, 'RR-M50').id;
  const manualId = category(seeded.config, 'RR-M60').id;
  const blockedId = category(seeded.config, 'RR-D23').id;
  const autoTaken = await fillCategory(page, eventId, autoId);
  const manualTaken = await fillCategory(page, eventId, manualId);
  const blockedTaken = await fillCategory(page, eventId, blockedId);

  await updateEvent(page, eventId, (config) => {
    const auto = category(config, 'RR-M50');
    const manual = category(config, 'RR-M60');
    const blocked = category(config, 'RR-D23');
    auto.cap = autoTaken;
    auto.waitlistEnabled = true;
    auto.waitlistAutoOffer = false;
    manual.cap = manualTaken;
    manual.waitlistEnabled = true;
    manual.waitlistAutoOffer = false;
    blocked.cap = blockedTaken;
    blocked.waitlistEnabled = true;
    blocked.waitlistAutoOffer = false;
  });

  const first = await join(page, eventId, autoId, rider(1, 55, null));
  const second = await join(page, eventId, autoId, rider(2, 55, null));
  const manualRider = await join(page, eventId, manualId, rider(3, 65, null));
  const blockedFirst = await join(page, eventId, blockedId, rider(4, 30, '2'));
  const blockedSecond = await join(page, eventId, blockedId, rider(5, 30, '3'));

  await updateEvent(page, eventId, (config) => {
    const auto = category(config, 'RR-M50');
    const manual = category(config, 'RR-M60');
    const blocked = category(config, 'RR-D23');
    auto.cap = autoTaken + 1;
    auto.waitlistEnabled = true;
    auto.waitlistAutoOffer = true;
    manual.cap = manualTaken + 1;
    manual.waitlistEnabled = true;
    manual.waitlistAutoOffer = false;
    blocked.cap = blockedTaken + 2;
    blocked.waitlistEnabled = true;
    blocked.waitlistAutoOffer = true;
    blocked.eligibility.paths[0].licenseCategories = ['3'];
  });

  await expect.poll(async () => (await waitlist(page, eventId)).find((entry) => entry.id === first.id)?.status, { timeout: 90_000 }).toBe('offered');
  const entries = await waitlist(page, eventId);
  const offered = entries.find((entry) => entry.id === first.id)!;
  expect(offered.offerToken).toBeTruthy();
  const hold = Date.parse(offered.offerExpiresAt!) - Date.now();
  expect(hold).toBeGreaterThan(23 * HOUR);
  expect(hold).toBeLessThan(25 * HOUR);
  expect(entries.find((entry) => entry.id === second.id)?.status).toBe('waiting');
  expect(entries.find((entry) => entry.id === manualRider.id)?.status).toBe('waiting');
  expect(entries.find((entry) => entry.id === blockedFirst.id)?.status).toBe('waiting');
  expect(entries.find((entry) => entry.id === blockedSecond.id)?.status).toBe('waiting');

  const published = await page.request.get(`/api/public/events/${eventId}`);
  expect(published.status()).toBe(200);
  expect(((await published.json()) as { remaining: Record<string, number | null> }).remaining[autoId]).toBe(0);

  await page.goto(`/#/events/${eventId}/registrations`);
  const autoGroup = waitlistGroup(page, 'Masters 50+');
  const offeredRow = autoGroup.locator('.order', { hasText: 'Lane Rider1' });
  await expect(offeredRow.getByText('Offer open', { exact: true })).toBeVisible();
  const emailPanel = offeredRow.locator('.offer-email-delivery');
  await emailPanel.locator('summary').click();
  await expect(emailPanel.getByRole('status')).toContainText('Send status: Recorded');
  const stillWaiting = autoGroup.locator('.order', { hasText: 'Lane Rider2' });
  await expect(stillWaiting.getByText('Waiting', { exact: true })).toBeVisible();
  await expect(stillWaiting.getByRole('button', { name: 'Offer a place' })).toBeVisible();

  const manualGroup = waitlistGroup(page, 'Masters 60+');
  await expect(manualGroup.getByText('Waiting', { exact: true })).toBeVisible();
  await expect(manualGroup.getByText('Offer open', { exact: true })).toHaveCount(0);
  await expect(manualGroup.getByRole('button', { name: 'Offer a place' })).toBeVisible();

  const blockedGroup = waitlistGroup(page, 'Domestic men Cat 2/3');
  await expect(blockedGroup.locator('.order', { hasText: 'Lane Rider4' }).getByText('Waiting', { exact: true })).toBeVisible();
  await expect(blockedGroup.locator('.order', { hasText: 'Lane Rider5' }).getByText('Waiting', { exact: true })).toBeVisible();
  await expect(blockedGroup.getByText('Offer open', { exact: true })).toHaveCount(0);

  await page.goto(`/#/register/${eventId}?offer=${offered.offerToken}`);
  await expect(page.getByText('Your place is held')).toBeVisible();
  await expect(page.getByText('Place offered to you')).toBeVisible();
});

test('the organizer turns automatic offers on in the category editor, and turning the waitlist off clears them', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByRole('link', { name: /^Saturday road race/ }).click();
  await page.locator('.cat-row', { hasText: 'RR-M35-34' }).locator('.cat-row__name').click();
  const editor = page.locator('.editor');
  const waitlistBox = editor.getByRole('checkbox', { name: /Offer a waitlist when this category is full/ });
  const autoBox = editor.getByRole('checkbox', { name: /Offer freed places automatically/ });
  const saved = () => expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });
  const stored = async () => category((await eventBody(page, eventId)).config, 'RR-M35-34');

  // The automatic choice appears only with the waitlist on.
  if (await waitlistBox.isChecked()) await waitlistBox.uncheck();
  await expect(autoBox).toHaveCount(0);
  await waitlistBox.check();
  await expect(autoBox).not.toBeChecked();
  await autoBox.check();
  await expect(waitlistBox).toHaveAccessibleName(/freed places are offered automatically in order/);
  await saved();
  expect(await stored()).toMatchObject({ waitlistEnabled: true, waitlistAutoOffer: true });

  await waitlistBox.uncheck();
  await expect(autoBox).toHaveCount(0);
  await saved();
  expect((await stored()).waitlistAutoOffer ?? false).toBe(false);
  await waitlistBox.check();
  await expect(autoBox).not.toBeChecked();
});

test('a saved automatic offer is what the category editor opens with, and turning it off leaves the waitlist on', { tag: '@smoke' }, async ({ page, browser }) => {
  const { eventId, organizationId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string; organizationId: string };
  const event = await eventBody(page, eventId);
  const masters = category(event.config, 'RR-M35-34');
  masters.waitlistEnabled = true;
  masters.waitlistAutoOffer = true;
  expect((await page.request.put(`/api/events/${eventId}/config`, { data: { config: event.config, revision: event.revision } })).status()).toBe(200);

  const automaticLabel = 'Offer a waitlist when this category is full (freed places are offered automatically in order; each offer holds the place for 24 hours)';
  const manualLabel = 'Offer a waitlist when this category is full (you offer freed places in order; each offer holds the place for 24 hours)';
  const autoLabel = 'Offer freed places automatically to the next rider in line (checked about once a minute; the rider still pays through the offer link, and a rider who cannot be offered a place stops the line for you to decide)';

  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByRole('link', { name: /^Saturday road race/ }).click();
  await page.locator('.cat-row', { hasText: 'RR-M35-34' }).locator('.cat-row__name').click();
  const editor = page.locator('.editor');
  const waitlistBox = editor.getByRole('checkbox', { name: /Offer a waitlist when this category is full/ });
  const autoBox = editor.getByRole('checkbox', { name: /Offer freed places automatically/ });
  await expect(waitlistBox).toBeChecked();
  await expect(waitlistBox).toBeEnabled();
  await expect(waitlistBox).toHaveAccessibleName(automaticLabel);
  await expect(autoBox).toBeChecked();
  await expect(autoBox).toHaveAccessibleName(autoLabel);

  // A role that cannot edit still sees the saved choice, and cannot change it.
  const viewerEmail = 'auto-offer.viewer@example.test';
  expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: viewerEmail, role: 'check_in_volunteer' } })).ok()).toBe(true);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: {} });
  try {
    await context.addInitScript((user) => sessionStorage.setItem('cyclereg.test-session', user), viewerEmail);
    const viewer = await context.newPage();
    await viewer.goto(page.url());
    await viewer.locator('.cat-row', { hasText: 'RR-M35-34' }).locator('.cat-row__name').click();
    const details = viewer.getByRole('complementary', { name: 'Category details' });
    const viewWaitlist = details.getByRole('checkbox', { name: /Offer a waitlist when this category is full/ });
    const viewAuto = details.getByRole('checkbox', { name: /Offer freed places automatically/ });
    await expect(viewWaitlist).toBeChecked();
    await expect(viewWaitlist).toBeDisabled();
    await expect(viewWaitlist).toHaveAccessibleName(automaticLabel);
    await expect(viewAuto).toBeChecked();
    await expect(viewAuto).toBeDisabled();
    await expect(viewAuto).toHaveAccessibleName(autoLabel);
  } finally {
    await context.close();
  }

  await autoBox.uncheck();
  await expect(waitlistBox).toBeChecked();
  await expect(autoBox).toBeVisible();
  await expect(autoBox).not.toBeChecked();
  await expect(waitlistBox).toHaveAccessibleName(manualLabel);
  await expect.poll(async () => {
    const row = category((await eventBody(page, eventId)).config, 'RR-M35-34');
    return { waitlist: row.waitlistEnabled === true, auto: row.waitlistAutoOffer ?? false };
  }, { timeout: 10_000 }).toEqual({ waitlist: true, auto: false });
  await expect(page.locator('.save')).toContainText('All changes saved');

  await page.reload();
  await page.locator('.cat-row', { hasText: 'RR-M35-34' }).locator('.cat-row__name').click();
  await expect(waitlistBox).toBeChecked();
  await expect(autoBox).not.toBeChecked();
  await expect(waitlistBox).toHaveAccessibleName(manualLabel);
});
