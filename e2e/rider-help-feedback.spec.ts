// @covers src/web/RiderHelp.tsx
// @covers src/server/app.ts
// @covers src/server/db.ts
// @covers src/server/addressLimit.ts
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

test('a guide accepts one answer and says when feedback cannot be confirmed', { tag: '@smoke' }, async ({ browser, baseURL }) => {
  const visitor = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const page = await visitor.newPage();
    let calls = 0;
    await page.route('**/api/public/rider-help-feedback', async (route) => {
      calls += 1;
      await route.fulfill({ status: 500, body: '' });
    });
    await page.goto('/#/help');
    const section = page.locator('details').filter({ hasText: 'Help with an interrupted checkout' });
    await section.locator('summary').click();
    await expect(section.getByRole('group', { name: 'Was this helpful?' })).toBeVisible();
    await section.getByRole('button', { name: 'No' }).click();
    await expect(section.getByRole('status')).toHaveText('Feedback could not be confirmed.');
    await expect(section.getByRole('button', { name: 'Yes' })).toBeDisabled();
    await expect(section.getByRole('button', { name: 'No' })).toBeDisabled();
    expect(calls).toBe(1);

    const other = page.locator('details').filter({ hasText: 'Help getting ready for race day' });
    await other.locator('summary').click();
    await expect(other.getByRole('button', { name: 'Yes' })).toBeEnabled();
    await expect(other.getByRole('status')).toHaveText('');
  } finally {
    await visitor.close();
  }
});

test('the feedback endpoint refuses unknown guides and non-boolean answers', async ({ browser, baseURL }) => {
  const visitor = await browser.newContext({ baseURL });
  try {
    const endpoint = '/api/public/rider-help-feedback';
    for (const data of [
      { guide: 'refund-policy', helpful: true },
      { guide: 'checkout-recovery', helpful: 'yes' },
      { guide: 'checkout-recovery' },
      { helpful: false },
    ]) {
      expect((await visitor.request.post(endpoint, { data })).status(), JSON.stringify(data)).toBe(400);
    }
    expect((await visitor.request.post(endpoint, { data: { guide: 'junior-registration', helpful: false } })).status()).toBe(204);
  } finally {
    await visitor.close();
  }
});

test('feedback shows sending while in flight and reports a network failure', async ({ browser, baseURL }) => {
  const visitor = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const page = await visitor.newPage();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/public/rider-help-feedback', async (route) => {
      await held;
      await route.abort('failed');
    });
    await page.goto('/#/help');
    const section = page.locator('details').filter({ hasText: 'Help registering a junior rider' });
    await section.locator('summary').click();
    await section.getByRole('button', { name: 'Yes' }).click();
    await expect(section.getByRole('status')).toHaveText('Sending feedback…');
    await expect(section.getByRole('button', { name: 'Yes' })).toBeDisabled();
    await expect(section.getByRole('button', { name: 'No' })).toBeDisabled();
    release();
    await expect(section.getByRole('status')).toHaveText('Feedback could not be confirmed.');
    await expect(section.getByRole('button', { name: 'Yes' })).toBeDisabled();
  } finally {
    await visitor.close();
  }
});

// Stays last in this file. The server allows 30 answers per address, and this test uses whatever remains.
test('one network address can answer 30 times and the next answer is not counted', { tag: '@smoke' }, async ({ browser, baseURL }) => {
  const database = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(database.hostname);
  expect(database.pathname).toMatch(/_e2e$/);
  const db = new pg.Client({ connectionString: database.toString() });
  const visitor = await browser.newContext({ baseURL, extraHTTPHeaders: {}, viewport: { width: 390, height: 844 } });
  const endpoint = '/api/public/rider-help-feedback';
  await db.connect();
  try {
    const counted = async () => {
      const rows = (await db.query('SELECT helpful_count, unhelpful_count FROM rider_help_feedback')).rows;
      return rows.reduce((sum, row) => sum + Number(row.helpful_count) + Number(row.unhelpful_count), 0);
    };
    const send = (data: object) => visitor.request.post(endpoint, { data });
    const before = await counted();
    expect(before).toBeLessThanOrEqual(30);
    expect((await send({ guide: 'checkout-recovery' })).status()).toBe(400);
    expect(await counted()).toBe(before);

    for (let i = 0; i < 30 - before; i++) expect((await send({ guide: 'checkout-recovery', helpful: true })).status()).toBe(204);
    expect(await counted()).toBe(30);

    const refused = await send({ guide: 'race-day-readiness', helpful: false });
    expect(refused.status()).toBe(429);
    expect(await refused.json()).toEqual({ error: 'Too many answers from this network. Try again later.' });
    const retryAfter = Number(refused.headers()['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(600);
    expect(await counted()).toBe(30);
    expect((await send({ guide: 'not-a-guide', helpful: true })).status()).toBe(400);
    expect(await counted()).toBe(30);

    const page = await visitor.newPage();
    await page.goto('/#/help');
    const section = page.locator('details').filter({ hasText: 'Help registering a junior rider' });
    await section.locator('summary').click();
    const posted = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint);
    await section.getByRole('button', { name: 'Yes' }).click();
    const response = await posted;
    expect(response.status()).toBe(429);
    expect(Number(response.headers()['retry-after'])).toBeGreaterThan(0);
    await expect(section.getByRole('status')).toHaveText('Feedback could not be confirmed.');
    await expect(section.getByRole('button', { name: 'Yes' })).toBeDisabled();
    await expect(section.getByRole('button', { name: 'No' })).toBeDisabled();
    expect(await counted()).toBe(30);
  } finally {
    await Promise.all([visitor.close(), db.end()]);
  }
});
