// @covers src/web/WithdrawalRequest.tsx
// @covers src/web/Register.tsx
// @covers src/web/registrations/WithdrawalRequests.tsx
import { formatDollars } from '../src/shared/format';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

const WRITTEN_POLICY = 'Fictional written refund terms the rider accepted before paying.';

test('a withdrawal form does not deny a written refund policy the receipt shows', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  draft.config.registration.refundRules = null;
  draft.config.registration.refundPolicy = WRITTEN_POLICY;
  expect((await page.request.put(`${eventUrl}/config`, { data: { revision: draft.revision, config: draft.config } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  expect(config.registration.refundRules).toBeNull();
  const category = config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  const email = `policy-wording-${eventId}@example.test`;
  const headers = { Authorization: `Bearer test:${email}` };
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
    headers,
    data: {
      clientRequestId: `policy-wording-${eventId}`.slice(0, 64),
      categoryIds: [category.id],
      rider: {
        firstName: 'Sam', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual',
        competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Sam Fictional', signerRole: 'rider' },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id: orderId } = await created.json();
  const paid = await page.request.post(`/api/orders/${orderId}/payment`, { headers, data: { attemptId: `policy-wording-paid-${orderId}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  const entryId = (await paid.json()).entries[0].id as string;
  const order = await (await page.request.get(`/api/orders/${orderId}`)).json();
  expect(order.refundPolicy).toEqual([WRITTEN_POLICY]);
  const status = await (await page.request.get(`/api/rider/order-entries/${entryId}/withdrawal`, { headers })).json();
  expect(status.preview.entitlement).toBeNull();
  const amount = formatDollars(status.preview.amountPaidCents);

  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 900 }, extraHTTPHeaders: headers });
  await context.addInitScript((account) => sessionStorage.setItem('cyclereg.test-session', account), email);
  const rider = await context.newPage();
  try {
    await rider.goto(`/#/orders/${orderId}`);
    const receiptPolicy = rider.locator('details.tray__policy');
    await receiptPolicy.locator('summary').click();
    await expect(receiptPolicy.getByText(WRITTEN_POLICY)).toBeVisible();
    await rider.getByRole('button', { name: `Ask to withdraw from ${category.name}` }).click();
    const form = rider.getByRole('form', { name: `Ask to withdraw from ${category.name}` });
    await expect(form).toContainText(`You paid ${amount} for this entry. This event sets no automatic refund amount, so the organizer decides what, if anything, comes back. Your receipt shows any refund policy you accepted.`);
    await expect(form).not.toContainText(/no refund policy/i);
    await expect(receiptPolicy.getByText(WRITTEN_POLICY)).toBeVisible();

    await form.getByRole('textbox', { name: 'Why do you want to withdraw?' }).fill('Cannot attend this fictional race');
    await form.getByRole('button', { name: 'Send request' }).click();
    await expect(rider.getByRole('status').filter({ hasText: 'The organizer has not decided yet' })).toBeVisible();
  } finally {
    await context.close();
  }

  await page.goto(`/#/events/${eventId}/registrations`);
  const row = page.getByRole('region', { name: /Withdrawal requests/ }).getByRole('listitem').filter({ hasText: 'Sam Fictional' });
  await expect(row).toContainText(`Paid ${amount}. No automatic refund amount applies to this order.`);
  await expect(row).not.toContainText('No refund policy on record');
});
