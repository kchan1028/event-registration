// @covers src/shared/schema.ts
// @covers src/shared/copyEvent.ts
// @covers src/web/EventSettings.tsx
// @covers src/web/Register.tsx
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('only the published event support email is visible to signed-out riders', async ({ page, browser, baseURL }) => {
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId } = await demo.json();
  const eventUrl = `/api/events/${eventId}`;
  const publicUrl = `/api/public/events/${eventId}`;
  const publish = () => publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true });
  expect((await publish()).status()).toBe(200);

  const visitor = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: {} });
  try {
    const publicPage = await visitor.newPage();
    await publicPage.goto(`/#/register/${eventId}`);
    await expect(publicPage.getByRole('heading', { level: 1 })).toBeVisible();
    const support = publicPage.getByRole('link', { name: 'Email event support' });
    await expect(support).toHaveCount(0);

    await page.goto(`/#/events/${eventId}`);
    await page.getByRole('link', { name: 'Event setup', exact: true }).click();
    const email = page.getByRole('textbox', { name: 'Public support email' });
    await expect(email).toHaveAccessibleDescription(/visible to anyone/);
    await email.fill('support+race@example.test');
    const draft = async () => (await page.request.get(eventUrl)).json();
    await expect.poll(async () => (await draft()).config.event.supportEmail).toBe('support+race@example.test');
    await publicPage.reload();
    await expect(publicPage.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(support).toHaveCount(0);

    const { config, revision } = await draft();
    config.event.supportEmail = 'https://example.test/contact';
    const invalid = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
    expect(invalid.status()).toBe(400);
    expect((await publish()).status()).toBe(200);
    await publicPage.reload();
    await expect(support).toHaveAttribute('href', 'mailto:support%2Brace@example.test');
    await support.focus();
    await expect(support).toBeFocused();
    await expect(publicPage.getByText(/Include the event, race, and order reference/)).toBeVisible();

    const copy = await page.request.post(`${eventUrl}/copy`, { data: { name: 'Fictional next edition' } });
    expect(copy.status(), await copy.text()).toBe(201);
    expect((await copy.json()).config.event).not.toHaveProperty('supportEmail');

    await email.fill('');
    await expect.poll(async () => (await draft()).config.event.supportEmail).toBe('');
    expect((await (await visitor.request.get(publicUrl)).json()).config.event.supportEmail).toBe('support+race@example.test');
    expect((await publish()).status()).toBe(200);
    await publicPage.reload();
    await expect(publicPage.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(support).toHaveCount(0);
  } finally {
    await visitor.close();
  }
});

test('a published support email is trimmed and stays off the shared kiosk', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const { config, revision } = await (await page.request.get(eventUrl)).json();
  config.event.supportEmail = '  help@example.test  ';
  const saved = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  expect((await (await page.request.get(eventUrl)).json()).config.event.supportEmail).toBe('help@example.test');
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);

  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: {} });
  try {
    const rider = await context.newPage();
    await rider.goto(`/#/register/${eventId}`);
    await expect(rider.getByRole('link', { name: 'Email event support' })).toHaveAttribute('href', 'mailto:help@example.test');

    const kiosk = await context.newPage();
    await kiosk.goto(`/?kiosk=${eventId}`);
    await kiosk.getByRole('button', { name: 'Sign in to register' }).click();
    await kiosk.getByLabel('Test email').fill(`kiosk.support.${eventId}@example.test`);
    await kiosk.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(kiosk.getByLabel('Use a demo rider (fake data)')).toBeVisible();
    await expect(kiosk.getByRole('link', { name: 'Email event support' })).toHaveCount(0);
    await expect(kiosk.getByText(/Include the event, race, and order reference/)).toHaveCount(0);
  } finally {
    await context.close();
  }
});
