// @covers src/web/TransferAccept.tsx
// @covers src/web/Register.tsx
// @covers src/web/App.tsx
// @covers src/web/EventSettings.tsx
import type { Browser } from '@playwright/test';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

type DemoConfig = { categories: { id: string; name: string; timingCode: string }[]; registration: { waiverVersion: string } };

async function openAs(browser: Browser, baseURL: string | undefined, email: string) {
  const headers = { Authorization: `Bearer test:${email}` };
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 900 }, extraHTTPHeaders: headers });
  await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
  return { context, page: await context.newPage(), headers };
}

test('a rider creates a transfer link on the receipt and the named rider takes the registration over', async ({ page, browser, baseURL }) => {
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

test('an organizer turns rider transfers on in event setup', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json() as { eventId: string };
  await page.goto(`/#/events/${eventId}/setup`);
  const box = page.getByLabel(/Let riders transfer a paid registration to another person/);
  await expect(box).not.toBeChecked();
  await box.check();
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });
  const saved = await (await page.request.get(`/api/events/${eventId}`)).json();
  expect(saved.config.registration.riderTransfersEnabled).toBe(true);
});
