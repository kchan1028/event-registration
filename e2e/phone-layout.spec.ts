// @covers src/web/Builder.tsx
// @covers src/web/CheckIn.tsx
// @covers src/web/styles.css
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

for (const width of [320, 390]) {
  test(`the rider search is on the first screen of check-in at ${width}px`, { tag: '@smoke' }, async ({ page }) => {
    await page.setViewportSize({ width, height: 664 }); // A phone with its browser bars showing.
    const { eventId } = await (await page.request.post('/api/demo')).json();
    await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true });
    await page.goto(`/#/events/${eventId}/check-in`);
    const search = page.getByRole('searchbox', { name: 'Find a rider' });
    await expect(search).toBeVisible();
    await page.screenshot({ path: `test-results/phone-checkin-${width}.png` });
    expect(await page.evaluate(() => scrollY)).toBe(0);
    // Even with the example-data banner and the bib-range warning above it. The warning reads as one paragraph.
    await expect(page.locator('.ci__notice > span')).toContainText('Set one under Bib ranges for riders');
    await expect(search).toBeInViewport({ ratio: 1 });
    // Fonts differ between devices, so leave room for a line of text to wrap.
    const box = (await search.boundingBox())!;
    expect(box.y + box.height).toBeLessThan(620);
    const bar = page.locator('.ci__bar');
    const title = bar.locator('.ci__title');
    const theme = bar.getByRole('button', { name: /^Theme:/ });
    const titleBox = (await title.boundingBox())!;
    const themeBox = (await theme.boundingBox())!;
    const themeMid = themeBox.y + themeBox.height / 2;
    // The theme button shares the title row, so it never takes a row of its own above the search.
    expect(themeMid).toBeGreaterThanOrEqual(titleBox.y);
    expect(themeMid).toBeLessThanOrEqual(titleBox.y + titleBox.height);
    expect(themeBox.x).toBeGreaterThan(titleBox.x);
    expect(themeBox.y + themeBox.height).toBeLessThanOrEqual(box.y);
    // The counts are smaller, not gone.
    for (const label of ['Riders', 'Checked in', 'Blocked', 'Bibs assigned', 'Median check-in']) {
      await expect(page.locator('.stat-grid dt', { hasText: label }).first()).toBeInViewport();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });

  test(`the event menu shows the open section at ${width}px`, { tag: '@smoke' }, async ({ page }) => {
    await page.setViewportSize({ width, height: 664 });
    const { eventId } = await (await page.request.post('/api/demo')).json();
    const menu = page.getByRole('navigation', { name: 'Event sections' });
    const open = menu.locator('[aria-current="page"]');
    await page.goto(`/#/events/${eventId}/publish`);
    await expect(open).toContainText('Review and publish');
    await expect(open).toBeInViewport({ ratio: 0.9 });
    expect(await page.evaluate(() => scrollY)).toBe(0);
    await page.screenshot({ path: `test-results/phone-menu-${width}.png` });
    // Moving to another section by its address brings that one in, in either direction.
    await page.goto(`/#/events/${eventId}/pools`);
    await expect(open).toContainText('Shared capacity pools');
    await expect(open).toBeInViewport({ ratio: 0.9 });
    expect(await page.evaluate(() => scrollY)).toBe(0);
    await page.goto(`/#/events/${eventId}/setup`);
    await expect(open).toHaveText('Event setup');
    await expect(open).toBeInViewport({ ratio: 0.9 });
    expect(await page.evaluate(() => scrollY)).toBe(0);
  });
}
