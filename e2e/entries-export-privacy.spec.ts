// @covers src/shared/exports.ts
// @covers src/shared/csv.ts
// @covers src/server/app.ts
import { parseCsv } from '../src/shared/csv';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

// Order numbers are DEMO- plus eight hex characters. A license in that shape can show up inside an
// order number, so a check that the file omits the license would fail even when the license is absent.
const LICENSE = 'LIC-PAT-0900';
const EMAIL = 'pat.demo@example.test';
const PHONE = '555-555-0142';
const EMERGENCY = 'Robin Contact';
const TEAM = '=HYPERLINK("x")';

test('entries export lists each entry and leaves out contact, emergency, and license details', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const categoryId = (code: string) => config.categories.find((category: { timingCode: string }) => category.timingCode === code).id;
  const rider = {
    firstName: 'Pat',
    lastName: 'Demo',
    email: EMAIL,
    phone: PHONE,
    team: TEAM,
    racingAge: 40,
    licenseCategory: '3',
    licenseType: 'annual',
    licenseNumber: LICENSE,
    competitionClass: 'men',
    collegiateDivision: null,
    guardian: null,
    emergencyContact: { name: EMERGENCY, phone: '555-555-0199' },
  };
  const waiver = { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Demo', signerRole: 'rider' };
  const buy = async (key: string, codes: string[], pay: boolean) => {
    const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: { clientRequestId: `entries-privacy-${key}-${eventId}`, categoryIds: codes.map(categoryId), rider, waiver },
    });
    const order = await created.json();
    expect(created.status(), JSON.stringify(order)).toBe(201);
    if (pay) expect((await page.request.post(`/api/orders/${order.id}/payment`, { data: { attemptId: `entries-privacy-pay-${key}-${eventId}`, outcome: 'success' } })).status()).toBe(200);
    return order as { orderNumber: string };
  };

  const paid = await buy('weekend', ['RR-M35-34', 'CR-M35-34'], true);
  const held = await buy('hold', ['RR-D23'], false);
  for (const number of [paid.orderNumber, held.orderNumber]) {
    expect(number).toMatch(/^DEMO-[0-9A-F]{8}$/);
    expect(number).not.toContain(LICENSE);
  }

  const exported = await page.request.get(`${eventUrl}/exports/entries.csv`);
  expect(exported.status()).toBe(200);
  expect(exported.headers()['content-type']).toContain('text/csv');
  expect(exported.headers()['content-disposition']).toContain('-DEMO.csv');
  const body = await exported.text();
  const [header, ...data] = parseCsv(body);
  const col = (name: string) => header.indexOf(name);
  expect(header).toContain('rider_id');
  expect(data).toHaveLength(3);
  expect(data.map((row) => row[col('order_status')]).sort()).toEqual(['confirmed', 'confirmed', 'held']);
  expect(data.every((row) => row[col('team')].startsWith("'="))).toBe(true);
  expect(body).not.toMatch(/@example\.test|555-555|Robin Contact|LIC-PAT-0900/);
  expect(body).toContain(paid.orderNumber);
  expect(body).toContain(held.orderNumber);
});
