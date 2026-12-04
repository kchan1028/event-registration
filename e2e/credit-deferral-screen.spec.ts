// @covers src/web/CreditDeferral.tsx
// @covers src/web/Register.tsx
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('a rider defers a paid entry as credit only after ticking the no-place acknowledgement', async ({ page, browser, baseURL }) => {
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
    const send = panel.getByRole('button', { name: 'Send request' });
    await expect(send).toBeDisabled();
    await panel.getByLabel('I understand this credit does not reserve a place in a later event.').check();
    await send.click();
    await expect(rider.getByRole('status').filter({ hasText: 'The organizer has not decided yet' })).toBeVisible();

    const [request] = await (await page.request.get(`${eventUrl}/demo-credit-deferral-requests`)).json();
    const approved = await page.request.post(`${eventUrl}/demo-credit-deferral-requests/${request.id}/approve`, { data: { confirmNoSuitablePlace: true } });
    expect(approved.status(), await approved.text()).toBe(200);
    await rider.reload();
    await expect(rider.getByText(`Deferred as credit: $${(amount / 100).toFixed(0)}`)).toBeVisible();
  } finally {
    await context.close();
  }
});
