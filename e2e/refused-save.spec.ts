// @covers src/web/Builder.tsx
// @covers src/web/saveProblem.ts
// @covers src/web/styles.css
import { expect, test, type Page } from './fixtures';

/* Event setup saves by itself. When the server refuses a save, the page names the field and the reason. */

async function openSetup(page: Page) {
  const org = await (await page.request.post('/api/organizations', { data: { name: 'Refused save cases' } })).json();
  const event = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Refused saves', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles' } })).json();
  await page.goto(`/#/events/${event.id}/setup`);
  return event as { id: string };
}

async function storedEvent(page: Page, eventId: string) {
  return (await (await page.request.get(`/api/events/${eventId}`)).json()).config.event as { name: string; supportEmail?: string };
}

for (const width of [390, 1440]) {
  test(`a refused save names the field and the reason at ${width}px`, { tag: '@smoke' }, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const event = await openSetup(page);
    const email = page.getByLabel('Public support email');
    await email.fill('race@');
    await expect(page.locator('.save')).toContainText('Not saved');
    const detail = page.locator('.save__detail');
    await expect(detail).toBeVisible();
    await expect(detail).toHaveText('Public support email: Enter a public support email address.');
    // The reason stays on screen and wraps, including on a phone, where it used to be hidden.
    expect(await detail.evaluate((el) => {
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.whiteSpace !== 'nowrap' && style.textOverflow !== 'ellipsis';
    })).toBe(true);
    // Nothing is cut off, and the page does not scroll sideways.
    expect(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth || getComputedStyle(el).overflow === 'visible')).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect.poll(async () => (await storedEvent(page, event.id)).supportEmail ?? null).toBe(null);

    await email.fill('race@example.test');
    await expect(page.locator('.save')).toHaveText('All changes saved');
    await expect.poll(async () => (await storedEvent(page, event.id)).supportEmail).toBe('race@example.test');
  });
}

test('a blank event name says to enter a value', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const event = await openSetup(page);
  await page.getByLabel('Event name', { exact: true }).fill('');
  const detail = page.locator('.save__detail');
  await expect(detail).toBeVisible();
  await expect(detail).toHaveText('Event name: Enter a value.');
  await expect.poll(async () => (await storedEvent(page, event.id)).name).toBe('Refused saves');

  await page.getByLabel('Event name', { exact: true }).fill('Named again');
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect.poll(async () => (await storedEvent(page, event.id)).name).toBe('Named again');
});

test('two refused fields name the first and how many remain', async ({ page }) => {
  const event = await openSetup(page);
  await page.getByLabel('Event name', { exact: true }).fill('');
  await page.getByLabel('Public support email').fill('race@');
  const detail = page.locator('.save__detail');
  await expect(detail).toHaveText('Event name: Enter a value. (and 1 more)');
  await expect.poll(async () => (await storedEvent(page, event.id)).name).toBe('Refused saves');
  await expect.poll(async () => (await storedEvent(page, event.id)).supportEmail ?? null).toBe(null);

  await page.getByRole('link', { name: /Review and publish/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Review and publish', level: 2 })).toBeVisible();
  await expect(detail).toHaveText('Event name: Enter a value. (and 1 more)');

  await page.getByRole('link', { name: 'Event setup', exact: true }).click();
  await page.getByLabel('Event name', { exact: true }).fill('Named again');
  await expect(detail).toHaveText('Public support email: Enter a public support email address.');
  await expect.poll(async () => (await storedEvent(page, event.id)).name).toBe('Refused saves');

  await page.getByLabel('Public support email').fill('race@example.test');
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect.poll(async () => {
    const stored = await storedEvent(page, event.id);
    return `${stored.name}|${stored.supportEmail}`;
  }).toBe('Named again|race@example.test');
});
