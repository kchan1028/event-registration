// @covers src/server/adultReportingLinks.ts
// @covers src/web/registrations/AdultReportingLinks.tsx
import { parseCsv } from '../src/shared/csv';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

test('staff can link and unlink adult riders in event reports while keeping both orders', { tag: '@smoke' }, async ({ page }) => {
  const stamp = Date.now();
  const { eventId, event, orderNumbers } = await publishedEventWithAdultOrders(page, [
    { email: `reporting-one-${stamp}@example.test`, firstName: 'Sam' },
    { email: `reporting-two-${stamp}@example.test`, firstName: 'Samuel' },
  ]);
  const summary = async () => (await page.request.get(`${event}/summary`)).json();
  const before = await summary();
  const outsider = await page.request.post(`${event}/adult-reporting-links/preview`, {
    headers: { Authorization: 'Bearer test:unrelated-reporting-rider@example.test' }, data: { orderNumbers },
  });
  expect(outsider.status()).toBe(404);

  const panel = await reviewRiderRecords(page, eventId, orderNumbers);
  await expect(panel.getByRole('list', { name: 'Reviewed riders' })).toContainText('Sam Fictional');
  await expect(panel.getByRole('list', { name: 'Reviewed riders' })).toContainText('Samuel Fictional');
  await panel.getByRole('button', { name: 'Confirm reporting link' }).click();
  await expect(panel.getByRole('status')).toHaveText('Riders linked for reporting.');
  const linked = await summary();
  expect(linked.riders).toBe(before.riders - 1);
  expect(linked.entries).toEqual(before.entries);
  expect(linked.orders).toEqual(before.orders);
  expect(linked.money).toEqual(before.money);
  const csv = await page.request.get(`${event}/exports/finance-summary.csv`);
  expect(csv.status()).toBe(200);
  const eventRiders = parseCsv(await csv.text()).find((row) => row[2] === 'event' && row[5] === 'riders');
  expect(Number(eventRiders?.[6])).toBe(linked.riders);
  const orders = await (await page.request.get(`${event}/orders`)).json() as { orderNumber: string }[];
  expect(orders.map(({ orderNumber }) => orderNumber)).toEqual(expect.arrayContaining(orderNumbers));

  await panel.getByRole('button', { name: 'Review rider records' }).click();
  await panel.getByRole('button', { name: 'Remove reporting link' }).click();
  await expect(panel.getByRole('status')).toHaveText('Reporting link removed.');
  expect((await summary()).riders).toBe(before.riders);
});

async function reviewRiderRecords(page: Page, eventId: string, orderNumbers: [string, string]) {
  await page.goto(`/#/events/${eventId}/registrations`);
  const panel = page.getByRole('region', { name: 'Duplicate adult riders' });
  await panel.getByLabel('First order reference').fill(orderNumbers[0]);
  await panel.getByLabel('Second order reference').fill(orderNumbers[1]);
  await panel.getByRole('button', { name: 'Review rider records' }).click();
  return panel;
}

async function publishedEventWithAdultOrders(page: Page, riders: { email: string; firstName: string; categoryCode?: string }[]) {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json();
  const event = `/api/events/${eventId}`;
  expect((await page.request.delete(`${event}/test-entries`)).status()).toBe(200);
  expect((await publishReviewed(page.request, event, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(event)).json();
  const orderNumbers: string[] = [];
  for (const [index, { email, firstName, categoryCode = 'RR-M35-34' }] of riders.entries()) {
    const category = config.categories.find((row: { timingCode: string }) => row.timingCode === categoryCode);
    const headers = { Authorization: `Bearer test:${email}` };
    const order = await page.request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
      clientRequestId: `reporting-guard-${index}-${eventId}`,
      categoryIds: [category.id],
      selfRegistrationConfirmed: true,
      rider: {
        firstName, lastName: 'Fictional', email, team: '', racingAge: 40,
        licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: `${firstName} Fictional`, signerRole: 'rider' },
    } });
    expect(order.status(), await order.text()).toBe(201);
    const { id } = await order.json();
    const paid = await page.request.post(`/api/orders/${id}/payment`, { headers, data: { attemptId: `pay-guard-${index}-${eventId}`, outcome: 'success' } });
    expect(paid.status(), await paid.text()).toBe(200);
    orderNumbers.push((await paid.json()).orderNumber);
  }
  return { eventId, event, orderNumbers: orderNumbers as [string, string] };
}

test('a reporting link change is refused when the reviewed records are stale or the action does not match', async ({ page }) => {
  const stamp = Date.now();
  const { event, orderNumbers } = await publishedEventWithAdultOrders(page, [
    { email: `guard-a-${stamp}@example.test`, firstName: 'Alex' },
    { email: `guard-b-${stamp}@example.test`, firstName: 'Alexander' },
  ]);
  const links = `${event}/adult-reporting-links`;

  const badFormat = await page.request.post(`${links}/preview`, { data: { orderNumbers: [orderNumbers[0], 'not-an-order'] } });
  expect(badFormat.status()).toBe(400);
  const missing = await page.request.post(`${links}/preview`, { data: { orderNumbers: [orderNumbers[0], 'CR-00000000'] } });
  expect(missing.status()).toBe(404);

  const preview = await page.request.post(`${links}/preview`, { data: { orderNumbers: [` ${orderNumbers[0].toLowerCase()} `, orderNumbers[1]] } });
  expect(preview.status(), await preview.text()).toBe(200);
  expect(preview.headers()['cache-control']).toBe('no-store');
  const reviewed = await preview.json();
  expect(reviewed.linked).toBe(false);
  expect(reviewed.riders.map((rider: { riderName: string }) => rider.riderName)).toEqual(['Alex Fictional', 'Alexander Fictional']);

  const wrongAction = await page.request.post(links, { data: { orderNumbers, review: reviewed.review, action: 'unlink' } });
  expect(wrongAction.status()).toBe(409);
  const forged = await page.request.post(links, { data: { orderNumbers, review: 'a'.repeat(64), action: 'link' } });
  expect(forged.status()).toBe(409);

  const linked = await page.request.post(links, { data: { orderNumbers, review: reviewed.review, action: 'link' } });
  expect(linked.status(), await linked.text()).toBe(200);
  expect(await linked.json()).toEqual({ linked: true });
  const staleUnlink = await page.request.post(links, { data: { orderNumbers, review: reviewed.review, action: 'unlink' } });
  expect(staleUnlink.status()).toBe(409);
  const again = await (await page.request.post(`${links}/preview`, { data: { orderNumbers } })).json();
  expect(again.linked).toBe(true);
  expect(again.review).not.toBe(reviewed.review);
  const unlinked = await page.request.post(links, { data: { orderNumbers, review: again.review, action: 'unlink' } });
  expect(await unlinked.json()).toEqual({ linked: false });
  const replayUnlink = await page.request.post(links, { data: { orderNumbers, review: again.review, action: 'unlink' } });
  expect(replayUnlink.status()).toBe(409);
});

test('two orders from the same rider account cannot be linked and the panel shows why', async ({ page }) => {
  const email = `guard-same-${Date.now()}@example.test`;
  const { eventId, event, orderNumbers } = await publishedEventWithAdultOrders(page, [
    { email, firstName: 'Jordan' },
    { email, firstName: 'Jordan', categoryCode: 'RR-D23' },
  ]);
  const sameAccount = await page.request.post(`${event}/adult-reporting-links/preview`, { data: { orderNumbers } });
  expect(sameAccount.status()).toBe(409);

  const panel = await reviewRiderRecords(page, eventId, orderNumbers);
  await expect(panel.getByRole('alert')).toHaveText('These orders already use the same rider account.');
  await expect(panel.getByRole('list', { name: 'Reviewed riders' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Review rider records' })).toBeEnabled();
});

test('the duplicate adult riders panel is not offered before the event is published', async ({ page }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json();
  await page.goto(`/#/events/${eventId}/registrations`);
  await expect(page.getByRole('heading', { name: 'Registrations' }).first()).toBeVisible();
  await expect(page.getByRole('region', { name: 'Duplicate adult riders' })).toHaveCount(0);
});

test('the panel discards a review when a reference is edited and refuses a stale confirmation', async ({ page }) => {
  const stamp = Date.now();
  const { eventId, event, orderNumbers } = await publishedEventWithAdultOrders(page, [
    { email: `panel-a-${stamp}@example.test`, firstName: 'Riley' },
    { email: `panel-b-${stamp}@example.test`, firstName: 'Rilee' },
  ]);
  const panel = await reviewRiderRecords(page, eventId, orderNumbers);
  const reviewed = panel.getByRole('list', { name: 'Reviewed riders' });
  await expect(reviewed).toContainText('Riley Fictional');

  await panel.getByLabel('Second order reference').fill(orderNumbers[1].slice(0, -1));
  await expect(reviewed).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Confirm reporting link' })).toHaveCount(0);
  await panel.getByLabel('Second order reference').fill(orderNumbers[1]);
  await panel.getByRole('button', { name: 'Review rider records' }).click();
  await expect(reviewed).toContainText('Rilee Fictional');

  const links = `${event}/adult-reporting-links`;
  const fresh = await (await page.request.post(`${links}/preview`, { data: { orderNumbers } })).json();
  expect((await page.request.post(links, { data: { orderNumbers, review: fresh.review, action: 'link' } })).status()).toBe(200);
  await panel.getByRole('button', { name: 'Confirm reporting link' }).click();
  await expect(panel.getByRole('alert')).toHaveText('The rider records or link changed. Review them again.');
  await expect(reviewed).toHaveCount(0);
  await panel.getByRole('button', { name: 'Review rider records' }).click();
  await expect(panel.getByRole('button', { name: 'Remove reporting link' })).toBeVisible();
});

test('chained reporting links count three rider accounts as one and unlinking each link splits them again', async ({ page }) => {
  const stamp = Date.now();
  const { event, orderNumbers } = await publishedEventWithAdultOrders(page, [
    { email: `chain-a-${stamp}@example.test`, firstName: 'Casey' },
    { email: `chain-b-${stamp}@example.test`, firstName: 'Kasey' },
    { email: `chain-c-${stamp}@example.test`, firstName: 'Kacey' },
  ]);
  const [first, middle, last] = orderNumbers as unknown as [string, string, string];
  const links = `${event}/adult-reporting-links`;
  const summary = async () => (await page.request.get(`${event}/summary`)).json();
  const change = async (pair: [string, string], action: 'link' | 'unlink') => {
    const preview = await page.request.post(`${links}/preview`, { data: { orderNumbers: pair } });
    expect(preview.status(), await preview.text()).toBe(200);
    const { review, linked } = await preview.json();
    expect(linked).toBe(action === 'unlink');
    const result = await page.request.post(links, { data: { orderNumbers: pair, review, action } });
    expect(result.status(), await result.text()).toBe(200);
  };
  const before = await summary();

  await change([first, middle], 'link');
  await change([middle, last], 'link');
  const chained = await summary();
  expect(chained.riders).toBe(before.riders - 2);
  expect(chained.entries).toEqual(before.entries);
  expect(chained.orders).toEqual(before.orders);
  expect(chained.money).toEqual(before.money);
  const firstAndLast = await (await page.request.post(`${links}/preview`, { data: { orderNumbers: [first, last] } })).json();
  expect(firstAndLast.linked).toBe(false);

  await change([first, middle], 'unlink');
  expect((await summary()).riders).toBe(before.riders - 1);
  await change([middle, last], 'unlink');
  expect((await summary()).riders).toBe(before.riders);
});
