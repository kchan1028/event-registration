// @covers src/web/TransferAccept.tsx
// @covers src/web/Register.tsx
// @covers src/web/App.tsx
// @covers src/web/EventSettings.tsx
// @covers src/web/api.ts
import type { Browser, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

type DemoCategory = {
  id: string;
  name: string;
  timingCode: string;
  questions?: { id: string; label: string; required: boolean; options: string[] }[];
  addendum?: { title: string; text: string } | null;
};
type DemoConfig = { categories: DemoCategory[]; registration: { waiverVersion: string; waiverText?: string } };

async function openAs(browser: Browser, baseURL: string | undefined, email: string) {
  const headers = { Authorization: `Bearer test:${email}` };
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 900 }, extraHTTPHeaders: headers });
  await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
  return { context, page: await context.newPage(), headers };
}

test('a rider creates a transfer link on the receipt and the named rider takes the registration over', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const created = await page.request.post('/api/demo');
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.riderTransfersEnabled = true;
  for (const c of draft.config.categories) c.registration = { opensAt: '2020-01-01T00:00', closesAt: null };
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json() as { config: DemoConfig };
  const road = config.categories.find((c) => c.timingCode === 'RR-M35-34')!;

  const senderEmail = `screen-sender-${eventId}@example.test`;
  const recipientEmail = `screen-recipient-${eventId}@example.test`;
  const sender = await openAs(browser, baseURL, senderEmail);
  const placed = await sender.page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `screen-${eventId}`.slice(0, 64), selfRegistrationConfirmed: true, categoryIds: [road.id],
    rider: { firstName: 'Sender', lastName: 'Rider', email: senderEmail, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0101' } },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Sender Rider', signerRole: 'rider' },
  } });
  expect(placed.status(), await placed.text()).toBe(201);
  const orderId = (await placed.json()).id as string;
  expect((await sender.page.request.post(`/api/orders/${orderId}/payment`, { data: { attemptId: `screen-pay-${orderId}`.slice(0, 64), outcome: 'success' } })).status()).toBe(200);

  // The sender creates the link from the receipt.
  await sender.page.goto(`/#/orders/${orderId}`);
  await sender.page.getByRole('button', { name: 'Transfer to another rider' }).click();
  const form = sender.page.getByRole('form', { name: 'Transfer to another rider' });
  await form.getByLabel('Their email (the one they sign in with)').fill(recipientEmail);
  const create = form.getByRole('button', { name: 'Create transfer link' });
  await expect(create).toBeDisabled();
  await form.getByLabel(/I understand they take over this registration/).check();
  await create.click();
  const offerGroup = sender.page.getByRole('group', { name: 'Transfer offer' });
  await expect(offerGroup).toContainText(recipientEmail);
  const link = await offerGroup.getByLabel('Private transfer link').inputValue();
  expect(link).toContain('#/transfers/');

  // The recipient opens it, enters their own details and signs, and lands on the receipt that is now theirs.
  const recipient = await openAs(browser, baseURL, recipientEmail);
  await recipient.page.goto(`/${link.slice(link.indexOf('#'))}`);
  await expect(recipient.page.getByRole('heading', { name: 'Take over a registration' })).toBeVisible();
  await expect(recipient.page.getByRole('list', { name: 'Races on this registration' })).toContainText(road.name);
  await recipient.page.getByLabel('First name (required)').fill('Next');
  await recipient.page.getByLabel('Last name (required)').fill('Rider');
  await recipient.page.getByLabel('Racing age (required)').fill('45');
  await recipient.page.getByLabel('License category').selectOption('3');
  await recipient.page.getByLabel('License type').selectOption('annual');
  await recipient.page.getByLabel('Competition class').selectOption('men');
  await recipient.page.getByLabel('Contact name').fill('Fictional Contact');
  await recipient.page.getByLabel('Contact phone').fill('555-555-0102');
  await recipient.page.getByLabel('I have read and agree to the waiver.').check();
  await recipient.page.getByLabel('Type your full name to sign').fill('Next Rider');
  await recipient.page.getByRole('button', { name: 'Take over this registration' }).click();
  await expect(recipient.page).toHaveURL(new RegExp(`#/orders/${orderId}`));
  await expect(recipient.page.getByText('Next Rider').first()).toBeVisible();

  // The sender no longer has it.
  expect((await sender.page.request.get(`/api/orders/${orderId}`)).status()).toBe(404);
  await sender.context.close();
  await recipient.context.close();
});

test('an organizer turns rider transfers on in event setup', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json() as { eventId: string };
  await page.goto(`/#/events/${eventId}/setup`);
  const box = page.getByLabel('Allow riders to transfer paid registrations to another person');
  await expect(box).not.toBeChecked();
  await box.check();
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });
  const saved = await (await page.request.get(`/api/events/${eventId}`)).json();
  expect(saved.config.registration.riderTransfersEnabled).toBe(true);
});

async function paidTransferOrder(page: Page, browser: Browser, baseURL: string | undefined, label: string, prepare?: (draft: { config: DemoConfig }) => void) {
  const created = await page.request.post('/api/demo');
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.riderTransfersEnabled = true;
  for (const category of draft.config.categories) category.registration = { opensAt: '2020-01-01T00:00', closesAt: null };
  prepare?.(draft);
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json() as { config: DemoConfig };
  const road = config.categories.find((category) => category.timingCode === 'RR-M35-34')!;
  const senderEmail = `${label}-sender-${eventId}@example.test`;
  const recipientEmail = `${label}-recipient-${eventId}@example.test`;
  const sender = await openAs(browser, baseURL, senderEmail);
  const answers = Object.fromEntries((road.questions ?? []).filter((question) => question.required).map((question) => [question.id, 'Fictional answer']));
  const placed = await sender.page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `${label}-${eventId}`.slice(0, 64), selfRegistrationConfirmed: true, categoryIds: [road.id],
    rider: { firstName: 'Sender', lastName: 'Rider', email: senderEmail, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0101' } },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Sender Rider', signerRole: 'rider' },
    ...((road.questions?.length || road.addendum) ? { extras: {
      answers: Object.keys(answers).length ? { [road.id]: answers } : {},
      addenda: road.addendum ? [road.id] : [],
      acceptedTerms: road.addendum ? [{ categoryId: road.id, title: road.addendum.title, text: road.addendum.text }] : [],
    } } : {}),
  } });
  expect(placed.status(), await placed.text()).toBe(201);
  const orderId = (await placed.json()).id as string;
  expect((await sender.page.request.post(`/api/orders/${orderId}/payment`, { data: { attemptId: `${label}-pay-${orderId}`.slice(0, 64), outcome: 'success' } })).status()).toBe(200);
  return { eventId, eventUrl, config, road, sender, senderEmail, recipientEmail, orderId };
}

function transferStatusUrl(orderId: string) {
  return `**/api/rider/orders/${orderId}/transfer`;
}

test('a failed transfer status read can be retried, and the retry stays beside the button and the create form', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { sender, orderId, recipientEmail } = await paidTransferOrder(page, browser, baseURL, 'retry');
  let getCount = 0;
  let failPost = false;
  let failFollowingGet = false;
  await sender.page.route(transferStatusUrl(orderId), async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      getCount += 1;
      // The first read, and the read after a refused create, fail. Later reads are the rider's retry.
      if (getCount === 1 || failFollowingGet) return route.fulfill({ status: 503, json: { error: 'Fictional temporary failure' } });
    }
    if (method === 'POST' && failPost) {
      failFollowingGet = true;
      return route.fulfill({ status: 503, json: { error: 'Fictional temporary failure' } });
    }
    return route.continue();
  });
  try {
    await sender.page.goto(`/#/orders/${orderId}`);
    const statusAlert = () => sender.page.getByRole('alert').filter({ hasText: "Could not check this registration's transfer status." });
    const transferButton = sender.page.getByRole('button', { name: 'Transfer to another rider' });
    await expect(statusAlert()).toBeVisible();
    await expect(transferButton).toHaveCount(0);
    await statusAlert().getByRole('button', { name: 'Try again' }).click();
    await expect(statusAlert()).toHaveCount(0);
    await transferButton.click();

    const form = sender.page.getByRole('form', { name: 'Transfer to another rider' });
    const handover = form.getByLabel(/I understand they take over this registration/);
    await form.getByLabel('Their email (the one they sign in with)').fill(recipientEmail);
    await handover.check();
    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(form).toHaveCount(0);
    // Opening the form again starts from an unchecked handover, so a half-finished confirmation is not reused.
    await transferButton.click();
    await expect(handover).not.toBeChecked();
    await expect(form.getByRole('button', { name: 'Create transfer link' })).toBeDisabled();
    await handover.check();

    failPost = true;
    await form.getByRole('button', { name: 'Create transfer link' }).click();
    await expect(form.getByRole('alert').filter({ hasText: 'Fictional temporary failure' })).toBeVisible();
    await expect(statusAlert()).toBeVisible();
    await expect(handover).toBeChecked();
    await form.getByRole('button', { name: 'Cancel' }).click();
    // Closing the form keeps the failed status check next to the transfer button.
    await expect(form).toHaveCount(0);
    await expect(transferButton).toBeVisible();
    await expect(statusAlert()).toBeVisible();
    failFollowingGet = false;
    await statusAlert().getByRole('button', { name: 'Try again' }).click();
    await expect(statusAlert()).toHaveCount(0);
    await expect(transferButton).toBeVisible();
  } finally {
    await sender.context.close();
  }
});

test('the receipt shows a saved offer before its status read returns, and a stale read cannot restore a withdrawn offer', async ({ page, browser, baseURL }) => {
  const { sender, orderId, recipientEmail } = await paidTransferOrder(page, browser, baseURL, 'stale');
  let phase: 'pass' | 'capture-next' | 'hold-next' = 'pass';
  let captured: { offer: { recipientEmail: string } | null } | null = null;
  let releaseCaptured: () => void = () => {};
  const capturedGate = new Promise<void>((resolve) => { releaseCaptured = resolve; });
  let releaseFresh: () => void = () => {};
  const freshGate = new Promise<void>((resolve) => { releaseFresh = resolve; });
  await sender.page.route(transferStatusUrl(orderId), async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    if (phase === 'capture-next') {
      phase = 'hold-next';
      const response = await route.fetch();
      captured = await response.json();
      await capturedGate;
      // Answer with the offer as it was when this read started, even if the rider has since withdrawn it.
      return route.fulfill({ json: captured });
    }
    if (phase === 'hold-next') {
      await freshGate;
      return route.continue();
    }
    return route.continue();
  });
  try {
    await sender.page.goto(`/#/orders/${orderId}`);
    await sender.page.getByRole('button', { name: 'Transfer to another rider' }).click();
    const form = sender.page.getByRole('form', { name: 'Transfer to another rider' });
    await form.getByLabel('Their email (the one they sign in with)').fill(recipientEmail);
    await form.getByLabel(/I understand they take over this registration/).check();
    phase = 'capture-next';
    await form.getByRole('button', { name: 'Create transfer link' }).click();
    const offerGroup = sender.page.getByRole('group', { name: 'Transfer offer' });
    await expect(offerGroup).toContainText(recipientEmail);
    await expect.poll(() => captured !== null).toBe(true);
    expect(captured!.offer?.recipientEmail).toBe(recipientEmail);

    await offerGroup.getByRole('button', { name: 'Withdraw offer' }).click();
    // The link is gone as soon as the withdrawal is saved, while both status reads are still waiting.
    await expect(offerGroup).toHaveCount(0);
    await expect(sender.page.getByLabel('Private transfer link')).toHaveCount(0);
    releaseFresh();
    await expect(sender.page.getByRole('button', { name: 'Transfer to another rider' })).toBeVisible();
    releaseCaptured();
    await expect(sender.page.getByRole('group', { name: 'Transfer offer' })).toHaveCount(0);
    await expect(sender.page.getByRole('button', { name: 'Transfer to another rider' })).toBeVisible();
  } finally {
    await sender.context.close();
  }
});

test('a withdrawn offer whose answer was lost is re-read, and the named rider sees that it was withdrawn', async ({ page, browser, baseURL }) => {
  const { sender, orderId, recipientEmail } = await paidTransferOrder(page, browser, baseURL, 'lost');
  const offered = await sender.page.request.post(`/api/rider/orders/${orderId}/transfer`, { data: { recipientEmail, acknowledgeHandover: true } });
  expect(offered.status(), await offered.text()).toBe(201);
  const token = (await offered.json()).token as string;
  let holdStatus = false;
  let releaseStatus: () => void = () => {};
  const statusGate = new Promise<void>((resolve) => { releaseStatus = resolve; });
  await sender.page.route(transferStatusUrl(orderId), async (route) => {
    if (route.request().method() === 'GET' && holdStatus) {
      await statusGate;
      return route.continue();
    }
    return route.continue();
  });
  await sender.page.route(`**/api/rider/orders/${orderId}/transfer/*/cancel`, async (route) => {
    await route.fetch();
    await route.abort('failed');
  });
  const recipient = await openAs(browser, baseURL, recipientEmail);
  try {
    await sender.page.goto(`/#/orders/${orderId}`);
    const offerGroup = sender.page.getByRole('group', { name: 'Transfer offer' });
    await expect(offerGroup).toContainText(recipientEmail);
    holdStatus = true;
    await offerGroup.getByRole('button', { name: 'Withdraw offer' }).click();
    await expect(offerGroup.getByRole('alert')).toContainText('Cannot reach the CycleReg server');
    await expect(offerGroup.getByLabel('Private transfer link')).toBeVisible();
    releaseStatus();
    await expect(offerGroup).toHaveCount(0);
    await expect(sender.page.getByRole('button', { name: 'Transfer to another rider' })).toBeVisible();

    await recipient.page.goto(`/#/transfers/${encodeURIComponent(token)}`);
    await expect(recipient.page.getByRole('heading', { name: 'Transfer offer' })).toBeVisible();
    await expect(recipient.page.getByRole('status')).toContainText('This transfer offer was withdrawn.');
    await expect(recipient.page.getByRole('heading', { name: 'Take over a registration' })).toHaveCount(0);
  } finally {
    await sender.context.close();
    await recipient.context.close();
  }
});

test('an accept page holds the button while reloaded terms arrive and drops consent given to the previous text', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { sender, orderId, recipientEmail, eventUrl, road, config } = await paidTransferOrder(page, browser, baseURL, 'terms', (draft) => {
    const category = draft.config.categories.find((item) => item.timingCode === 'RR-M35-34')!;
    category.questions = [{ id: 'q-transfer', label: 'Fictional bike choice', required: true, options: [] }];
    category.addendum = { title: 'Fictional addendum', text: 'Fictional addendum text for this race.' };
  });
  const offered = await sender.page.request.post(`/api/rider/orders/${orderId}/transfer`, { data: { recipientEmail, acknowledgeHandover: true } });
  expect(offered.status(), await offered.text()).toBe(201);
  const token = (await offered.json()).token as string;
  const before = (await (await page.request.get(eventUrl)).json()).publishedVersion as number;
  const recipient = await openAs(browser, baseURL, recipientEmail);
  const reviewed: number[] = [];
  let holdReload = false;
  let reloadWaiting = false;
  let releaseReload: () => void = () => {};
  const reloadGate = new Promise<void>((resolve) => { releaseReload = resolve; });
  await recipient.page.route('**/api/rider/transfers/**', async (route) => {
    const url = route.request().url();
    if (route.request().method() === 'POST' && url.includes('/accept')) {
      reviewed.push(route.request().postDataJSON().reviewedVersion as number);
      return route.continue();
    }
    if (route.request().method() === 'GET' && holdReload) {
      reloadWaiting = true;
      await reloadGate;
      holdReload = false;
      return route.continue();
    }
    return route.continue();
  });
  try {
    await recipient.page.goto(`/#/transfers/${encodeURIComponent(token)}`);
    await expect(recipient.page.getByRole('heading', { name: 'Take over a registration' })).toBeVisible();
    await recipient.page.getByLabel('First name (required)').fill('Next');
    await recipient.page.getByLabel('Last name (required)').fill('Rider');
    await recipient.page.getByLabel('Racing age (required)').fill('45');
    await recipient.page.getByLabel('License category').selectOption('3');
    await recipient.page.getByLabel('License type').selectOption('annual');
    await recipient.page.getByLabel('Competition class').selectOption('men');
    await recipient.page.getByLabel(`${road.name}: Fictional bike choice (required)`).fill('Steel');
    await recipient.page.getByLabel('I accept Fictional addendum.').check();
    await recipient.page.getByLabel('Contact name').fill('Fictional Contact');
    await recipient.page.getByLabel('Contact phone').fill('555-555-0102');
    const waiver = recipient.page.getByLabel('I have read and agree to the waiver.');
    const signature = recipient.page.getByLabel('Type your full name to sign');
    await waiver.check();
    await signature.fill('Next Rider');

    const current = await (await page.request.get(eventUrl)).json();
    current.config.registration.waiverVersion = 'TRANSFER-UPDATED';
    current.config.registration.waiverText = 'Updated fictional waiver for this transfer.';
    const category = current.config.categories.find((item: { id: string }) => item.id === road.id);
    category.questions = [{ id: 'q-transfer', label: 'Updated fictional question', required: true, options: [] }];
    category.addendum = { title: 'Updated fictional addendum', text: 'Updated fictional addendum text.' };
    expect((await page.request.put(`${eventUrl}/config`, { data: { config: current.config, revision: current.revision } })).status()).toBe(200);
    const republished = await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true, acknowledgeImpact: true, waiverChangeReason: 'Fictional waiver update' });
    expect(republished.status(), await republished.text()).toBe(200);
    const after = (await (await page.request.get(eventUrl)).json()).publishedVersion as number;
    expect(after).not.toBe(before);

    const takeOver = recipient.page.getByRole('button', { name: /Take over/ });
    holdReload = true;
    await takeOver.click();
    await expect.poll(() => reloadWaiting).toBe(true);
    // The refusal is in, and the new terms are not on screen yet: accepting stays disabled and the old signature remains.
    await expect(takeOver).toBeDisabled();
    await expect(signature).toHaveValue('Next Rider');
    await expect(waiver).toBeChecked();
    releaseReload();

    await expect(recipient.page.getByText('Updated fictional waiver for this transfer.')).toBeVisible();
    await expect(recipient.page.getByText(config.registration.waiverText!, { exact: true })).toHaveCount(0);
    await expect(recipient.page.getByRole('alert')).toContainText('The organizer updated this event since you opened the offer.');
    await expect(signature).toHaveValue('');
    await expect(waiver).not.toBeChecked();
    await expect(recipient.page.getByLabel(`${road.name}: Updated fictional question (required)`)).toHaveValue('');
    await expect(recipient.page.getByLabel('I accept Updated fictional addendum.')).not.toBeChecked();
    await expect(takeOver).toBeDisabled();

    await recipient.page.getByLabel(`${road.name}: Updated fictional question (required)`).fill('Titanium');
    await recipient.page.getByLabel('I accept Updated fictional addendum.').check();
    await waiver.check();
    await signature.fill('Next Rider');
    await takeOver.click();
    await expect(recipient.page).toHaveURL(new RegExp(`#/orders/${orderId}`));
    expect(reviewed).toEqual([before, after]);
  } finally {
    await sender.context.close();
    await recipient.context.close();
  }
});

test('an accept page stops when the offer and the public terms stay on different publications', async ({ page, browser, baseURL }) => {
  const { sender, orderId, recipientEmail, eventId } = await paidTransferOrder(page, browser, baseURL, 'mismatch');
  const offered = await sender.page.request.post(`/api/rider/orders/${orderId}/transfer`, { data: { recipientEmail, acknowledgeHandover: true } });
  expect(offered.status(), await offered.text()).toBe(201);
  const token = (await offered.json()).token as string;
  const recipient = await openAs(browser, baseURL, recipientEmail);
  await recipient.page.route(`**/api/public/events/${eventId}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.publishedVersion += 1;
    await route.fulfill({ response, json: body });
  });
  try {
    await recipient.page.goto(`/#/transfers/${encodeURIComponent(token)}`);
    await expect(recipient.page.getByRole('heading', { name: 'Transfer offer' })).toBeVisible();
    await expect(recipient.page.getByRole('alert')).toHaveText('The organizer is updating this event. Reload the page in a moment.');
    await expect(recipient.page.getByRole('heading', { name: 'Take over a registration' })).toHaveCount(0);
  } finally {
    await sender.context.close();
    await recipient.context.close();
  }
});
