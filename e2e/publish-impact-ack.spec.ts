// @covers src/server/app.ts
// @covers src/web/Publish.tsx
// @covers src/web/Builder.tsx
// @covers src/web/api.ts
import { expect, test, type Page } from './fixtures';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

const ROAD = 'RR-M35-34';
const CRIT = 'CR-M35-34';

async function publishedDemo(page: Page) {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  return { eventId: eventId as string, eventUrl };
}

async function raisePrices(page: Page, eventUrl: string, codes: string[]) {
  const event = await (await page.request.get(eventUrl)).json() as { config: EventConfig; revision: number };
  const ids = codes.map((code) => {
    const category = event.config.categories.find((row) => row.timingCode === code);
    expect(category, code).toBeTruthy();
    category!.pricing.baseCents += 1000;
    return category!.id;
  });
  const saved = await page.request.put(`${eventUrl}/config`, { data: { revision: event.revision, config: event.config } });
  expect(saved.status(), await saved.text()).toBe(200);
  return ids;
}

async function enter(page: Page, eventId: string, categoryId: string, n: number) {
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json() as { config: EventConfig };
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
    data: {
      clientRequestId: `impact-ack-${n}-${categoryId}`.slice(0, 64),
      categoryIds: [categoryId],
      rider: {
        firstName: 'Test', lastName: `Rider${n}`, email: `impact.ack.${n}.${categoryId}@example.test`, team: '',
        racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
        collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Test Contact', phone: '555-555-0199' },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: `Test Rider${n}`, signerRole: 'rider' },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
}

async function publishButton(page: Page) {
  const button = page.getByRole('button', { name: 'Publish version 2' });
  await expect(button).toBeVisible();
  const warnings = page.getByRole('checkbox', { name: /I have reviewed the \d+ warning/ });
  if (await warnings.isVisible()) await warnings.check();
  return button;
}

const publishResponse = (response: { url: () => string; request: () => { method: () => string } }) =>
  response.request().method() === 'POST' && response.url().endsWith('/publish');

test('a review that showed no affected category refuses publish once a rider enters one', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl } = await publishedDemo(page);
  const [roadId] = await raisePrices(page, eventUrl, [ROAD, CRIT]);
  const impact = page.getByRole('region', { name: 'Who these changes affect' });
  const loaded = page.waitForResponse((response) => response.url().endsWith(`/api/events/${eventId}/impact`) && response.ok());
  await page.goto(`/#/events/${eventId}/publish`);
  await loaded;
  await expect(impact).toContainText('No change touches a category that has entries.');
  await expect(page.getByRole('checkbox', { name: 'I have reviewed who these changes affect' })).toHaveCount(0);

  await enter(page, eventId, roadId, 1);
  const button = await publishButton(page);
  const posted = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/publish'));
  const result = page.waitForResponse(publishResponse);
  await button.click();
  expect((await posted).postDataJSON().acknowledgeImpact).toEqual([]);
  expect((await result).status()).toBe(409);
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Riders entered a changed category after your review');
  expect((await (await page.request.get(eventUrl)).json()).publishedVersion).toBe(1);

  await expect(impact).toContainText(ROAD);
  await expect(impact).toContainText('Test Rider1');
  await expect(impact).not.toContainText(CRIT);
  const again = page.getByRole('checkbox', { name: 'I have reviewed who these changes affect' });
  await again.check();
  const republish = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/publish'));
  await button.click();
  expect((await republish).postDataJSON().acknowledgeImpact).toEqual([roadId]);
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Published as version 2');
  expect((await (await page.request.get(eventUrl)).json()).publishedVersion).toBe(2);
});

test('a later rider in a reviewed category still publishes, and a rider in an unreviewed category does not', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl } = await publishedDemo(page);
  const event = await (await page.request.get(eventUrl)).json() as { config: EventConfig };
  const roadId = event.config.categories.find((row) => row.timingCode === ROAD)!.id;
  const critId = event.config.categories.find((row) => row.timingCode === CRIT)!.id;
  await enter(page, eventId, roadId, 1);
  expect(await raisePrices(page, eventUrl, [ROAD, CRIT])).toEqual([roadId, critId]);

  const impact = page.getByRole('region', { name: 'Who these changes affect' });
  const loaded = page.waitForResponse((response) => response.url().endsWith(`/api/events/${eventId}/impact`) && response.ok());
  await page.goto(`/#/events/${eventId}/publish`);
  await loaded;
  await expect(impact).toContainText(ROAD);
  await expect(impact).toContainText('Test Rider1');
  await expect(impact).not.toContainText(CRIT);

  await enter(page, eventId, roadId, 2);
  await enter(page, eventId, critId, 3);
  const button = await publishButton(page);
  await page.getByRole('checkbox', { name: 'I have reviewed who these changes affect' }).check();
  const posted = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/publish'));
  const result = page.waitForResponse(publishResponse);
  await button.click();
  expect((await posted).postDataJSON().acknowledgeImpact).toEqual([roadId]);
  expect((await result).status()).toBe(409);
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Riders entered a changed category after your review');
  expect((await (await page.request.get(eventUrl)).json()).publishedVersion).toBe(1);

  await expect(impact).toContainText(CRIT);
  await expect(impact).toContainText('Test Rider3');
  await enter(page, eventId, roadId, 4);
  await page.getByRole('checkbox', { name: 'I have reviewed who these changes affect' }).check();
  const republish = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/publish'));
  await button.click();
  expect((await republish).postDataJSON().acknowledgeImpact).toEqual([roadId, critId]);
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Published as version 2');
  expect((await (await page.request.get(eventUrl)).json()).publishedVersion).toBe(2);
});
