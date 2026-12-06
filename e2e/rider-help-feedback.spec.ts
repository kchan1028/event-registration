// @covers src/web/RiderHelp.tsx
// @covers src/server/app.ts
// @covers src/server/db.ts
import pg from 'pg';
import { expect, test } from './fixtures';

test('signed-out feedback adds only to the selected guide totals', async ({ browser, baseURL }) => {
  const database = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(database.hostname);
  expect(database.pathname).toMatch(/_e2e$/);
  const db = new pg.Client({ connectionString: database.toString() });
  const visitor = await browser.newContext({ baseURL, extraHTTPHeaders: {}, viewport: { width: 390, height: 844 } });
  const endpoint = '/api/public/rider-help-feedback';
  await db.connect();
  try {
    const totals = async () => (await db.query('SELECT * FROM rider_help_feedback ORDER BY guide')).rows;
    const before = await totals();
    const count = (guide: string, column: string) => Number(before.find((row) => row.guide === guide)?.[column] ?? 0);
    const page = await visitor.newPage();
    await page.goto('/#/help');
    await expect(page.getByRole('heading', { name: 'Rider help' })).toBeVisible();

    for (const [title, guide, helpful] of [
      ['Help with an interrupted checkout', 'checkout-recovery', true],
      ['Help getting ready for race day', 'race-day-readiness', false],
      ['Help registering a junior rider', 'junior-registration', true],
    ] as const) {
      const section = page.locator('details').filter({ hasText: title });
      await section.locator('summary').click();
      const button = section.getByRole('button', { name: helpful ? 'Yes' : 'No' });
      await button.focus();
      const sent = page.waitForRequest((request) => new URL(request.url()).pathname === endpoint);
      await page.keyboard.press('Enter');
      const request = await sent;
      expect(request.postDataJSON()).toEqual({ guide, helpful });
      expect(await request.headerValue('authorization')).toBeNull();
      expect(await request.headerValue('referer')).toBeNull();
      await expect(section.getByRole('status')).toHaveText('Thanks for your feedback.');
      await expect(button).toBeDisabled();
    }

    const invalid = await visitor.request.post(endpoint, {
      data: { guide: 'checkout-recovery', helpful: true, orderId: 'fictional-order' },
    });
    expect(invalid.status()).toBe(400);
    const answers = [['checkout-recovery', true], ['junior-registration', true], ['race-day-readiness', false]] as const;
    expect(await totals()).toEqual(answers.map(([guide, helpful]) => ({
      guide,
      helpful_count: String(count(guide, 'helpful_count') + Number(helpful)),
      unhelpful_count: String(count(guide, 'unhelpful_count') + Number(!helpful)),
    })));
  } finally {
    await Promise.all([visitor.close(), db.end()]);
  }
});
