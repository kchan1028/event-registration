// @covers src/web/Builder.tsx
// @covers src/web/registrations/Summary.tsx
// @covers src/web/styles.css
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('the editor bar keeps to one row and the report counts use the width of the page', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true });
  // Unpublished changes give the longest status label.
  const event = await (await page.request.get(`/api/events/${eventId}`)).json();
  event.config.event.venue = 'Fictional Park';
  expect((await page.request.put(`/api/events/${eventId}/config`, { data: { revision: event.revision, config: event.config } })).status()).toBe(200);
  await page.goto(`/#/events/${eventId}/reports`);
  const bar = page.locator('.topbar');
  await expect(bar).toContainText('Published v1 · draft has changes');
  const summary = page.locator('.reg-summary');
  const counts = summary.locator('.stat-grid');
  await expect(counts).toBeVisible();

  for (const width of [1280, 1440, 1680]) {
    await page.setViewportSize({ width, height: 900 });
    const brand = (await bar.getByRole('link', { name: /^CycleReg/ }).boundingBox())!;
    const signOut = (await bar.getByRole('button', { name: 'Sign out' }).boundingBox())!;
    expect(Math.abs(brand.y + brand.height / 2 - signOut.y - signOut.height / 2), `one row at ${width}px`).toBeLessThan(8);
    expect(Math.abs((await counts.boundingBox())!.width - (await summary.boundingBox())!.width), `full width at ${width}px`).toBeLessThan(2);
    const tops = await counts.locator(':scope > div').evaluateAll((cells) => cells.map((cell) => Math.round(cell.getBoundingClientRect().top)));
    expect(tops).toHaveLength(8);
    expect(new Set(tops).size, `two full rows at ${width}px`).toBe(2);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
