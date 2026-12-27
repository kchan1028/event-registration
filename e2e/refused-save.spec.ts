// @covers src/web/Builder.tsx
// @covers src/web/saveProblem.ts
import { expect, test } from './fixtures';

/* Event setup saves by itself. When the server refuses a save, the page names the field and the reason. */

for (const width of [390, 1440]) {
  test(`a refused save names the field and the reason at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const org = await (await page.request.post('/api/organizations', { data: { name: 'Refused save cases' } })).json();
    const event = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Refused saves', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles' } })).json();
    await page.goto(`/#/events/${event.id}/setup`);
    const email = page.getByLabel('Public support email');
    await email.fill('race@');
    await expect(page.locator('.save')).toContainText('Not saved');
    const detail = page.locator('.save__detail');
    await expect(detail).toBeVisible();
    await expect(detail).toHaveText('Public support email: Enter a public support email address.');
    // Nothing is cut off, and the page does not scroll sideways.
    expect(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth || getComputedStyle(el).overflow === 'visible')).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    await email.fill('race@example.test');
    await expect(page.locator('.save')).toHaveText('All changes saved');
  });
}
