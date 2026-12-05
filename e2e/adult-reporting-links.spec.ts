// @covers src/server/adultReportingLinks.ts
// @covers src/web/registrations/AdultReportingLinks.tsx
import { parseCsv } from '../src/shared/csv';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('staff can link and unlink adult riders in event reports while keeping both orders', async ({ page }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json();
  const event = `/api/events/${eventId}`;
  expect((await page.request.delete(`${event}/test-entries`)).status()).toBe(200);
  expect((await publishReviewed(page.request, event, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(event)).json();
  const category = config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  const orderNumbers: string[] = [];
  for (const suffix of ['one', 'two']) {
    const email = `reporting-${suffix}-${eventId}@example.test`;
    const headers = { Authorization: `Bearer test:${email}` };
    const order = await page.request.post(`/api/rider/events/${eventId}/orders`, { headers, data: {
      clientRequestId: `reporting-link-${suffix}`,
      categoryIds: [category.id],
      selfRegistrationConfirmed: true,
      rider: {
        firstName: suffix === 'one' ? 'Sam' : 'Samuel', lastName: 'Fictional', email, team: '', racingAge: 40,
        licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: suffix === 'one' ? 'Sam Fictional' : 'Samuel Fictional', signerRole: 'rider' },
    } });
    expect(order.status(), await order.text()).toBe(201);
    const { id } = await order.json();
    const paid = await page.request.post(`/api/orders/${id}/payment`, { headers, data: { attemptId: `pay-${suffix}-${eventId}`, outcome: 'success' } });
    expect(paid.status(), await paid.text()).toBe(200);
    orderNumbers.push((await paid.json()).orderNumber);
  }

  const summary = async () => (await page.request.get(`${event}/summary`)).json();
  const before = await summary();
  const outsider = await page.request.post(`${event}/adult-reporting-links/preview`, {
    headers: { Authorization: 'Bearer test:unrelated-reporting-rider@example.test' }, data: { orderNumbers },
  });
  expect(outsider.status()).toBe(404);

  await page.goto(`/#/events/${eventId}/registrations`);
  const panel = page.getByRole('region', { name: 'Duplicate adult riders' });
  await panel.getByLabel('First order reference').fill(orderNumbers[0]);
  await panel.getByLabel('Second order reference').fill(orderNumbers[1]);
  await panel.getByRole('button', { name: 'Review rider records' }).click();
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
