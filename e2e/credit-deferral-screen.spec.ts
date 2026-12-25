// @covers src/web/CreditDeferral.tsx
// @covers src/web/Register.tsx
// @covers src/web/api.ts
import type { Browser, Page } from '@playwright/test';
import { formatDate, formatDollars } from '../src/shared/format';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

const ACKNOWLEDGEMENT = 'I understand this credit does not reserve a place in a later event.';
const STATUS_URL = '**/api/rider/order-entries/*/demo-credit-deferral-requests';

type DemoConfig = {
  categories: { id: string; name: string; timingCode: string }[];
  registration: { waiverVersion: string; bundles: { id: string; name: string }[] };
};

async function publishedDeferral(page: Page, deferrals = true) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  if (deferrals) draft.config.registration.directDeferralsEnabled = true;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json() as { config: DemoConfig };
  return { eventId, eventUrl, config };
}

async function payCategories(page: Page, eventId: string, config: DemoConfig, label: string, timingCodes: string[], bundleId?: string, creditId?: string, accountEmail?: string) {
  const email = accountEmail ?? `${label}-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: `${label}-${eventId}`.slice(0, 64),
    selfRegistrationConfirmed: true,
    categoryIds: timingCodes.map((code) => {
      const category = config.categories.find((row) => row.timingCode === code);
      if (!category) throw new Error(`Missing ${code}`);
      return category.id;
    }),
    ...(bundleId ? { bundleIntent: bundleId } : {}),
    ...(creditId ? { creditId } : {}),
    rider: {
      firstName: 'Sam', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Sam Fictional', signerRole: 'rider' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const { id: orderId } = await created.json() as { id: string };
  const paid = await page.request.post(`/api/orders/${orderId}/payment`, {
    headers,
    data: { attemptId: `${label}-paid-${orderId}`.slice(0, 64), outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  const order = await paid.json() as {
    entries: { id: string; amountPaidCents: number }[];
    quote: { bundle: { id: string } | null };
  };
  return { email, headers, orderId, order };
}

async function openRider(browser: Browser, baseURL: string | undefined, email: string, headers: Record<string, string>) {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 900 }, extraHTTPHeaders: headers });
  await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
  return { context, rider: await context.newPage() };
}

async function expectNoDeferralOffer(rider: Page, orderId: string, entryId: string, categoryName: string, reason: string, entryCents: number) {
  // A failed status read also hides the control, so wait for the ineligible payload before checking the button.
  const seen = rider.waitForResponse((res) => res.request().method() === 'GET' && res.url().includes(`/order-entries/${entryId}/demo-credit-deferral-requests`) && res.ok());
  await rider.goto(`/#/orders/${orderId}`);
  expect(await (await seen).json()).toEqual({ status: 'none', eligible: false, entryCents, reason });
  await expect(rider.getByRole('heading', { name: 'Demo receipt' })).toBeVisible();
  await expect(rider.getByRole('button', { name: `Ask to withdraw from ${categoryName}` })).toBeVisible();
  // The receipt has rendered the ineligible answer for this entry before the button's absence is checked.
  await expect(rider.locator('[data-credit-deferral="unavailable"]')).toHaveCount(1);
  await expect(rider.getByRole('button', { name: `Ask to defer ${categoryName} as credit` })).toHaveCount(0);
}

test('a rider defers a paid entry as credit only after ticking the no-place acknowledgement', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.directDeferralsEnabled = true;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const category = config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  const email = `defer-screen-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
    clientRequestId: `defer-screen-${eventId}`.slice(0, 64), selfRegistrationConfirmed: true, categoryIds: [category.id],
    rider: {
      firstName: 'Sam', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
      competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Sam Fictional', signerRole: 'rider' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const { id: orderId } = await created.json();
  const paid = await page.request.post(`/api/orders/${orderId}/payment`, { headers, data: { attemptId: `defer-screen-paid-${orderId}`, outcome: 'success' } });
  expect(paid.status()).toBe(200);
  const amount = (await paid.json()).entries[0].amountPaidCents as number;

  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 900 }, extraHTTPHeaders: headers });
  await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
  const rider = await context.newPage();
  try {
    await rider.goto(`/#/orders/${orderId}`);
    await rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` }).click();
    const panel = rider.getByRole('group', { name: `Defer ${category.name} as credit` });
    await expect(panel).toContainText('expires 12 months after approval');
    await expect(panel).toContainText(`you receive ${formatDollars(amount)} in credit`);
    const send = panel.getByRole('button', { name: 'Send request' });
    const acknowledgement = panel.getByLabel(ACKNOWLEDGEMENT);
    await expect(send).toBeDisabled();
    await acknowledgement.check();
    await expect(send).toBeEnabled();
    await acknowledgement.uncheck();
    await expect(send).toBeDisabled();
    await acknowledgement.check();
    await send.click();
    await expect(rider.getByRole('status').filter({ hasText: 'The organizer has not decided yet' })).toBeVisible();

    const [request] = await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json();
    const approved = await page.request.post(`${eventUrl}/demo-credit-deferral-requests/${request.id}/approve`, { data: { confirmNoSuitablePlace: true } });
    const approvedText = await approved.text();
    expect(approved.status(), approvedText).toBe(200);
    const { expiresAt } = JSON.parse(approvedText) as { expiresAt: string };
    await rider.reload();
    const credited = rider.getByRole('status').filter({ hasText: 'Deferred as credit' });
    await expect(rider.getByText(`Deferred as credit: ${formatDollars(amount)} toward a later event by this organizer`, { exact: false })).toBeVisible();
    await expect(credited).toContainText('usable until');
    await expect(credited).toHaveText(`Deferred as credit: ${formatDollars(amount)} toward a later event by this organizer, usable until ${formatDate(expiresAt.slice(0, 10))} UTC.`);
  } finally {
    await context.close();
  }
});

test('a sent credit deferral stays waiting when the later status read fails', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId, eventUrl, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const { email, headers, orderId, order } = await payCategories(page, eventId, config, 'defer-status-fail', ['RR-M35-34']);
  const entry = order.entries[0];
  const { context, rider } = await openRider(browser, baseURL, email, headers);
  let posted = false;
  let releasePost = () => {};
  const postHeld = new Promise<void>((resolve) => { releasePost = resolve; });
  await rider.route(STATUS_URL, async (route) => {
    if (route.request().method() === 'POST') {
      posted = true;
      await postHeld;
      await route.continue();
      return;
    }
    if (route.request().method() === 'GET' && posted) {
      await route.fulfill({ status: 503, json: { error: 'Temporary failure' } });
      return;
    }
    await route.continue();
  });
  try {
    await rider.goto(`/#/orders/${orderId}`);
    await rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` }).click();
    const panel = rider.getByRole('group', { name: `Defer ${category.name} as credit` });
    await panel.getByLabel(ACKNOWLEDGEMENT).check();
    const failedRead = rider.waitForResponse((res) => res.request().method() === 'GET' && res.status() === 503 && res.url().includes('/demo-credit-deferral-requests'));
    await panel.getByRole('button', { name: 'Send request' }).click();
    await expect(panel.getByRole('button', { name: 'Sending…' })).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    releasePost();
    await failedRead;
    await rider.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
    }));
    const waiting = rider.getByRole('status').filter({ hasText: 'The organizer has not decided yet' });
    await expect(waiting).toHaveText(`You asked to defer ${category.name} as credit. The organizer has not decided yet, and this entry still races until they do.`);
    await expect(rider.getByRole('alert')).toHaveCount(0);
    await expect(rider.getByRole('button', { name: 'Send request' })).toHaveCount(0);
    await expect(rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` })).toHaveCount(0);
    expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([
      expect.objectContaining({ sourceEntryId: entry.id, entryCents: entry.amountPaidCents }),
    ]);
  } finally {
    releasePost();
    await context.close();
  }
});

test('a lost credit deferral response shows the saved request instead of an error', async ({ page, browser, baseURL }) => {
  const { eventId, eventUrl, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const { email, headers, orderId, order } = await payCategories(page, eventId, config, 'defer-lost-response', ['RR-M35-34']);
  const entry = order.entries[0];
  const { context, rider } = await openRider(browser, baseURL, email, headers);
  await rider.route(STATUS_URL, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    // The server saved the request; the browser never receives that response.
    const saved = await route.fetch();
    expect(saved.status()).toBe(201);
    await route.abort('failed');
  });
  try {
    await rider.goto(`/#/orders/${orderId}`);
    await rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` }).click();
    const panel = rider.getByRole('group', { name: `Defer ${category.name} as credit` });
    await panel.getByLabel(ACKNOWLEDGEMENT).check();
    await panel.getByRole('button', { name: 'Send request' }).click();
    await expect(rider.getByRole('status').filter({ hasText: 'not decided yet' })).toHaveText(`You asked to defer ${category.name} as credit. The organizer has not decided yet, and this entry still races until they do.`);
    await expect(rider.getByRole('alert')).toHaveCount(0);
    await expect(rider.getByRole('button', { name: 'Send request' })).toHaveCount(0);
    await expect(rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` })).toHaveCount(0);
    expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([
      expect.objectContaining({ sourceEntryId: entry.id, entryCents: entry.amountPaidCents }),
    ]);
  } finally {
    await context.close();
  }
});

test('a refused credit deferral stops offering the request once the entry is no longer eligible', async ({ page, browser, baseURL }) => {
  const { eventId, eventUrl, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const paid = await payCategories(page, eventId, config, 'defer-became-ineligible', ['RR-M35-34']);
  const entry = paid.order.entries[0];
  const { context, rider } = await openRider(browser, baseURL, paid.email, paid.headers);
  const blocked = 'The rider has an open withdrawal or transfer request for this entry. Resolve it first.';
  try {
    await rider.goto(`/#/orders/${paid.orderId}`);
    await rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` }).click();
    const panel = rider.getByRole('group', { name: `Defer ${category.name} as credit` });
    await panel.getByLabel(ACKNOWLEDGEMENT).check();
    const preview = await page.request.get(`/api/rider/order-entries/${entry.id}/withdrawal`, { headers: paid.headers });
    const previewText = await preview.text();
    expect(preview.status(), previewText).toBe(200);
    const shown = (JSON.parse(previewText) as { preview: { categoryId: string; entitlement: { returnAs: string; amountCents: number } | null } }).preview;
    const withdrawal = await page.request.post(`/api/rider/order-entries/${entry.id}/withdrawal-requests`, {
      headers: paid.headers,
      data: {
        clientRequestId: `defer-became-ineligible-${entry.id}`.slice(0, 64),
        reason: 'Fictional change of plans',
        expectedCategoryId: shown.categoryId,
        expectedReturnAs: shown.entitlement?.returnAs ?? null,
        expectedAmountCents: shown.entitlement?.amountCents ?? null,
      },
    });
    expect(withdrawal.status(), await withdrawal.text()).toBe(201);
    await panel.getByRole('button', { name: 'Send request' }).click();
    const unavailable = rider.locator('[data-credit-deferral="unavailable"]');
    await expect(unavailable).toHaveText(blocked);
    await expect(unavailable).toHaveRole('alert');
    await expect(rider.getByRole('group', { name: `Defer ${category.name} as credit` })).toHaveCount(0);
    await expect(rider.getByRole('button', { name: 'Send request' })).toHaveCount(0);
    await expect(rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` })).toHaveCount(0);
    await expect(rider.getByRole('status').filter({ hasText: 'not decided yet' })).toHaveCount(0);
    expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([]);
  } finally {
    await context.close();
  }
});

test('a refused credit deferral send shows the error and leaves Send request available', async ({ page, browser, baseURL }) => {
  const { eventId, eventUrl, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const { email, headers, orderId } = await payCategories(page, eventId, config, 'defer-send-fail', ['RR-M35-34']);
  const { context, rider } = await openRider(browser, baseURL, email, headers);
  await rider.route(STATUS_URL, async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 409, json: { error: 'This purchase did not allow deferral.' } });
      return;
    }
    await route.continue();
  });
  try {
    await rider.goto(`/#/orders/${orderId}`);
    await rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` }).click();
    const panel = rider.getByRole('group', { name: `Defer ${category.name} as credit` });
    await panel.getByLabel(ACKNOWLEDGEMENT).check();
    const send = panel.getByRole('button', { name: 'Send request' });
    await send.click();
    await expect(panel.getByRole('alert')).toHaveText('This purchase did not allow deferral.');
    await expect(send).toBeEnabled();
    await expect(rider.getByRole('status').filter({ hasText: 'The organizer has not decided yet' })).toHaveCount(0);
    expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([]);
  } finally {
    await context.close();
  }
});

test('cancel closes the credit deferral panel without sending, and a decline shows only the decision', async ({ page, browser, baseURL }) => {
  const { eventId, eventUrl, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const cancelled = await payCategories(page, eventId, config, 'defer-cancel', ['RR-M35-34']);
  const declined = await payCategories(page, eventId, config, 'defer-declined', ['RR-M35-34']);
  const asked = await page.request.post(`/api/rider/order-entries/${declined.order.entries[0].id}/demo-credit-deferral-requests`, {
    headers: declined.headers,
    data: { expectedEntryCents: declined.order.entries[0].amountPaidCents, acknowledgeCreditOnly: true },
  });
  const askedText = await asked.text();
  expect(asked.status(), askedText).toBe(201);
  const requestId = (JSON.parse(askedText) as { id: string }).id;
  const decision = await page.request.post(`${eventUrl}/demo-credit-deferral-requests/${requestId}/decline`, {
    data: { reason: 'No credit for this fictional entry' },
  });
  expect(decision.status(), await decision.text()).toBe(200);

  const cancelContext = await openRider(browser, baseURL, cancelled.email, cancelled.headers);
  try {
    await cancelContext.rider.goto(`/#/orders/${cancelled.orderId}`);
    await cancelContext.rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` }).click();
    const panel = cancelContext.rider.getByRole('group', { name: `Defer ${category.name} as credit` });
    await panel.getByLabel(ACKNOWLEDGEMENT).check();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    const ask = cancelContext.rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` });
    await expect(ask).toBeVisible();
    await ask.click();
    const reopened = cancelContext.rider.getByRole('group', { name: `Defer ${category.name} as credit` });
    await expect(reopened.getByRole('button', { name: 'Send request' })).toBeDisabled();
    await expect(reopened.getByLabel(ACKNOWLEDGEMENT)).not.toBeChecked();
    expect(await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json()).toEqual([]);
  } finally {
    await cancelContext.context.close();
  }

  const declinedContext = await openRider(browser, baseURL, declined.email, declined.headers);
  try {
    await declinedContext.rider.goto(`/#/orders/${declined.orderId}`);
    await expect(declinedContext.rider.getByRole('status').filter({ hasText: 'declined' })).toHaveText(`The organizer declined your request to defer ${category.name} as credit.`);
    await expect(declinedContext.rider.getByRole('button', { name: /Ask to defer .* as credit/ })).toHaveCount(0);
    await expect(declinedContext.rider.getByRole('button', { name: 'Send request' })).toHaveCount(0);
  } finally {
    await declinedContext.context.close();
  }
});

test('a failed status read says so and can be retried, while a refused read stays hidden', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const { orderId, order, email, headers } = await payCategories(page, eventId, config, 'defer-failed-read', ['RR-M35-34']);
  const entry = order.entries[0];
  const asked = await page.request.post(`/api/rider/order-entries/${entry.id}/demo-credit-deferral-requests`, {
    headers, data: { expectedEntryCents: entry.amountPaidCents, acknowledgeCreditOnly: true },
  });
  expect(asked.status(), await asked.text()).toBe(201);

  const { context, rider } = await openRider(browser, baseURL, email, headers);
  try {
    await rider.route(STATUS_URL, (route) => route.fulfill({ status: 503, json: { error: 'Fictional temporary failure.' } }));
    await rider.goto(`/#/orders/${orderId}`);
    const problem = rider.getByRole('alert').filter({ hasText: 'Credit deferral status' });
    await expect(problem).toHaveText(`Credit deferral status for ${category.name} could not load. Fictional temporary failure.`);
    await rider.unroute(STATUS_URL);
    await rider.getByRole('button', { name: `Try again to load credit deferral status for ${category.name}` }).click();
    await expect(rider.getByRole('status').filter({ hasText: `You asked to defer ${category.name} as credit.` })).toBeVisible();
    await expect(problem).toHaveCount(0);

    // A retry that is refused clears the earlier failure instead of leaving it on the receipt.
    let refuse = false;
    await rider.route(STATUS_URL, (route) => route.fulfill(refuse
      ? { status: 404, json: { error: 'Credit deferral is unavailable.' } }
      : { status: 503, json: { error: 'Fictional temporary failure.' } }));
    await rider.reload();
    await expect(problem).toBeVisible();
    refuse = true;
    await rider.getByRole('button', { name: `Try again to load credit deferral status for ${category.name}` }).click();
    await expect(problem).toHaveCount(0);
    await expect(rider.getByRole('button', { name: /Try again to load credit deferral status/ })).toHaveCount(0);
    await rider.unroute(STATUS_URL);

    const refused = rider.waitForResponse((response) => response.url().endsWith('/demo-credit-deferral-requests') && response.status() === 404);
    await rider.route(STATUS_URL, (route) => route.fulfill({ status: 404, json: { error: 'Credit deferral is unavailable.' } }));
    await rider.reload();
    await refused;
    await expect(rider.getByText(category.name).first()).toBeVisible();
    await expect(problem).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('a package receipt and a withdrawn entry do not offer a new credit deferral', async ({ page, browser, baseURL }) => {
  const { eventId, config } = await publishedDeferral(page);
  const bundle = config.registration.bundles[0];
  const packaged = await payCategories(page, eventId, config, 'defer-package-screen', ['RR-M35-34', 'CR-M35-34'], bundle.id);
  expect(packaged.order.quote.bundle).toMatchObject({ id: bundle.id });
  const withdrawn = await payCategories(page, eventId, config, 'defer-withdrawn-screen', ['RR-M35-34']);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const { context, rider } = await openRider(browser, baseURL, withdrawn.email, withdrawn.headers);
  try {
    await rider.goto(`/#/orders/${withdrawn.orderId}`);
    const ask = rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` });
    await expect(ask).toBeVisible();
    const removed = await page.request.post(`/api/order-entries/${withdrawn.order.entries[0].id}/withdraw`, {
      data: { reason: 'Fictional organizer withdrawal' },
    });
    expect(removed.status(), await removed.text()).toBe(200);
    await rider.reload();
    await expect(rider.getByText('Withdrawn by the organizer. This entry no longer races.')).toBeVisible();
    await expect(ask).toHaveCount(0);
    await expect(rider.getByRole('status').filter({ hasText: 'defer' })).toHaveCount(0);
  } finally {
    await context.close();
  }

  const packageContext = await openRider(browser, baseURL, packaged.email, packaged.headers);
  try {
    await packageContext.rider.goto(`/#/orders/${packaged.orderId}`);
    await expect(packageContext.rider.getByRole('heading', { name: 'Demo receipt' })).toBeVisible();
    await expect(packageContext.rider.getByRole('button', { name: /Ask to defer .* as credit/ })).toHaveCount(0);
  } finally {
    await packageContext.context.close();
  }
});

test('a failed status read before any request does not offer credit deferral', async ({ page, browser, baseURL }) => {
  const { eventId, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const { email, headers, orderId } = await payCategories(page, eventId, config, 'defer-status-hidden', ['RR-M35-34']);
  const { context, rider } = await openRider(browser, baseURL, email, headers);
  await rider.route(STATUS_URL, async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 503, json: { error: 'Temporary failure' } });
      return;
    }
    await route.continue();
  });
  try {
    // Wait for the intercepted status read to come back 503 before checking that no request is offered.
    const failedRead = rider.waitForResponse((res) => res.request().method() === 'GET' && res.url().includes('/demo-credit-deferral-requests') && res.status() === 503);
    await rider.goto(`/#/orders/${orderId}`);
    await failedRead;
    await expect(rider.getByRole('heading', { name: 'Demo receipt' })).toBeVisible();
    await expect(rider.getByText(category.name).first()).toBeVisible();
    // The withdrawal control on the same entry renders after its own load, so the page has processed this entry's reads.
    await expect(rider.getByRole('button', { name: `Ask to withdraw from ${category.name}` })).toBeVisible();
    await expect(rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('the receipt hides credit deferral when the event does not allow it', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId, config } = await publishedDeferral(page, false);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const paid = await payCategories(page, eventId, config, 'defer-closed-screen', ['RR-M35-34']);
  expect(paid.order.entries[0].amountPaidCents).toBeGreaterThan(0);
  const { context, rider } = await openRider(browser, baseURL, paid.email, paid.headers);
  try {
    await expectNoDeferralOffer(rider, paid.orderId, paid.order.entries[0].id, category.name, 'This purchase did not allow deferral.', paid.order.entries[0].amountPaidCents);
  } finally {
    await context.close();
  }
});

test('a credit-funded receipt hides credit deferral even though the entry still shows a paid amount', async ({ page, browser, baseURL }) => {
  const { eventId, eventUrl, config } = await publishedDeferral(page);
  const source = await payCategories(page, eventId, config, 'defer-credit-source', ['RR-M35-34']);
  const issued = await page.request.post(`${eventUrl}/demo-credits`, {
    data: {
      requestId: `defer-screen-grant-${eventId}`.slice(0, 120),
      recipientOrderId: source.orderId,
      cents: source.order.entries[0].amountPaidCents,
      expiresAt: '2030-10-01T00:00:00Z',
      reason: 'Fictional credit for a later purchase',
    },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const creditId = (await issued.json() as { id: string }).id;
  const funded = await payCategories(page, eventId, config, 'defer-credit-funded', ['RR-D23'], undefined, creditId, source.email);
  expect(funded.order.entries[0].amountPaidCents).toBeGreaterThan(0);
  const category = config.categories.find((row) => row.timingCode === 'RR-D23')!;
  const { context, rider } = await openRider(browser, baseURL, funded.email, funded.headers);
  try {
    await expectNoDeferralOffer(
      rider, funded.orderId, funded.order.entries[0].id, category.name,
      'This purchase used credit or a deferral. Settle it through that workflow instead.',
      funded.order.entries[0].amountPaidCents,
    );
  } finally {
    await context.close();
  }
});

test('a pending credit deferral stops saying the entry still races once the organizer withdraws it', async ({ page, browser, baseURL }) => {
  const { eventId, config } = await publishedDeferral(page);
  const category = config.categories.find((row) => row.timingCode === 'RR-M35-34')!;
  const paid = await payCategories(page, eventId, config, 'defer-pending-withdrawn', ['RR-M35-34']);
  const entry = paid.order.entries[0];
  const asked = await page.request.post(`/api/rider/order-entries/${entry.id}/demo-credit-deferral-requests`, {
    headers: paid.headers,
    data: { expectedEntryCents: entry.amountPaidCents, acknowledgeCreditOnly: true },
  });
  expect(asked.status(), await asked.text()).toBe(201);
  const removed = await page.request.post(`/api/order-entries/${entry.id}/withdraw`, {
    data: { reason: 'Fictional organizer withdrawal' },
  });
  expect(removed.status(), await removed.text()).toBe(200);
  const { context, rider } = await openRider(browser, baseURL, paid.email, paid.headers);
  try {
    await rider.goto(`/#/orders/${paid.orderId}`);
    await expect(rider.getByText('Withdrawn by the organizer. This entry no longer races.')).toBeVisible();
    await expect(rider.getByRole('status').filter({ hasText: 'not decided yet' })).toHaveText(`You asked to defer ${category.name} as credit. The organizer has not decided yet.`);
    await expect(rider.getByRole('button', { name: `Ask to defer ${category.name} as credit` })).toHaveCount(0);
  } finally {
    await context.close();
  }
});
