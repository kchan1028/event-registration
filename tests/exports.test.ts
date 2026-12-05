import { describe, expect, it } from 'vitest';
import { testApp } from './support/db';
import { parseCsv } from '../src/shared/csv';
import { entriesCsv, ledgerCsv, type ExportOrder } from '../src/shared/exports';
import { eventSummary, financeSummaryCsv, splitByWeight } from '../src/shared/reports';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

/* Organizer exports: entries and a ledger (simulated or Stripe test-mode payments, refunds), from the database. */

// The license number must not look like an order number (DEMO- plus random hex), or the check below can fail by chance.
const RIDER = { firstName: 'Pat', lastName: 'Demo', email: 'pat.demo@example.test', phone: '555-555-0142', team: '=HYPERLINK("x")', racingAge: 40, licenseCategory: '3', licenseType: 'annual', licenseNumber: 'LIC-PAT-0900', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Robin Contact', phone: '555-555-0199' } };

async function setup() {
  const { app } = await testApp({ now: () => new Date('2027-03-01T18:00:00Z'), holdMinutes: 10 });
  const { eventId } = (await app.inject({ method: 'POST', url: '/api/demo' })).json() as { eventId: string };
  await publishReviewed(app, `/api/events/${eventId}`, { acknowledgeWarnings: true });
  const ev = (await app.inject({ method: 'GET', url: `/api/events/${eventId}` })).json() as { config: EventConfig };
  const code = (c: string) => ev.config.categories.find((x) => x.timingCode === c)!.id;
  const waiver = { version: ev.config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Demo', signerRole: 'rider' };
  let n = 0;
  const buy = async (codes: string[], pay = true) => {
    const created = await app.inject({ method: 'POST', url: `/api/rider/events/${eventId}/orders`, payload: { clientRequestId: `export-${++n}-xxxxxx`, categoryIds: codes.map(code), rider: RIDER, waiver } });
    expect(created.statusCode).toBe(201);
    const order = created.json() as { id: string; entries: { id: string; categoryId: string }[] };
    if (pay) expect((await app.inject({ method: 'POST', url: `/api/orders/${order.id}/payment`, payload: { attemptId: `attempt-${n}-xxxx`, outcome: 'success' } })).statusCode).toBe(200);
    return order;
  };
  const download = async (kind: 'entries.csv' | 'ledger.csv') => {
    const res = await app.inject({ method: 'GET', url: `/api/events/${eventId}/exports/${kind}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('-DEMO.csv');
    return { body: res.body, rows: parseCsv(res.body) };
  };
  return { app, code, buy, download };
}

describe('organizer exports', () => {
  it('exports one row per entry with no contact, emergency, or license-number details, and neutralizes formulas', async () => {
    const s = await setup();
    await s.buy(['RR-M35-34', 'CR-M35-34']);
    await s.buy(['RR-D23'], false); // unpaid hold still listed, with its status
    const { body, rows } = await s.download('entries.csv');
    const [header, ...data] = rows;
    expect(header).toContain('rider_id');
    expect(data).toHaveLength(3);
    const col = (name: string) => header.indexOf(name);
    expect(data.map((r) => r[col('order_status')]).sort()).toEqual(['confirmed', 'confirmed', 'held']);
    expect(data.every((r) => r[col('team')].startsWith("'="))).toBe(true);
    expect(body).not.toMatch(/@example\.test|555-555|Robin Contact|LIC-PAT-0900/);
  });

  it('ledger rows add up to each order total and include logged transfers and withdrawals', async () => {
    const s = await setup();
    const order = await s.buy(['RR-M35-34', 'CR-M35-34']);
    const sat = order.entries.find((e) => e.categoryId === s.code('RR-M35-34'))!;
    const sun = order.entries.find((e) => e.categoryId === s.code('CR-M35-34'))!;
    expect((await s.app.inject({ method: 'POST', url: `/api/order-entries/${sat.id}/transfer`, payload: { toCategoryId: s.code('RR-D23'), reason: 'Prefers the domestic field' } })).statusCode).toBe(200);
    expect((await s.app.inject({ method: 'POST', url: `/api/order-entries/${sun.id}/withdraw`, payload: { reason: 'Injured' } })).statusCode).toBe(200);
    await s.buy(['RR-M35-34'], false); // no money arrived: not in the ledger

    const { rows } = await s.download('ledger.csv');
    const [header, ...data] = rows;
    const col = (name: string) => header.indexOf(name);
    const kinds = data.map((r) => r[col('kind')]);
    // This demo event charges no fees, so there are no fee rows; any fees would be summed below like other lines.
    expect(kinds).toEqual(expect.arrayContaining(['entry', 'discount', 'order_total', 'transfer_difference', 'withdrawal']));
    const orderNumbers = new Set(data.map((r) => r[col('order_number')]));
    expect(orderNumbers.size).toBe(1);
    const lines = data.filter((r) => ['entry', 'discount', 'fee'].includes(r[col('kind')]));
    const total = data.find((r) => r[col('kind')] === 'order_total')!;
    const sum = lines.reduce((t, r) => t + Math.round(Number(r[col('amount')]) * 100), 0);
    expect(sum).toBe(Math.round(Number(total[col('amount')]) * 100));
    const transfer = data.find((r) => r[col('kind')] === 'transfer_difference')!;
    expect(transfer[col('note')]).toContain('not settled');
    expect(data.find((r) => r[col('kind')] === 'withdrawal')![col('note')]).toContain('separate refund row');
  });
});

/* The CSV builders on their own: no database, one fictional order shaped like the server's order view. */

function order(over: Partial<ExportOrder> = {}): ExportOrder {
  const line = (categoryId: string, code: string, name: string, priceCents: number, discountCents = 0) => ({ categoryId, raceId: 'race_1', dayId: 'day_1', code, name, priceCents, dayOfSurcharge: false, discountCents, discountReason: discountCents ? 'Additional race' : null, totalCents: priceCents - discountCents });
  const lines = [line('cat_a', 'RR-A', 'Road race A', 5000), line('cat_b', 'CR-B', 'Criterium B', 4000, 500)];
  return {
    id: 'ord_1',
    orderNumber: 'DEMO-AAAA1111',
    status: 'confirmed',
    createdAt: '2027-03-01T18:00:00.000Z',
    confirmedAt: '2027-03-01T18:01:00.000Z',
    rider: { firstName: 'Pat', lastName: 'Demo', team: 'Sample Velo', racingAge: 40, licenseCategory: '3' },
    waiver: { signatureName: 'Pat Demo' },
    quote: { onDate: '2027-03-01', lines, bundle: null, coupon: null, subtotalCents: 9000, discountCents: 500, entriesTotalCents: 8500, fees: [], totalCents: 8500 },
    totalCents: 8500,
    couponCode: null,
    entries: lines.map((l, i) => ({ id: `ent_${i + 1}`, categoryId: l.categoryId, code: l.code, categoryName: l.name, raceName: 'Race', status: 'confirmed', amountPaidCents: l.totalCents, discountCents: l.discountCents, discountReason: l.discountReason, licenseReviewed: false, changes: [] })),
    answers: [],
    paidWith: 'simulated',
    refunds: [],
    ...over,
  };
}

const table = (csv: string) => {
  const [header, ...data] = parseCsv(csv);
  return data.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
};

describe('entries and ledger CSV builders', () => {
  it('shows what was refunded on each entry, counting only refunds that hold money', () => {
    const refunds: ExportOrder['refunds'] = [
      { entryId: 'ent_1', amountCents: 2000, status: 'succeeded', at: '2027-03-02T10:00:00.000Z' },
      { entryId: 'ent_1', amountCents: 500, status: 'pending', at: '2027-03-02T11:00:00.000Z' },
      { entryId: 'ent_1', amountCents: 900, status: 'failed', at: '2027-03-02T12:00:00.000Z' },
      { entryId: null, amountCents: 100, status: 'succeeded', at: '2027-03-02T13:00:00.000Z' },
    ];
    const rows = table(entriesCsv([order({ refunds })], (id) => id));
    expect(Object.keys(rows[0]).slice(12, 14)).toEqual(['amount_paid', 'refunded']);
    const a = rows.find((r) => r.category_code === 'RR-A')!;
    const b = rows.find((r) => r.category_code === 'CR-B')!;
    expect([a.amount_paid, a.refunded]).toEqual(['50', '25']);
    expect([b.amount_paid, b.refunded]).toEqual(['35', '0']);

    const ledger = table(ledgerCsv([order({ refunds })])).filter((r) => r.kind === 'refund');
    expect(ledger.map((r) => r.amount)).toEqual(['-20', '-5', '', '-1']);
    expect(ledger[2].note).toBe('Refund failed; no money returned');
  });

  it('keeps only the chosen columns plus the order and rider ids, in the usual column order', () => {
    const rows = table(entriesCsv([order()], (id) => id, true, ['amount_paid', 'last_name']));
    expect(Object.keys(rows[0])).toEqual(['order_number', 'rider_id', 'last_name', 'amount_paid']);
    expect(rows).toHaveLength(2);
  });

  it('reports nothing paid for an order that is not confirmed, and keeps it out of the ledger', () => {
    const held = order({ status: 'held', confirmedAt: null, paidWith: null });
    const rows = table(entriesCsv([held], (id) => id));
    expect(rows.map((r) => r.amount_paid)).toEqual(['0', '0']);
    expect(rows.map((r) => r.order_status)).toEqual(['held', 'held']);
    expect(table(ledgerCsv([held]))).toEqual([]);
    // Money arrived but no place was confirmed: in the ledger, but not paid for an entry.
    const late = order({ status: 'needs_attention' });
    expect(table(entriesCsv([late], (id) => id)).map((r) => r.amount_paid)).toEqual(['0', '0']);
    expect(table(ledgerCsv([late])).find((r) => r.kind === 'order_total')!.note).toContain('no place was confirmed');
  });

  it('labels every row of a Stripe test-mode order, including a transfer difference and a refund', () => {
    const o = order({ paidWith: 'stripe_test', refunds: [{ entryId: 'ent_2', amountCents: 1000, status: 'succeeded', at: '2027-03-03T10:00:00.000Z' }] });
    o.entries[0].changes = [{ kind: 'transfer', fromCategoryName: 'Road race A', toCategoryName: 'Road race C', amountPaidCents: 5000, newPriceCents: 6000, differenceCents: 1000, reason: 'Upgraded', at: '2027-03-02T09:00:00.000Z' }];
    o.entries[1].changes = [{ kind: 'transfer', fromCategoryName: 'Criterium B', toCategoryName: 'Criterium D', amountPaidCents: 3500, newPriceCents: 3000, differenceCents: -500, reason: 'Moved down', at: '2027-03-02T09:30:00.000Z' }];
    const rows = table(ledgerCsv([o]));
    expect(rows.map((r) => r.kind)).toEqual(['entry', 'entry', 'discount', 'order_total', 'transfer_difference', 'transfer_difference', 'refund']);
    expect(rows.map((r) => r.amount)).toEqual(['50', '40', '-5', '85', '10', '-5', '-10']);
    const stripe = 'Stripe test mode: no real money moved';
    expect(rows.every((r) => r.note.includes(stripe))).toBe(true);
    expect(rows.some((r) => /simulated/i.test(r.note))).toBe(false);
    expect(rows[4].note).toBe(`Rider owes this amount; not settled in the app. ${stripe}`);
    expect(rows[5].note).toContain('Refund due to the rider');
    expect(rows[6]).toMatchObject({ category_code: 'CR-B', description: 'Refund (succeeded)' });

    const simulated = table(ledgerCsv([order()]));
    expect(simulated.every((r) => r.note === 'Simulated payment: no money moved')).toBe(true);
  });
});

/** Puts the helper's two entries on Saturday and Sunday without changing the quote. */
function placed(source: ExportOrder) {
  return {
    ...source,
    entries: source.entries.map((e, i) => ({
      ...e,
      purchaseCategoryId: e.categoryId,
      dayId: i === 0 ? 'day_sat' : 'day_sun',
      dayName: i === 0 ? 'Saturday' : 'Sunday',
      dayIndex: i,
      raceId: i === 0 ? 'race_sat' : 'race_sun',
      raceName: i === 0 ? 'Saturday road race' : 'Sunday criterium',
    })),
  };
}

describe('event summary', () => {
  it('adds up to the ledger rows by kind and counts riders once', () => {
    const confirmed = placed(order({
      quote: { ...order().quote, fees: [{ key: 'processing', label: 'Processing fee', cents: 300 }], totalCents: 8800 },
      totalCents: 8800,
      refunds: [
        { entryId: 'ent_1', amountCents: 2000, status: 'succeeded', at: '2027-03-02T10:00:00.000Z' },
        { entryId: 'ent_1', amountCents: 900, status: 'failed', at: '2027-03-02T11:00:00.000Z' },
        { entryId: null, amountCents: 8800, status: 'succeeded', at: '2027-03-02T12:00:00.000Z', duplicateCharge: true },
      ],
    }));
    const sameRider = placed(order({ id: 'ord_2', orderNumber: 'DEMO-BBBB2222' }));
    const withdrawn = placed(order({ id: 'ord_3', orderNumber: 'DEMO-CCCC3333', entries: order().entries.map((e) => ({ ...e, status: 'withdrawn' })) }));
    const late = placed(order({ id: 'ord_4', orderNumber: 'DEMO-DDDD4444', status: 'needs_attention' }));
    const held = placed(order({ id: 'ord_5', orderNumber: 'DEMO-EEEE5555', status: 'held', confirmedAt: null, paidWith: null, entries: order().entries.map((e) => ({ ...e, status: 'held' })) }));
    const all = [confirmed, sameRider, withdrawn, late, held];
    // ord_2 is linked to ord_1 as the same rider.
    const s = eventSummary(all, (id) => (id === 'ord_2' ? 'ord_1' : id), ['waiting', 'waiting', 'offered', 'expired', 'accepted'], true);

    expect(s.riders).toBe(1);
    expect(s.orders).toEqual({ confirmed: 3, held: 1, paymentFailed: 0, needsAttention: 1 });
    expect(s.entries).toEqual({ confirmed: 4, held: 2, withdrawn: 2, cancelled: 0 });
    // Every paid entry still racing awaits a license review in this fixture; withdrawn and unpaid ones never do.
    expect(s.licenseReviews).toBe(4);
    expect(s.waitlist).toEqual({ waiting: 2, offered: 1, expired: 1, accepted: 1, removed: 0 });
    expect(s.byCategory.map((c) => [c.code, c.raceName, c.entries, c.riders, c.orders])).toEqual([
      ['RR-A', 'Saturday road race', 2, 1, 2],
      ['CR-B', 'Sunday criterium', 2, 1, 2],
    ]);
    expect(s.byDay).toEqual([
      { id: 'day_sat', name: 'Saturday', entries: 2, riders: 1, orders: 2 },
      { id: 'day_sun', name: 'Sunday', entries: 2, riders: 1, orders: 2 },
    ]);
    expect(s.byRace).toEqual([
      { id: 'race_sat', name: 'Saturday road race', entries: 2, riders: 1, orders: 2 },
      { id: 'race_sun', name: 'Sunday criterium', entries: 2, riders: 1, orders: 2 },
    ]);
    expect(entriesCsv([placed(order())], (id) => id).split('\n')[0]).toBe(entriesCsv([order()], (id) => id).split('\n')[0]);

    const cents = (kind: string) => table(ledgerCsv(all)).filter((r) => r.kind === kind && r.amount !== '').reduce((t, r) => t + Math.round(Number(r.amount) * 100), 0);
    const m = s.money!;
    expect(m.entryPriceCents).toBe(cents('entry'));
    expect(-m.discountCents).toBe(cents('discount'));
    expect(m.feeCents).toBe(cents('fee'));
    expect(m.receivedCents).toBe(cents('order_total'));
    expect(-(m.refundedCents + m.duplicateChargeRefundedCents)).toBe(cents('refund'));
    expect(m).toMatchObject({ refundedCents: 2000, duplicateChargeRefundedCents: 8800, netCents: m.receivedCents - 2000, needsAttention: { orders: 1, cents: 8500 } });

    const generatedAt = '2027-03-02T12:00:00.000Z';
    const report = table(financeSummaryCsv(s, 'event_1', generatedAt, all));
    expect(report.filter((row) => row.generated_at !== generatedAt || row.event_id !== 'event_1')).toEqual([]);
    const purchases = report.filter((row) => row.scope.startsWith('purchase_'));
    const accepted = confirmed.quote.lines;
    const acceptedCharges = accepted.reduce((sum, line) => sum + line.totalCents, 0) * 3;
    const acceptedDiscounts = accepted.reduce((sum, line) => sum + line.discountCents, 0) * 3;
    expect(purchases.map(({ scope, scope_id, metric, value }) => [scope, scope_id, metric, value])).toEqual([
      ['purchase_day', 'day_1', 'confirmed_entry_charges', String(acceptedCharges)],
      ['purchase_day', 'day_1', 'confirmed_entry_discounts', String(acceptedDiscounts)],
      ['purchase_day', 'day_1', 'linked_entry_refunds', '2000'],
      ['purchase_day', 'day_1', 'entry_charges_less_linked_refunds', String(acceptedCharges - 2000)],
      ['purchase_day', 'day_1', 'allocated_order_refunds', '0'],
      ['purchase_day', 'day_1', 'entry_charges_less_all_refunds', String(acceptedCharges - 2000)],
      ['purchase_race', 'race_1', 'confirmed_entry_charges', String(acceptedCharges)],
      ['purchase_race', 'race_1', 'confirmed_entry_discounts', String(acceptedDiscounts)],
      ['purchase_race', 'race_1', 'linked_entry_refunds', '2000'],
      ['purchase_race', 'race_1', 'entry_charges_less_linked_refunds', String(acceptedCharges - 2000)],
      ['purchase_race', 'race_1', 'allocated_order_refunds', '0'],
      ['purchase_race', 'race_1', 'entry_charges_less_all_refunds', String(acceptedCharges - 2000)],
    ]);
    expect(report).toEqual(expect.arrayContaining([
      expect.objectContaining({ scope: 'event', metric: 'net', value: String(m.netCents), unit: 'usd_cents' }),
      expect.objectContaining({ scope: 'event', metric: 'needs_attention', value: '8500', unit: 'usd_cents' }),
      expect.objectContaining({ scope: 'day', scope_id: 'day_sat', metric: 'riders', value: '1' }),
      expect.objectContaining({ scope: 'race', scope_id: 'race_sun', metric: 'entries', value: '2' }),
      expect.objectContaining({ scope: 'category', scope_name: expect.stringContaining('Saturday road race, RR-A'), metric: 'orders', value: '2' }),
      expect.objectContaining({ scope: 'waitlist', metric: 'waiting', value: '2' }),
    ]));
    expect(table(financeSummaryCsv(eventSummary(all, (id) => id, [], false), 'event_1', generatedAt, all))
      .filter((row) => row.unit === 'usd_cents')).toEqual([]);
    expect(eventSummary(all, (id) => id, [], false).money).toBeNull();
  });

  it('counts a paid entry on its current day and race', () => {
    const base = order();
    const across = {
      ...base,
      quote: { ...base.quote, lines: base.quote.lines.map((line) => ({ ...line, dayId: 'day_old', raceId: 'race_old' })) },
      entries: [
        { ...base.entries[0], dayId: 'day_sun', dayName: 'Sunday', dayIndex: 0, raceId: 'race_sun', raceName: 'Road race' },
        { ...base.entries[1], dayId: 'day_sat', dayName: 'Saturday', dayIndex: 1, raceId: 'race_sat', raceName: 'Road race' },
      ],
    };
    const blankSource = order({ id: 'ord_blank', orderNumber: 'DEMO-BLANK' });
    const blank = { ...blankSource, entries: [{ ...blankSource.entries[0], raceName: '' }] };
    const lateSource = order({ id: 'ord_late', orderNumber: 'DEMO-LATE', status: 'needs_attention' });
    const late = {
      ...lateSource,
      entries: lateSource.entries.map((e) => ({ ...e, dayId: 'day_sun', dayName: 'Sunday', dayIndex: 0, raceId: 'race_sun', raceName: 'Road race' })),
    };
    const s = eventSummary([across, blank, late], (id) => id, [], false);
    expect(s.riders).toBe(2);
    expect(s.byDay).toEqual([
      { id: 'day_sun', name: 'Sunday', entries: 1, riders: 1, orders: 1 },
      { id: 'day_sat', name: 'Saturday', entries: 1, riders: 1, orders: 1 },
      { id: 'name:', name: '', entries: 1, riders: 1, orders: 1 },
    ]);
    expect(s.byRace).toEqual([
      { id: 'race_sun', name: 'Road race', entries: 1, riders: 1, orders: 1 },
      { id: 'race_sat', name: 'Road race', entries: 1, riders: 1, orders: 1 },
      { id: 'name:', name: '', entries: 1, riders: 1, orders: 1 },
    ]);
  });
});

it('keeps accepted order value and separates credit from the simulated cash portion', () => {
  const confirmed = placed(order({ creditAllocation: { redeemedCents: 3000, cashPortionCents: 5500 } }));
  const ledger = table(ledgerCsv([confirmed]));
  expect(ledger.filter((row) => ['order_total', 'cash_portion', 'credit_redeemed'].includes(row.kind))
    .map((row) => [row.kind, row.amount])).toEqual([['order_total', '85'], ['cash_portion', '55'], ['credit_redeemed', '30']]);
  const summary = eventSummary([confirmed], (id) => id, [], true);
  expect(summary.money).toMatchObject({ receivedCents: 8500, cashPortionCents: 5500, creditRedeemedCents: 3000 });
  // A needs_attention order may have collected nothing, so it never counts as cash.
  const unsettled = placed(order({ id: 'ord_unsettled', status: 'needs_attention' }));
  const withUnsettled = eventSummary([confirmed, unsettled], (id) => id, [], true);
  expect(withUnsettled.money).toMatchObject({ cashPortionCents: 5500, creditRedeemedCents: 3000 });
  // A fully returned mixed order leaves nothing in net: cash refunded and credit restored both come off.
  const returned = placed(order({ id: 'ord_returned', creditAllocation: { redeemedCents: 3000, cashPortionCents: 5500, restoredCents: 3000 },
    refunds: [{ entryId: null, amountCents: 5500, status: 'succeeded', at: '2027-03-01T18:00:00.000Z', duplicateCharge: false }] }));
  expect(eventSummary([returned], (id) => id, [], true).money).toMatchObject({ receivedCents: 8500, refundedCents: 5500, creditRestoredCents: 3000, netCents: 0 });
});

it('splits a whole-order refund across purchase days and races by accepted charge, summing exactly', () => {
  expect(splitByWeight(1000, [3000, 3000, 3000])).toEqual([333, 334, 333]);
  expect(splitByWeight(1000, [3000, 3000, 3000]).reduce((a, b) => a + b, 0)).toBe(1000);
  expect(splitByWeight(500, [0, 0])).toEqual([0, 0]);
  expect(splitByWeight(0, [100, 200])).toEqual([0, 0]);
  expect(splitByWeight(1000, [2500, 7500])).toEqual([250, 750]);
  expect(splitByWeight(4700, [300, 9100])).toEqual([150, 4550]);
});

it('allocates a whole-order refund to each purchase day and race in proportion to its accepted charge', () => {
  const base = order();
  const lines = base.quote.lines.map((line, index) => index === 1 ? { ...line, dayId: 'day_2', raceId: 'race_2' } : line);
  const refunded = placed({
    ...base, quote: { ...base.quote, lines },
    refunds: [
      { entryId: null, amountCents: 1700, status: 'succeeded', at: '2027-03-02T10:00:00.000Z', duplicateCharge: false },
      { entryId: null, amountCents: 900, status: 'succeeded', at: '2027-03-02T10:00:00.000Z', duplicateCharge: true },
    ],
  });
  const summary = eventSummary([refunded], (id) => id, [], true);
  const rows = table(financeSummaryCsv(summary, 'event_1', '2027-03-02T12:00:00.000Z', [refunded]));
  const value = (scope: string, id: string, metric: string) => rows.find((row) => row.scope === scope && row.scope_id === id && row.metric === metric)?.value;
  // $17 over charges of $50 and $35: $10 and $7. The duplicate charge is other money and is not allocated.
  expect(value('purchase_day', 'day_1', 'allocated_order_refunds')).toBe('1000');
  expect(value('purchase_day', 'day_2', 'allocated_order_refunds')).toBe('700');
  expect(value('purchase_race', 'race_2', 'entry_charges_less_all_refunds')).toBe('2800');
  expect(value('purchase_day', 'day_1', 'linked_entry_refunds')).toBe('0');
});

it('reports a whole-order refund on an order with no entry charges as unallocated', () => {
  const base = order();
  const free = placed({
    ...base, quote: { ...base.quote, lines: base.quote.lines.map((line) => ({ ...line, priceCents: 0, discountCents: 0, totalCents: 0 })) },
    refunds: [{ entryId: null, amountCents: 500, status: 'succeeded', at: '2027-03-02T10:00:00.000Z', duplicateCharge: false }],
  });
  const rows = table(financeSummaryCsv(eventSummary([free], (id) => id, [], true), 'event_1', '2027-03-02T12:00:00.000Z', [free]));
  expect(rows.find((row) => row.scope === 'event' && row.metric === 'unallocated_order_refunds')?.value).toBe('500');
  expect(rows.filter((row) => row.metric === 'allocated_order_refunds').every((row) => row.value === '0')).toBe(true);
});

it('flags an order whose cash refunds and restored credit exceed its accepted total', () => {
  const fine = placed(order({ id: 'ord_fine', refunds: [{ entryId: null, amountCents: 8500, status: 'succeeded', at: '2027-03-02T10:00:00.000Z', duplicateCharge: false }] }));
  const over = placed(order({
    id: 'ord_over', creditAllocation: { redeemedCents: 3000, cashPortionCents: 5500, restoredCents: 2000 },
    refunds: [
      { entryId: null, amountCents: 7000, status: 'succeeded', at: '2027-03-02T10:00:00.000Z', duplicateCharge: false },
      { entryId: null, amountCents: 900, status: 'succeeded', at: '2027-03-02T10:00:00.000Z', duplicateCharge: true },
    ],
  }));
  const rows = table(financeSummaryCsv(eventSummary([fine, over], (id) => id, [], true), 'event_1', '2027-03-02T12:00:00.000Z', [fine, over]));
  expect(rows.find((row) => row.scope === 'event' && row.metric === 'orders_returned_over_accepted')?.value).toBe('1');
  // $70 cash plus $20 credit returned on an $85 order is $5 over; the duplicate-charge refund is other money.
  expect(rows.filter((row) => row.scope === 'order_exception').map((row) => [row.scope_id, row.metric, row.value]))
    .toEqual([['ord_over', 'returned_over_accepted', '500']]);
});
