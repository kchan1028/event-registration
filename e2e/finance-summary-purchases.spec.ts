// @covers src/shared/reports.ts
// @covers src/server/app.ts
import { parseCsv } from '../src/shared/csv';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

interface QuoteLine {
  dayId: string;
  raceId: string;
  totalCents: number;
  discountCents: number;
}

interface PlacedOrder {
  id: string;
  status: string;
  totalCents: number;
  quote: { lines: QuoteLine[] };
  entries: { id: string; dayId: string; status: string }[];
}

/** Purchase rows the finance CSV should emit for these confirmed orders before any entry-linked refund. */
function expectedPurchases(orders: readonly PlacedOrder[]): string[][] {
  const allocations = new Map<string, { scope: string; id: string; charges: number; discounts: number }>();
  for (const order of orders) {
    for (const line of order.quote.lines) {
      for (const [scope, id] of [['purchase_day', line.dayId], ['purchase_race', line.raceId]] as const) {
        expect(id, `${scope} on a confirmed quote line`).not.toBe('');
        const key = `${scope}:${id}`;
        const row = allocations.get(key) ?? { scope, id, charges: 0, discounts: 0 };
        row.charges += line.totalCents;
        row.discounts += line.discountCents;
        allocations.set(key, row);
      }
    }
  }
  return [...allocations.values()]
    .sort((a, b) => a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id))
    .flatMap(({ scope, id, charges, discounts }) => [
      [scope, id, '', 'confirmed_entry_charges', String(charges), 'usd_cents'],
      [scope, id, '', 'confirmed_entry_discounts', String(discounts), 'usd_cents'],
      [scope, id, '', 'linked_entry_refunds', '0', 'usd_cents'],
      [scope, id, '', 'entry_charges_less_linked_refunds', String(charges), 'usd_cents'],
      [scope, id, '', 'allocated_order_refunds', '0', 'usd_cents'],
      [scope, id, '', 'entry_charges_less_all_refunds', String(charges), 'usd_cents'],
    ]);
}

function purchaseRows(csv: string): string[][] {
  const [header, ...rows] = parseCsv(csv);
  expect(header).toEqual(['generated_at', 'event_id', 'scope', 'scope_id', 'scope_name', 'metric', 'value', 'unit']);
  return rows.filter((row) => row[2] === 'purchase_day' || row[2] === 'purchase_race').map((row) => row.slice(2));
}

function metric(csv: string, scope: string, name: string, scopeId?: string): string {
  const [, ...rows] = parseCsv(csv);
  const found = rows.filter((row) => row[2] === scope && row[5] === name && (scopeId === undefined || row[3] === scopeId));
  expect(found, `${scope} ${name}`).toHaveLength(1);
  return found[0][6];
}

test('finance summary charges confirmed purchases on the accepted day and race', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json();
  const categoryId = (code: string) => config.categories.find((category: { timingCode: string }) => category.timingCode === code).id as string;
  const bundleId = config.registration.bundles[0].id as string;

  async function place(key: string, categoryIds: string[], bundle = false): Promise<PlacedOrder> {
    const email = `${key}@example.test`;
    const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: {
        clientRequestId: `purchase-report-${key}-${eventId}`,
        categoryIds,
        bundleIntent: bundle ? bundleId : null,
        rider: {
          firstName: key, lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3',
          licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null,
          emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
        },
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: `${key} Fictional`, signerRole: 'rider' },
      },
    });
    const order = await created.json();
    expect(created.status(), JSON.stringify(order)).toBe(201);
    return order;
  }

  async function pay(order: PlacedOrder, outcome: 'success' | 'failure'): Promise<PlacedOrder> {
    const paid = await page.request.post(`/api/orders/${order.id}/payment`, {
      data: { attemptId: `purchase-report-${outcome}-${order.id}`, outcome },
    });
    const body = await paid.json();
    expect(paid.status(), JSON.stringify(body)).toBe(200);
    return body;
  }

  const weekend = await pay(await place('Weekend', [categoryId('RR-M35-34'), categoryId('CR-M35-34')], true), 'success');
  const moving = await pay(await place('Moving', [categoryId('RR-D23')]), 'success');
  const held = await place('Held', [categoryId('RR-M35-34')]);
  const failed = await pay(await place('Failed', [categoryId('CR-M35-34')]), 'failure');
  const cancelled = await page.request.post(`/api/orders/${(await place('Late', [categoryId('RR-D23')])).id}/cancel`);
  expect(cancelled.status(), await cancelled.text()).toBe(200);
  const unresolved = await pay(await cancelled.json(), 'success');

  expect(weekend.status).toBe('confirmed');
  expect(moving.status).toBe('confirmed');
  expect(held.status).toBe('held');
  expect(failed.status).toBe('payment_failed');
  expect(unresolved.status).toBe('needs_attention');
  expect(weekend.quote.lines.some((line) => line.discountCents > 0)).toBe(true);
  for (const order of [held, failed, unresolved]) expect(order.totalCents).toBeGreaterThan(0);

  const boughtDay = moving.quote.lines[0].dayId;
  const otherDay = weekend.quote.lines.find((line) => line.dayId !== boughtDay)!.dayId;
  expect(otherDay).not.toBe(boughtDay);
  const confirmed = [weekend, moving];
  const accepted = expectedPurchases(confirmed);

  const reportUrl = `/api/events/${eventId}/exports/finance-summary.csv`;
  const before = await page.request.get(reportUrl);
  expect(before.ok()).toBe(true);
  const beforeCsv = await before.text();
  expect(purchaseRows(beforeCsv)).toEqual(accepted);
  expect(Number(metric(beforeCsv, 'day', 'entries', boughtDay))).toBe(2);
  expect(Number(metric(beforeCsv, 'day', 'entries', otherDay))).toBe(1);

  const entry = moving.entries[0];
  const destination = categoryId('CR-M35-34');
  const transferred = await page.request.post(`/api/order-entries/${entry.id}/transfer`, {
    data: { toCategoryId: destination, reason: 'Fictional rider moved to the other day' },
  });
  const transferredOrder: PlacedOrder = await transferred.json();
  expect(transferred.ok(), JSON.stringify(transferredOrder)).toBe(true);
  expect(transferredOrder.entries.find((row) => row.id === entry.id)).toMatchObject({ dayId: otherDay, status: 'confirmed' });
  expect(transferredOrder.quote.lines.map((line) => line.dayId)).toEqual(moving.quote.lines.map((line) => line.dayId));

  const after = await page.request.get(reportUrl);
  expect(after.ok()).toBe(true);
  const afterCsv = await after.text();
  expect(purchaseRows(afterCsv)).toEqual(accepted);
  expect(Number(metric(afterCsv, 'day', 'entries', boughtDay))).toBe(1);
  expect(Number(metric(afterCsv, 'day', 'entries', otherDay))).toBe(2);

  const acceptedCharges = confirmed.reduce((sum, order) => sum + order.quote.lines.reduce((lineSum, line) => lineSum + line.totalCents, 0), 0);
  const purchaseCharges = purchaseRows(afterCsv)
    .filter((row) => row[0] === 'purchase_day' && row[3] === 'confirmed_entry_charges')
    .reduce((sum, row) => sum + Number(row[4]), 0);
  expect(purchaseCharges).toBe(acceptedCharges);
  expect(Number(metric(afterCsv, 'event', 'received', eventId))).toBe(
    confirmed.reduce((sum, order) => sum + order.totalCents, 0) + unresolved.totalCents,
  );
  expect(Number(metric(afterCsv, 'event', 'discount', eventId))).toBe(
    [...confirmed, unresolved].reduce((sum, order) => sum + order.quote.lines.reduce((lineSum, line) => lineSum + line.discountCents, 0), 0),
  );
  expect(Number(metric(afterCsv, 'event', 'needs_attention', eventId))).toBe(unresolved.totalCents);
  expect(metric(afterCsv, 'event', 'held_orders', eventId)).toBe('1');
  expect(metric(afterCsv, 'event', 'payment_failed_orders', eventId)).toBe('1');
  expect(metric(afterCsv, 'event', 'needs_attention_orders', eventId)).toBe('1');
  expect(metric(afterCsv, 'event', 'confirmed_orders', eventId)).toBe('2');
  expect(purchaseCharges).toBeLessThan(acceptedCharges + unresolved.totalCents + held.totalCents + failed.totalCents);
});
