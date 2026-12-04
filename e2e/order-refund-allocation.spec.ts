// @covers src/shared/reports.ts
// @covers src/server/app.ts
import { parseCsv } from '../src/shared/csv';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

interface QuoteLine {
  categoryId: string;
  dayId: string;
  raceId: string;
  totalCents: number;
}

interface PlacedOrder {
  id: string;
  totalCents: number;
  quote: { lines: QuoteLine[] };
  entries: { id: string; categoryId: string }[];
}

function metric(csv: string, scope: string, name: string, scopeId: string): string {
  const [, ...rows] = parseCsv(csv);
  const found = rows.filter((row) => row[2] === scope && row[5] === name && row[3] === scopeId);
  expect(found, `${scope} ${scopeId} ${name}`).toHaveLength(1);
  return found[0][6];
}

test('a whole-order refund is split by accepted charge and a chargeless order stays unallocated', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  const draft = await (await page.request.get(eventUrl)).json();
  const priced = new Set(['RR-M35-34', 'CR-M35-34']);
  for (const category of draft.config.categories) {
    if (category.timingCode === 'RR-D23') {
      category.pricing = { ...category.pricing, baseCents: 0, dayOfSurchargeCents: 0, priceChanges: [] };
    } else if (priced.has(category.timingCode)) {
      category.pricing = { ...category.pricing, baseCents: 4000, dayOfSurchargeCents: 0, priceChanges: [] };
    }
  }
  draft.config.registration.bundles = [];
  draft.config.registration.additionalRaceDiscountCents = 0;
  draft.config.registration.platformFeeCents = 500;
  expect((await page.request.put(`${eventUrl}/config`, { data: { config: draft.config, revision: draft.revision } })).status()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const categoryId = (code: string) => config.categories.find((category: { timingCode: string }) => category.timingCode === code).id as string;
  const roadId = categoryId('RR-M35-34');
  const critId = categoryId('CR-M35-34');

  async function place(key: string, categoryIds: string[]): Promise<PlacedOrder> {
    const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: {
        clientRequestId: `order-refund-alloc-${key}-${eventId}`,
        categoryIds,
        rider: {
          firstName: key, lastName: 'Fictional', email: `${key}@example.test`, team: '', racingAge: 40, licenseCategory: '3',
          licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
          emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
        },
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: `${key} Fictional`, signerRole: 'rider' },
      },
    });
    const order = await created.json();
    expect(created.status(), JSON.stringify(order)).toBe(201);
    const paid = await page.request.post(`/api/orders/${order.id}/payment`, {
      data: { attemptId: `order-refund-alloc-pay-${key}-${order.id}`, outcome: 'success' },
    });
    const body = await paid.json();
    expect(paid.status(), JSON.stringify(body)).toBe(200);
    expect(body.status).toBe('confirmed');
    return body;
  }

  const paid = await place('Weekend', [roadId, critId]);
  const free = await place('FeeOnly', [categoryId('RR-D23')]);
  expect(paid.quote.lines.map((line) => line.categoryId)).toEqual([roadId, critId]);
  expect(paid.quote.lines.map((line) => line.totalCents)).toEqual([4000, 4000]);
  expect(new Set(paid.quote.lines.map((line) => line.dayId)).size).toBe(2);
  expect(new Set(paid.quote.lines.map((line) => line.raceId)).size).toBe(2);
  expect(free.quote.lines.map((line) => line.totalCents)).toEqual([0]);
  expect(free.totalCents).toBe(500);

  const roadEntry = paid.entries.find((entry) => entry.categoryId === roadId);
  expect(roadEntry).toBeTruthy();
  const linked = await page.request.post(`/api/orders/${paid.id}/refunds`, {
    data: { clientRequestId: `order-refund-alloc-linked-${eventId}`, entryId: roadEntry!.id, amountCents: 100, reason: 'Fictional partial refund of one entry' },
  });
  expect(linked.status(), await linked.text()).toBe(200);
  const whole = await page.request.post(`/api/orders/${paid.id}/refunds`, {
    data: { clientRequestId: `order-refund-alloc-whole-${eventId}`, amountCents: 1001, reason: 'Fictional refund of the whole order' },
  });
  expect(whole.status(), await whole.text()).toBe(200);
  const feeRefund = await page.request.post(`/api/orders/${free.id}/refunds`, {
    data: { clientRequestId: `order-refund-alloc-fee-${eventId}`, amountCents: free.totalCents, reason: 'Fictional refund of an order with no entry charge' },
  });
  expect(feeRefund.status(), await feeRefund.text()).toBe(200);

  const report = await page.request.get(`${eventUrl}/exports/finance-summary.csv`);
  expect(report.ok(), await report.text()).toBe(true);
  const csv = await report.text();
  // Equal charges and an odd refund: half-up keeps the extra cent on the first entry (501 + 500 = 1001).
  const shares = [501, 500];
  const dayCharges = new Map<string, number>();
  const raceCharges = new Map<string, number>();
  const dayAllocated = new Map<string, number>();
  const raceAllocated = new Map<string, number>();
  const dayLinked = new Map<string, number>();
  const raceLinked = new Map<string, number>();
  const bump = (map: Map<string, number>, id: string, amount: number) => map.set(id, (map.get(id) ?? 0) + amount);
  paid.quote.lines.forEach((line, index) => {
    bump(dayCharges, line.dayId, line.totalCents);
    bump(raceCharges, line.raceId, line.totalCents);
    bump(dayAllocated, line.dayId, shares[index]);
    bump(raceAllocated, line.raceId, shares[index]);
  });
  for (const line of free.quote.lines) {
    bump(dayCharges, line.dayId, line.totalCents);
    bump(raceCharges, line.raceId, line.totalCents);
    bump(dayAllocated, line.dayId, 0);
    bump(raceAllocated, line.raceId, 0);
  }
  bump(dayLinked, paid.quote.lines[0].dayId, 100);
  bump(raceLinked, paid.quote.lines[0].raceId, 100);

  function expectScope(scope: 'purchase_day' | 'purchase_race', id: string, charges: number, linkedCents: number, allocatedCents: number) {
    expect(metric(csv, scope, 'confirmed_entry_charges', id)).toBe(String(charges));
    expect(metric(csv, scope, 'linked_entry_refunds', id)).toBe(String(linkedCents));
    expect(metric(csv, scope, 'allocated_order_refunds', id)).toBe(String(allocatedCents));
    expect(metric(csv, scope, 'entry_charges_less_linked_refunds', id)).toBe(String(charges - linkedCents));
    expect(metric(csv, scope, 'entry_charges_less_all_refunds', id)).toBe(String(charges - linkedCents - allocatedCents));
  }
  for (const [id, charges] of dayCharges) expectScope('purchase_day', id, charges, dayLinked.get(id) ?? 0, dayAllocated.get(id) ?? 0);
  for (const [id, charges] of raceCharges) expectScope('purchase_race', id, charges, raceLinked.get(id) ?? 0, raceAllocated.get(id) ?? 0);
  expect([...dayAllocated.values()].reduce((sum, share) => sum + share, 0)).toBe(1001);
  expect([...raceAllocated.values()].reduce((sum, share) => sum + share, 0)).toBe(1001);
  expect(metric(csv, 'event', 'unallocated_order_refunds', eventId)).toBe('500');
  expect(metric(csv, 'event', 'refunded', eventId)).toBe('1601');
  expect(metric(csv, 'event', 'duplicate_charge_refunded', eventId)).toBe('0');
});
