// @covers src/web/Register.tsx
// @covers src/web/Registrations.tsx
// @covers src/web/registrations/OrderRow.tsx
// @covers src/web/api.ts
import type { APIRequestContext } from '@playwright/test';
import { REFUND_TEMPLATES } from '../src/shared/refundPolicy';
import type { RefundRules } from '../src/shared/schema';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

// A full return of a mixed payment counts restored credit toward "Refunded".
// A credit-only return has no cash refund, and still belongs in that list.

const FULL_CASH: RefundRules = {
  tiers: [{ daysBefore: 0, percent: 100 }], returnAs: 'cash', organizerCancellation: 'full_refund',
};

type EventConfig = {
  categories: { id: string; timingCode: string }[];
  registration: { waiverVersion: string; refundRules: RefundRules };
};

async function publishedEvent(page: Page, rules: RefundRules) {
  const created = await page.request.post('/api/demo');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId } = await created.json() as { eventId: string };
  const eventUrl = `/api/events/${eventId}`;
  expect((await page.request.delete(`${eventUrl}/test-entries`)).status()).toBe(200);
  const draft = await (await page.request.get(eventUrl)).json() as { config: EventConfig; revision: number };
  draft.config.registration.refundRules = rules;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  return { eventId, eventUrl, config: draft.config };
}

function orderBody(config: EventConfig, firstName: string, requestId: string, creditId?: string) {
  return {
    clientRequestId: requestId,
    selfRegistrationConfirmed: true as const,
    ...(creditId ? { creditId } : {}),
    categoryIds: [config.categories.find((category) => category.timingCode === (creditId ? 'RR-M35-34' : 'RR-D23'))!.id],
    rider: {
      firstName, lastName: 'Fictional', email: 'organizer@example.test', team: '', racingAge: 40,
      licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null,
      guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    },
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: `${firstName} Fictional`, signerRole: 'rider' },
  };
}

async function placeOrder(request: APIRequestContext, eventId: string, config: EventConfig, firstName: string, requestId: string, creditId?: string) {
  const response = await request.post(`/api/rider/events/${eventId}/orders`, { data: orderBody(config, firstName, requestId, creditId) });
  expect(response.status(), await response.text()).toBe(201);
  const body = await response.json();
  return { id: body.id as string, entries: body.entries as { id: string }[] };
}

async function pay(request: APIRequestContext, orderId: string, attemptId: string) {
  const response = await request.post(`/api/orders/${orderId}/payment`, {
    data: { attemptId: attemptId.slice(0, 64), outcome: 'success' },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

test('a full mixed return counts restored credit, so the registration and receipt say refunded', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedEvent(page, FULL_CASH);
  const source = await placeOrder(page.request, eventId, config, 'Jamie', `label-src-${eventId}`.slice(0, 64));
  await pay(page.request, source.id, `label-src-pay-${source.id}`);
  const credit = await page.request.post(`${eventUrl}/demo-credits`, { data: {
    requestId: `label-credit-${eventId}`.slice(0, 120), recipientOrderId: source.id, cents: 3000,
    expiresAt: '2099-01-01T00:00:00Z', reason: 'Fictional test credit',
  } });
  expect(credit.status(), await credit.text()).toBe(201);
  const { id: creditId } = await credit.json() as { id: string };

  const mixed = await placeOrder(page.request, eventId, config, 'Parker', `label-mixed-${eventId}`.slice(0, 64), creditId);
  const paid = await pay(page.request, mixed.id, `label-mixed-pay-${mixed.id}`);
  expect(paid).toMatchObject({ status: 'confirmed', totalCents: 5000, creditAllocation: { redeemedCents: 3000, cashPortionCents: 2000 } });
  const entryId = mixed.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional full return' } })).status()).toBe(200);
  const returned = await page.request.post(`${eventUrl}/demo-mixed-returns`, { data: {
    entryId, requestId: 'label-full-return', amountCents: 5000, reason: 'Fictional full return',
  } });
  expect(returned.status(), await returned.text()).toBe(201);
  expect(await returned.json()).toMatchObject({ cashCents: 2000, creditCents: 3000 });

  await page.goto(`/#/events/${eventId}/registrations`);
  const list = page.getByRole('list', { name: 'Registrations', exact: true });
  const refundedChip = page.getByRole('group', { name: 'Show registrations' }).getByRole('button', { name: /^Refunded/ });
  await expect(refundedChip).toContainText('1');
  await refundedChip.click();
  const rows = list.locator('> li');
  await expect(rows).toHaveCount(1);
  const row = rows.filter({ hasText: 'Parker Fictional' });
  await expect(row.locator('.order__head .status--muted')).toHaveText('Refunded');
  await expect(row.getByText('Partly refunded')).toHaveCount(0);
  await expect(row).toContainText('Refunded $50 · net paid $0');
  await expect(rows.filter({ hasText: 'Jamie Fictional' })).toHaveCount(0);

  await page.goto(`/#/orders/${mixed.id}`);
  const receipt = page.getByRole('region', { name: 'Demo receipt' });
  await expect(receipt.locator('.receipt__refunded')).toHaveText('Refunded');
  await expect(receipt).toContainText('Cash refunded−$20');
  await expect(receipt).toContainText('Credit returned−$30');
  await expect(receipt.getByText('Net paid').locator('..')).toHaveText('Net paid$0');
});

test('a credit-only return is listed as refunded and the receipt shows the credit, not cash', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedEvent(page, REFUND_TEMPLATES.credit_only.rules);
  const source = await placeOrder(page.request, eventId, config, 'Jamie', `credit-label-src-${eventId}`.slice(0, 64));
  await pay(page.request, source.id, `credit-label-src-pay-${source.id}`);
  const credit = await page.request.post(`${eventUrl}/demo-credits`, { data: {
    requestId: `credit-label-${eventId}`.slice(0, 120), recipientOrderId: source.id, cents: 5000,
    expiresAt: '2099-01-01T00:00:00Z', reason: 'Fictional test credit',
  } });
  expect(credit.status(), await credit.text()).toBe(201);
  const { id: creditId } = await credit.json() as { id: string };

  const funded = await placeOrder(page.request, eventId, config, 'Parker', `credit-label-order-${eventId}`.slice(0, 64), creditId);
  const paid = await pay(page.request, funded.id, `credit-label-pay-${funded.id}`);
  expect(paid).toMatchObject({ status: 'confirmed', totalCents: 5000, creditAllocation: { redeemedCents: 5000, cashPortionCents: 0 } });
  const entryId = funded.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional credit return' } })).status()).toBe(200);
  const returned = await page.request.post(`${eventUrl}/demo-credit-returns`, { data: { entryId, requestId: 'credit-label-return' } });
  expect(returned.status(), await returned.text()).toBe(201);
  expect(await returned.json()).toMatchObject({ restoredCents: 5000 });

  await page.goto(`/#/events/${eventId}/registrations`);
  const list = page.getByRole('list', { name: 'Registrations', exact: true });
  const refundedChip = page.getByRole('group', { name: 'Show registrations' }).getByRole('button', { name: /^Refunded/ });
  await expect(refundedChip).toContainText('1');
  await refundedChip.click();
  const rows = list.locator('> li');
  await expect(rows).toHaveCount(1);
  const row = rows.filter({ hasText: 'Parker Fictional' });
  await expect(row.locator('.order__head .status--muted')).toHaveText('Refunded');
  await expect(row.getByText('Partly refunded')).toHaveCount(0);
  await expect(row).toContainText('Refunded $50 · net paid $0');
  await expect(rows.filter({ hasText: 'Jamie Fictional' })).toHaveCount(0);

  await page.goto(`/#/orders/${funded.id}`);
  const receipt = page.getByRole('region', { name: 'Demo receipt' });
  await expect(receipt.locator('.receipt__refunded')).toHaveText('Refunded');
  await expect(receipt).toContainText('Credit returned−$50');
  await expect(receipt).not.toContainText('Cash refunded');
  await expect(receipt).not.toContainText('Refunded−');
  await expect(receipt.getByText('Net paid').locator('..')).toHaveText('Net paid$0');
});

test('a partial mixed return stays partly refunded and keeps a non-zero net', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedEvent(page, FULL_CASH);
  const source = await placeOrder(page.request, eventId, config, 'Jamie', `partial-src-${eventId}`.slice(0, 64));
  await pay(page.request, source.id, `partial-src-pay-${source.id}`);
  const credit = await page.request.post(`${eventUrl}/demo-credits`, { data: {
    requestId: `partial-credit-${eventId}`.slice(0, 120), recipientOrderId: source.id, cents: 3000,
    expiresAt: '2099-01-01T00:00:00Z', reason: 'Fictional test credit',
  } });
  expect(credit.status(), await credit.text()).toBe(201);
  const { id: creditId } = await credit.json() as { id: string };

  const mixed = await placeOrder(page.request, eventId, config, 'Parker', `partial-mixed-${eventId}`.slice(0, 64), creditId);
  const paid = await pay(page.request, mixed.id, `partial-mixed-pay-${mixed.id}`);
  expect(paid).toMatchObject({ totalCents: 5000, creditAllocation: { redeemedCents: 3000, cashPortionCents: 2000 } });
  const entryId = mixed.entries[0].id;
  expect((await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional partial return' } })).status()).toBe(200);
  const returned = await page.request.post(`${eventUrl}/demo-mixed-returns`, { data: {
    entryId, requestId: 'partial-label-return', amountCents: 2500, reason: 'Fictional partial return',
  } });
  expect(returned.status(), await returned.text()).toBe(201);
  expect(await returned.json()).toMatchObject({ cashCents: 1000, creditCents: 1500 });

  await page.goto(`/#/events/${eventId}/registrations`);
  const list = page.getByRole('list', { name: 'Registrations', exact: true });
  const refundedChip = page.getByRole('group', { name: 'Show registrations' }).getByRole('button', { name: /^Refunded/ });
  await expect(refundedChip).toContainText('1');
  await refundedChip.click();
  const row = list.locator('> li').filter({ hasText: 'Parker Fictional' });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.order__head .status--muted')).toHaveText('Partly refunded');
  await expect(row).toContainText('Refunded $25 · net paid $25');

  await page.goto(`/#/orders/${mixed.id}`);
  const receipt = page.getByRole('region', { name: 'Demo receipt' });
  await expect(receipt.locator('.receipt__refunded')).toHaveText('Partly refunded');
  await expect(receipt).toContainText('Cash refunded−$10');
  await expect(receipt).toContainText('Credit returned−$15');
  await expect(receipt.getByText('Net paid').locator('..')).toHaveText('Net paid$25');
});

test('a cash refund with no credit returned keeps the refunded label', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, config } = await publishedEvent(page, FULL_CASH);
  const order = await placeOrder(page.request, eventId, config, 'Jamie', `cash-label-${eventId}`.slice(0, 64));
  const paid = await pay(page.request, order.id, `cash-label-pay-${order.id}`);
  expect(paid).toMatchObject({ status: 'confirmed', totalCents: 5000 });
  const refund = await page.request.post(`/api/orders/${order.id}/refunds`, { data: {
    clientRequestId: `cash-label-refund-${eventId}`.slice(0, 128), amountCents: 2000, reason: 'Fictional cash refund',
  } });
  expect(refund.status(), await refund.text()).toBe(200);

  await page.goto(`/#/orders/${order.id}`);
  const receipt = page.getByRole('region', { name: 'Demo receipt' });
  await expect(receipt.locator('.receipt__refunded')).toHaveText('Partly refunded');
  await expect(receipt).toContainText('Refunded−$20');
  await expect(receipt).not.toContainText('Cash refunded');
  await expect(receipt).not.toContainText('Credit returned');
  await expect(receipt.getByText('Net paid').locator('..')).toHaveText('Net paid$30');
});
