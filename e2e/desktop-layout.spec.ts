// @covers src/web/Builder.tsx
// @covers src/web/registrations/Summary.tsx
// @covers src/web/auth.tsx
// @covers src/web/styles.css
import type { Locator } from '@playwright/test';
import { E2E_ORGANIZER, expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

/** How many count cells share each row, from top to bottom. */
async function rowCounts(grid: Locator): Promise<number[]> {
  return grid.locator(':scope > div').evaluateAll((cells) => {
    const byTop = new Map<number, number>();
    for (const cell of cells) {
      const top = Math.round(cell.getBoundingClientRect().top);
      byTop.set(top, (byTop.get(top) ?? 0) + 1);
    }
    return [...byTop.keys()].sort((a, b) => a - b).map((top) => byTop.get(top)!);
  });
}

test('the editor bar keeps to one row and the report counts use the width of the page', { tag: '@smoke' }, async ({ page }) => {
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
    // Laptop widths drop the organization and the signed-in email so the bar can stay one row. A wider window shows both.
    const org = bar.locator('.topbar__org');
    const email = bar.locator('.account__email');
    if (width <= 1600) {
      await expect(org, `organization hidden at ${width}px`).toBeHidden();
      await expect(email, `signed-in email hidden at ${width}px`).toBeHidden();
    } else {
      await expect(org, `organization shown at ${width}px`).toBeVisible();
      await expect(org).toHaveText('Example Cycling Club (demonstration)');
      await expect(email, `signed-in email shown at ${width}px`).toBeVisible();
      await expect(email).toHaveText(E2E_ORGANIZER);
    }
    expect(await rowCounts(counts), `four counts on each row at ${width}px`).toEqual([4, 4]);
  }

  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(bar.locator('.topbar__org'), 'organization hidden at 1600px').toBeHidden();
  await expect(bar.locator('.account__email'), 'signed-in email hidden at 1600px').toBeHidden();
  const brandAtLimit = (await bar.getByRole('link', { name: /^CycleReg/ }).boundingBox())!;
  const signOutAtLimit = (await bar.getByRole('button', { name: 'Sign out' }).boundingBox())!;
  expect(Math.abs(brandAtLimit.y + brandAtLimit.height / 2 - signOutAtLimit.y - signOutAtLimit.height / 2), 'one row at 1600px').toBeLessThan(8);

  await page.setViewportSize({ width: 1601, height: 900 });
  await expect(bar.locator('.topbar__org'), 'organization shown at 1601px').toBeVisible();
  await expect(bar.locator('.topbar__org')).toHaveText('Example Cycling Club (demonstration)');
  await expect(bar.locator('.account__email'), 'signed-in email shown at 1601px').toBeVisible();
  await expect(bar.locator('.account__email')).toHaveText(E2E_ORGANIZER);
  const brandWide = (await bar.getByRole('link', { name: /^CycleReg/ }).boundingBox())!;
  const signOutWide = (await bar.getByRole('button', { name: 'Sign out' }).boundingBox())!;
  expect(Math.abs(brandWide.y + brandWide.height / 2 - signOutWide.y - signOutWide.height / 2), 'one row at 1601px').toBeLessThan(8);

  // Four columns start at 861px. Just below that, the same eight counts are two across and still fill the page.
  await page.setViewportSize({ width: 860, height: 900 });
  expect(Math.abs((await counts.boundingBox())!.width - (await summary.boundingBox())!.width), 'full width at 860px').toBeLessThan(2);
  expect(await rowCounts(counts), 'four rows of two at 860px').toEqual([2, 2, 2, 2]);

  await page.setViewportSize({ width: 861, height: 900 });
  expect(Math.abs((await counts.boundingBox())!.width - (await summary.boundingBox())!.width), 'full width at 861px').toBeLessThan(2);
  expect(await rowCounts(counts), 'two rows of four at 861px').toEqual([4, 4]);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(await rowCounts(counts), 'four rows of two at 390px').toEqual([2, 2, 2, 2]);
});
