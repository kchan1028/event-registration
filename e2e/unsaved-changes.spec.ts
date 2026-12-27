// @covers src/web/App.tsx
// @covers src/web/Builder.tsx
// @covers src/web/leaveGuard.ts
import { expect, test, type Page } from './fixtures';

/* Event setup saves by itself. When it cannot, leaving asks before dropping the edits. */

async function openSetup(page: Page) {
  const org = await (await page.request.post('/api/organizations', { data: { name: 'Unsaved change cases' } })).json();
  const event = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Unsaved changes', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles' } })).json();
  await page.goto('/');
  await page.goto(`/#/events/${event.id}/setup`);
  await expect(page.getByLabel('Venue')).toBeVisible();
  const venue = async () => (await (await page.request.get(`/api/events/${event.id}`)).json()).config.event.venue;
  return { url: `#/events/${event.id}/setup`, venue };
}

for (const width of [390, 1440]) {
  test(`leaving with a refused save asks first at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { url, venue } = await openSetup(page);
    await page.getByLabel('Public support email').fill('race@');
    await page.getByLabel('Venue').fill('Example Park');
    await expect(page.locator('.save')).toContainText('Not saved');

    const messages: string[] = [];
    let leave = false;
    page.on('dialog', async (dialog) => {
      messages.push(dialog.message());
      await (leave ? dialog.accept() : dialog.dismiss());
    });
    await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
    await expect.poll(() => messages).toEqual(['Your latest changes to this event are not saved. Leave this page and lose them?']);
    await expect.poll(() => new URL(page.url()).hash).toBe(url);
    await expect(page.getByLabel('Venue')).toHaveValue('Example Park');

    // Other pages of the same event keep the edits, so they do not ask.
    await page.evaluate((hash) => { window.location.hash = hash; }, url.replace('/setup', '/pools'));
    await expect(page.getByRole('heading', { name: 'Shared capacity pools' })).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel('Venue')).toHaveValue('Example Park');
    expect(messages).toHaveLength(1);

    leave = true;
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
    expect(messages).toHaveLength(2);
    expect(await venue()).toBe('');
  });
}

test('a valid edit is saved on the way out without a question', async ({ page }) => {
  const { venue } = await openSetup(page);
  page.on('dialog', (dialog) => { throw new Error(`Unexpected question: ${dialog.message()}`); });
  await page.getByLabel('Venue').fill('Saved on leaving');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await expect(page.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
  expect(await venue()).toBe('Saved on leaving');
});

test('staying after Back reopens the editor with its edits, and Back asks again', async ({ page }) => {
  const { url } = await openSetup(page);
  await page.getByLabel('Public support email').fill('race@');
  await expect(page.locator('.save')).toContainText('Not saved');
  let asked = 0;
  page.on('dialog', async (dialog) => { asked += 1; await dialog.dismiss(); });
  for (const times of [1, 2]) {
    await page.evaluate(() => window.history.back());
    await expect.poll(() => asked).toBe(times);
    await expect.poll(() => new URL(page.url()).hash).toBe(url);
    await expect(page.getByLabel('Public support email')).toHaveValue('race@');
  }
});

test('a save that has not answered is not called lost', async ({ page }) => {
  await openSetup(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { await held; await route.continue(); });
  const messages: string[] = [];
  page.on('dialog', async (dialog) => { messages.push(dialog.message()); await dialog.dismiss(); });
  await page.getByLabel('Venue').fill('Slow Park');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  // This edit waits behind the slow save, so the question must not say it is being saved.
  await page.getByLabel('Venue').fill('Newer Park');
  await expect.poll(() => messages, { timeout: 10_000 }).toEqual(['Saving is taking a while, and your latest changes to this event may be lost if you leave now. Leave this page anyway?']);
  release();
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect(page.getByLabel('Venue')).toHaveValue('Newer Park');
});

test('an edit undone while its save is on the way is not stored after leaving', async ({ page }) => {
  const { venue } = await openSetup(page);
  let release = () => {};
  let sent = 0;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { sent += 1; await held; await route.continue(); });
  await page.getByLabel('Venue').fill('Wrong Park');
  await expect.poll(() => sent).toBe(1);
  await page.getByLabel('Venue').fill('');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await expect(page.getByLabel('Venue')).toBeVisible();
  release();
  await expect(page.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
  expect(sent).toBe(2);
  expect(await venue()).toBe('');
});

test('staying works after Back and then another link during a slow save', async ({ page }) => {
  const { url } = await openSetup(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { await held; await route.continue(); });
  let asked = 0;
  page.on('dialog', async (dialog) => { asked += 1; await dialog.dismiss(); });
  await page.evaluate(() => { (window as unknown as { sameLoad: boolean }).sameLoad = true; });
  await page.getByLabel('Venue').fill('Slow Park');
  await page.evaluate(() => window.history.back());
  await expect.poll(() => new URL(page.url()).hash).not.toBe(url);
  await page.evaluate(() => { window.location.hash = '#/register'; });
  await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
  await expect.poll(() => new URL(page.url()).hash).toBe(url);
  await expect(page.getByLabel('Venue')).toHaveValue('Slow Park');
  expect(await page.evaluate(() => (window as unknown as { sameLoad?: boolean }).sameLoad)).toBe(true);
  release();
  await expect(page.locator('.save')).toHaveText('All changes saved');
});

test('an edit made while the leaving save is pending is saved too', async ({ page }) => {
  const { venue } = await openSetup(page);
  page.on('dialog', (dialog) => { throw new Error(`Unexpected question: ${dialog.message()}`); });
  let release = () => {};
  let sent = 0;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { sent += 1; await held; await route.continue(); });
  await page.getByLabel('Venue').fill('First Park');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await expect.poll(() => sent).toBe(1);
  await page.getByLabel('Venue').fill('Second Park');
  release();
  await expect(page.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
  expect(await venue()).toBe('Second Park');
});

test('staying after a link keeps the pages ahead in the history', async ({ page }) => {
  const { url } = await openSetup(page);
  await page.evaluate((hash) => { window.location.hash = hash; }, url.replace('/setup', '/pools'));
  await expect(page.getByRole('heading', { name: 'Shared capacity pools' })).toBeVisible();
  await page.goBack();
  await page.getByLabel('Public support email').fill('race@');
  await expect(page.locator('.save')).toContainText('Not saved');
  let asked = 0;
  page.on('dialog', async (dialog) => { asked += 1; await dialog.dismiss(); });
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await expect.poll(() => asked).toBe(1);
  expect(new URL(page.url()).hash).toBe(url);
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Shared capacity pools' })).toBeVisible();
});

test('staying works after a link and then Back during a slow save', async ({ page }) => {
  const { url } = await openSetup(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { await held; await route.continue(); });
  let asked = 0;
  page.on('dialog', async (dialog) => { asked += 1; await dialog.dismiss(); });
  await page.getByLabel('Venue').fill('Slow Park');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await page.evaluate(() => window.history.back());
  await expect.poll(() => new URL(page.url()).hash).not.toBe(url);
  await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
  await expect.poll(() => new URL(page.url()).hash).toBe(url);
  await expect(page.getByLabel('Venue')).toHaveValue('Slow Park');
  release();
  await expect(page.locator('.save')).toHaveText('All changes saved');
  expect(asked).toBe(1);
});

test('another page of the event chosen during a slow save replaces the link followed before it', async ({ page }) => {
  const { url, venue } = await openSetup(page);
  const pools = url.replace('/setup', '/pools');
  page.on('dialog', (dialog) => { throw new Error(`Unexpected question: ${dialog.message()}`); });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { await held; await route.continue(); });
  await page.getByLabel('Venue').fill('Slow Park');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await page.evaluate((hash) => { window.location.hash = hash; }, pools);
  await expect(page.getByRole('heading', { name: 'Shared capacity pools' })).toBeVisible();
  release();
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect(page.getByRole('heading', { name: 'Shared capacity pools' })).toBeVisible();
  expect(new URL(page.url()).hash).toBe(pools);
  expect(await venue()).toBe('Slow Park');
});

test('choosing the page already shown cancels a link still waiting for the save', async ({ page }) => {
  const { url, venue } = await openSetup(page);
  page.on('dialog', (dialog) => { throw new Error(`Unexpected question: ${dialog.message()}`); });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { await held; await route.continue(); });
  await page.getByLabel('Venue').fill('Slow Park');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await page.locator(`a[href="${url}"]`).first().click();
  release();
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect(page.getByLabel('Venue')).toHaveValue('Slow Park');
  expect(new URL(page.url()).hash).toBe(url);
  expect(await venue()).toBe('Slow Park');
});

test('agreeing to leave asks once and closes the editor before anything else can be typed', async ({ page }) => {
  await openSetup(page);
  await page.getByLabel('Public support email').fill('race@');
  await expect(page.locator('.save')).toContainText('Not saved');
  let asked = 0;
  page.on('dialog', async (dialog) => { asked += 1; await dialog.accept(); });
  // The address and the page change together: by the time the browser reports the new address, the editor is gone.
  await page.evaluate(() => {
    const seen = window as unknown as { editorLeft?: boolean };
    window.addEventListener('hashchange', () => { seen.editorLeft = document.querySelector('.save') !== null; }, { once: true, capture: true });
  });
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await expect(page.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
  expect(asked).toBe(1);
  // The browser can report the new address a moment after the page has changed.
  await expect.poll(() => page.evaluate(() => (window as unknown as { editorLeft?: boolean }).editorLeft)).toBe(false);
});

test('a field corrected while its save is being refused is saved before leaving, without a question', async ({ page }) => {
  const { url, venue } = await openSetup(page);
  page.on('dialog', (dialog) => { throw new Error(`Unexpected question: ${dialog.message()}`); });
  let release = () => {};
  let sent = 0;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { sent += 1; await held; await route.continue(); });
  await page.getByLabel('Venue').fill('Example Park');
  await page.getByLabel('Public support email').fill('race@');
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  await expect.poll(() => sent).toBe(1);
  await page.getByLabel('Public support email').fill('race@example.test');
  release();
  await expect(page.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
  expect(await venue()).toBe('Example Park');
  const eventId = url.split('/')[2];
  expect((await (await page.request.get(`/api/events/${eventId}`)).json()).config.event.supportEmail).toBe('race@example.test');
});

test('Back with a number still being typed saves it before leaving', async ({ page }) => {
  const { url } = await openSetup(page);
  page.on('dialog', (dialog) => { throw new Error(`Unexpected question: ${dialog.message()}`); });
  const recovery = page.getByLabel('Recovery between races (minutes)');
  await recovery.fill('47');
  await expect(recovery).toBeFocused();
  // Hold the save, so leaving without waiting for it would show.
  let release = () => {};
  let sent = 0;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/events/*/config', async (route) => { sent += 1; await held; await route.continue(); });
  await page.evaluate(() => window.history.back());
  await expect.poll(() => sent).toBe(1);
  await expect(recovery).toBeVisible();
  release();
  await expect(page.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
  const eventId = url.split('/')[2];
  expect((await (await page.request.get(`/api/events/${eventId}`)).json()).config.registration.recoveryMinutes).toBe(47);
});
