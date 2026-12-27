// @covers src/web/App.tsx
// @covers src/web/Builder.tsx
// @covers src/web/leaveGuard.ts
import { expect, test, type Page } from './fixtures';

/* Event setup saves by itself. When it cannot, the page names the field, and leaving asks before dropping the edits. */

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
  test(`a refused save names the field, and leaving asks first at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { url, venue } = await openSetup(page);
    await page.getByLabel('Public support email').fill('race@');
    await page.getByLabel('Venue').fill('Example Park');
    await expect(page.locator('.save')).toContainText('Not saved');
    await expect(page.locator('.save__detail')).toBeVisible();
    await expect(page.locator('.save__detail')).toHaveText('Public support email: Enter a public support email address.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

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
