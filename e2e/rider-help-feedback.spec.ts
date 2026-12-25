// @covers src/web/RiderHelp.tsx
// @covers src/server/app.ts
// @covers src/server/db.ts
// @covers src/server/addressLimit.ts
import http from 'node:http';
import pg from 'pg';
import { buildApp } from '../src/server/app';
import { localEmail } from '../src/server/email';
import { fakeAuth } from '../tests/support/auth';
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

// The on-screen refusal is simulated. A real 31st answer would use up the allowance shared by this server.
test('an answer over the address limit is shown as not confirmed', async ({ browser, baseURL }) => {
  const visitor = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const page = await visitor.newPage();
    await page.route('**/api/public/rider-help-feedback', (route) => route.fulfill({
      status: 429,
      headers: { 'Retry-After': '540' },
      json: { error: 'Too many answers from this network. Try again later.' },
    }));
    await page.goto('/#/help');
    const section = page.locator('details').filter({ hasText: 'Help registering a junior rider' });
    await section.locator('summary').click();
    await section.getByRole('button', { name: 'Yes' }).click();
    await expect(section.getByRole('status')).toHaveText('Feedback could not be confirmed.');
    await expect(section.getByRole('button', { name: 'Yes' })).toBeDisabled();
    await expect(section.getByRole('button', { name: 'No' })).toBeDisabled();
  } finally {
    await visitor.close();
  }
});

type FeedbackReply = { status: number; retryAfter: string | null; error: string | null };
type FeedbackTarget = { host: string; port: number; family: 4 | 6; localAddress: string };

/** True when this machine can open a connection from that loopback address. */
function loopbackAddressUsable(target: Omit<FeedbackTarget, 'port'>): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ ...target, port: 1, method: 'GET', timeout: 500 });
    req.on('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'ECONNREFUSED'));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

/** Two loopback addresses on one loopback-only server. Linux has 127.0.0.2; macOS uses the lo0 link-local address. */
async function loopbackPair(): Promise<{ listenHost: string; limited: Omit<FeedbackTarget, 'port'>; other: Omit<FeedbackTarget, 'port'> }> {
  const ipv4 = { host: '127.0.0.1', family: 4 as const, localAddress: '127.0.0.2' };
  if (await loopbackAddressUsable(ipv4)) {
    return { listenHost: '127.0.0.1', limited: { host: '127.0.0.1', family: 4, localAddress: '127.0.0.1' }, other: ipv4 };
  }
  for (const localAddress of ['fe80::1%lo0', 'fe80::1%lo']) {
    const other = { host: '::1', family: 6 as const, localAddress };
    if (await loopbackAddressUsable(other)) {
      return { listenHost: '::1', limited: { host: '::1', family: 6, localAddress: '::1' }, other };
    }
  }
  throw new Error('No second loopback address is available for the feedback limit.');
}

function postFeedback(target: FeedbackTarget, body: object): Promise<FeedbackReply> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.host,
      port: target.port,
      family: target.family,
      localAddress: target.localAddress,
      path: '/api/public/rider-help-feedback',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        const parsed = text ? JSON.parse(text) as { error?: string } : null;
        const retryAfter = res.headers['retry-after'];
        resolve({
          status: res.statusCode ?? 0,
          retryAfter: Array.isArray(retryAfter) ? retryAfter[0] ?? null : retryAfter ?? null,
          error: parsed?.error ?? null,
        });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// The allowance returning after 10 minutes is covered with a test clock in tests/rider-help-feedback.test.ts.
// A private loopback server keeps this from spending the allowance shared by the rest of the suite.
test('the 31st answer from one network address is refused and not counted', { tag: '@smoke' }, async () => {
  const database = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(database.hostname);
  expect(database.pathname).toMatch(/_e2e$/);
  const { app } = buildApp({ databaseUrl: database.toString(), auth: fakeAuth(), email: localEmail() });
  const db = new pg.Client({ connectionString: database.toString() });
  await db.connect();
  const guide = 'checkout-recovery';
  const helpfulCount = async () => Number((await db.query('SELECT helpful_count FROM rider_help_feedback WHERE guide = $1', [guide])).rows[0]?.helpful_count ?? 0);
  try {
    const pair = await loopbackPair();
    await app.listen({ host: pair.listenHost, port: 0 });
    const bound = app.server.address();
    if (!bound || typeof bound === 'string') throw new Error('Feedback limit server did not bind a port');
    const limited = { ...pair.limited, port: bound.port };
    const otherAddress = { ...pair.other, port: bound.port };
    const before = await helpfulCount();
    const ignored = await postFeedback(limited, { guide, helpful: true, orderId: 'fictional-order' });
    expect(ignored.status).toBe(400);
    expect(await helpfulCount()).toBe(before);

    for (let sent = 1; sent <= 30; sent++) {
      const saved = await postFeedback(limited, { guide, helpful: true });
      expect(saved.status, `answer ${sent}`).toBe(204);
      expect(saved.retryAfter).toBeNull();
    }
    expect(await helpfulCount()).toBe(before + 30);

    const refused = await postFeedback(limited, { guide, helpful: true });
    expect(refused.status).toBe(429);
    expect(refused.error).toBe('Too many answers from this network. Try again later.');
    expect(refused.retryAfter).toMatch(/^[1-9]\d*$/);
    expect(Number(refused.retryAfter)).toBeLessThanOrEqual(600);
    expect(await helpfulCount()).toBe(before + 30);

    const other = await postFeedback(otherAddress, { guide, helpful: true });
    expect(other.status).toBe(204);
    expect(await helpfulCount()).toBe(before + 31);
  } finally {
    await Promise.all([app.close(), db.end()]);
  }
});
