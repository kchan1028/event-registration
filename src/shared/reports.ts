import { writeCsv } from './csv';
import { awaitsLicenseReview } from './checkout';
import type { ExportEntry, ExportOrder } from './exports';
import { ACTIVE_REFUND_STATUSES } from './refunds';
import type { WaitlistStatus } from './waitlist';

/**
 * Event summary for organizers (product.md "Reporting"). Built from the same live orders as the
 * entries and ledger exports, so its money lines equal the ledger's rows summed by kind.
 * Day and race counts use the entry's current category, not the quote line.
 * Payments are simulated or Stripe test mode: no real money moved.
 */

export interface CategoryCount {
  categoryId: string;
  code: string;
  categoryName: string;
  raceName: string;
  /** Paid entries still racing in this category (a transferred entry counts in the category it moved to). */
  entries: number;
  /** Distinct riders with a paid entry in this category. Orders linked as the same rider count once. */
  riders: number;
  /** Orders with at least one paid entry in this category. */
  orders: number;
}

/**
 * Paid entries still racing, grouped by the entry's current day or race.
 * A blank name is a day or race that is no longer in the published configuration.
 * These counts do not split money.
 */
export interface GroupCount {
  id: string;
  name: string;
  entries: number;
  riders: number;
  orders: number;
}

/** Sums over orders where money arrived (confirmed or needs attention), as in the ledger. */
export interface MoneySummary {
  entryPriceCents: number;
  discountCents: number;
  feeCents: number;
  /** Order totals: entry prices less discounts plus fees. */
  receivedCents: number;
  cashPortionCents: number;
  creditRedeemedCents: number;
  creditRestoredCents: number;
  /** Active refunds of order money (asked for, on the way, or done). */
  refundedCents: number;
  /** Active refunds of a second, duplicate charge. They return extra money, not order money. */
  duplicateChargeRefundedCents: number;
  /** Received less refunded cash and restored credit. */
  netCents: number;
  /** Payment arrived but no place was confirmed; included in the sums above. */
  needsAttention: { orders: number; cents: number };
}

export interface EventSummary {
  /** Distinct riders with a paid entry still racing. Orders linked as the same rider count once. */
  riders: number;
  orders: { confirmed: number; held: number; paymentFailed: number; needsAttention: number };
  entries: { confirmed: number; held: number; withdrawn: number; cancelled: number };
  byCategory: CategoryCount[];
  /** Paid entries by the current category's day, in published day order. */
  byDay: GroupCount[];
  /** Paid entries by the current category's race. Same-named races on different days stay separate. */
  byRace: GroupCount[];
  /** Paid entries still racing whose license no organizer has reviewed. */
  licenseReviews: number;
  /** Waitlist entries by current status; an offer whose time ran out counts as expired. */
  waitlist: Record<WaitlistStatus, number>;
  /** Null for a role that may not see the ledger. */
  money: MoneySummary | null;
}

type SummaryEntry = ExportEntry & { purchaseCategoryId?: string; dayId?: string; dayName?: string; dayIndex?: number; raceId?: string };
type SummaryOrder = Omit<ExportOrder, 'entries'> & { entries: readonly SummaryEntry[] };

interface Tally {
  id: string;
  name: string;
  entries: number;
  riders: Set<string>;
  orders: Set<string>;
  sort: number;
  tie: string;
}

interface CategoryTally {
  categoryId: string;
  code: string;
  categoryName: string;
  raceName: string;
  entries: number;
  riders: Set<string>;
  orders: Set<string>;
}

function addGroup(map: Map<string, Tally>, key: string, seed: Pick<Tally, 'id' | 'name' | 'sort' | 'tie'>, rider: string, orderId: string) {
  const row = map.get(key) ?? { ...seed, entries: 0, riders: new Set<string>(), orders: new Set<string>() };
  if (seed.sort < row.sort) row.sort = seed.sort;
  row.entries++;
  row.riders.add(rider);
  row.orders.add(orderId);
  map.set(key, row);
}

function groups(map: Map<string, Tally>): GroupCount[] {
  return [...map.values()]
    .sort((a, b) => a.sort - b.sort || a.tie.localeCompare(b.tie) || a.id.localeCompare(b.id))
    .map(({ id, name, entries, riders, orders }) => ({ id, name, entries, riders: riders.size, orders: orders.size }));
}

export function eventSummary(orders: readonly SummaryOrder[], riderKey: (orderId: string) => string, waitlistStatuses: readonly WaitlistStatus[], withMoney: boolean): EventSummary {
  const riders = new Set<string>();
  const counts = { confirmed: 0, held: 0, paymentFailed: 0, needsAttention: 0 };
  const entries = { confirmed: 0, held: 0, withdrawn: 0, cancelled: 0 };
  const byCategory = new Map<string, CategoryTally>();
  const byDay = new Map<string, Tally>();
  const byRace = new Map<string, Tally>();
  let licenseReviews = 0;
  const waitlist: Record<WaitlistStatus, number> = { waiting: 0, offered: 0, expired: 0, accepted: 0, removed: 0 };
  for (const w of waitlistStatuses) waitlist[w]++;
  const money: MoneySummary = { entryPriceCents: 0, discountCents: 0, feeCents: 0, receivedCents: 0, cashPortionCents: 0, creditRedeemedCents: 0, creditRestoredCents: 0, refundedCents: 0, duplicateChargeRefundedCents: 0, netCents: 0, needsAttention: { orders: 0, cents: 0 } };

  for (const o of orders) {
    if (o.status === 'confirmed') counts.confirmed++;
    else if (o.status === 'held') counts.held++;
    else if (o.status === 'payment_failed') counts.paymentFailed++;
    else if (o.status === 'needs_attention') counts.needsAttention++;

    for (const e of o.entries) {
      if (awaitsLicenseReview(o.status, e)) licenseReviews++;
      if (e.status === 'withdrawn') entries.withdrawn++;
      else if (e.status === 'cancelled') entries.cancelled++;
      else if (o.status === 'confirmed' && e.status === 'confirmed') {
        entries.confirmed++;
        const rider = riderKey(o.id);
        riders.add(rider);
        const c = byCategory.get(e.categoryId) ?? { categoryId: e.categoryId, code: e.code, categoryName: e.categoryName, raceName: e.raceName, entries: 0, riders: new Set<string>(), orders: new Set<string>() };
        c.entries++;
        c.riders.add(rider);
        c.orders.add(o.id);
        byCategory.set(e.categoryId, c);
        const dayId = e.dayId ?? '';
        const dayName = e.dayName ?? '';
        const dayIndex = e.dayIndex ?? Number.MAX_SAFE_INTEGER;
        addGroup(byDay, dayId || `name:${dayName}`, { id: dayId || `name:${dayName}`, name: dayName, sort: dayIndex, tie: dayName }, rider, o.id);
        const raceId = e.raceId ?? '';
        addGroup(byRace, raceId || `name:${e.raceName}`, { id: raceId || `name:${e.raceName}`, name: e.raceName, sort: dayIndex, tie: e.raceName }, rider, o.id);
      } else if (e.status === 'held') entries.held++;
    }

    if (o.status !== 'confirmed' && o.status !== 'needs_attention') continue;
    for (const l of o.quote.lines) {
      money.entryPriceCents += l.priceCents;
      money.discountCents += l.discountCents;
    }
    for (const f of o.quote.fees) money.feeCents += f.cents;
    money.receivedCents += o.totalCents;
    // Only confirmed orders have settled funding; a needs_attention order may have collected no cash at all.
    if (o.status === 'confirmed') {
      const redeemed = o.creditAllocation?.redeemedCents ?? 0;
      money.cashPortionCents += o.totalCents - redeemed;
      money.creditRedeemedCents += redeemed;
      money.creditRestoredCents += o.creditAllocation?.restoredCents ?? 0;
    }
    for (const r of o.refunds) {
      if (!ACTIVE_REFUND_STATUSES.includes(r.status)) continue;
      if (r.duplicateCharge) money.duplicateChargeRefundedCents += r.amountCents;
      else money.refundedCents += r.amountCents;
    }
    if (o.status === 'needs_attention') {
      money.needsAttention.orders++;
      money.needsAttention.cents += o.totalCents;
    }
  }
  // Received counts the credit-paid share of each order, so restored credit is returned value too.
  money.netCents = money.receivedCents - money.refundedCents - money.creditRestoredCents;

  return {
    riders: riders.size,
    orders: counts,
    entries,
    byCategory: [...byCategory.values()]
      .sort((a, b) => a.raceName.localeCompare(b.raceName) || a.code.localeCompare(b.code))
      .map(({ riders: riderIds, orders: orderIds, ...c }) => ({ ...c, riders: riderIds.size, orders: orderIds.size })),
    byDay: groups(byDay),
    byRace: groups(byRace),
    licenseReviews,
    waitlist,
    money: withMoney ? money : null,
  };
}

/** One row per metric and scope. Purchase amounts use the accepted quote, before any transfers or refunds. */
export function financeSummaryCsv(summary: EventSummary, eventId: string, generatedAt: string, orders: readonly SummaryOrder[]): string {
  const rows: unknown[][] = [['generated_at', 'event_id', 'scope', 'scope_id', 'scope_name', 'metric', 'value', 'unit']];
  function add(scope: string, id: string, name: string, metrics: Record<string, number>, unit = 'count') {
    for (const [metric, value] of Object.entries(metrics)) {
      rows.push([generatedAt, eventId, scope, id, name, metric, value, unit]);
    }
  }
  add('event', eventId, '', {
    riders: summary.riders,
    confirmed_orders: summary.orders.confirmed,
    held_orders: summary.orders.held,
    payment_failed_orders: summary.orders.paymentFailed,
    needs_attention_orders: summary.orders.needsAttention,
    confirmed_entries: summary.entries.confirmed,
    held_entries: summary.entries.held,
    withdrawn_entries: summary.entries.withdrawn,
    cancelled_entries: summary.entries.cancelled,
    license_reviews: summary.licenseReviews,
  });
  add('waitlist', eventId, '', summary.waitlist);
  for (const { id, name, entries, riders, orders } of summary.byDay) add('day', id, name, { entries, riders, orders });
  for (const { id, name, entries, riders, orders } of summary.byRace) add('race', id, name, { entries, riders, orders });
  for (const { categoryId, categoryName, code, raceName, entries, riders, orders } of summary.byCategory) {
    add('category', categoryId, `${categoryName} (${raceName}, ${code})`, { entries, riders, orders });
  }
  if (summary.money) {
    const money = summary.money;
    add('event', eventId, '', {
      entry_price: money.entryPriceCents,
      discount: money.discountCents,
      fee: money.feeCents,
      received: money.receivedCents,
      ...(money.creditRedeemedCents > 0 ? { cash_portion: money.cashPortionCents, credit_redeemed: money.creditRedeemedCents, credit_restored: money.creditRestoredCents } : {}),
      refunded: money.refundedCents,
      duplicate_charge_refunded: money.duplicateChargeRefundedCents,
      net: money.netCents,
      needs_attention: money.needsAttention.cents,
    }, 'usd_cents');

    const allocations = new Map<string, { scope: string; id: string; charges: number; discounts: number; refunds: number; orderRefunds: number }>();
    // Whole-order refunds on an order with no entry charges have nothing to split by; report them on their own line.
    let unallocatedOrderRefunds = 0;
    for (const order of orders) {
      if (order.status !== 'confirmed') continue;
      const categoryByEntry = new Map(order.entries.map((entry) => [entry.id, entry.purchaseCategoryId]));
      const linkedRefunds = new Map<string, number>();
      let orderWideRefunds = 0;
      for (const refund of order.refunds) {
        if (refund.duplicateCharge || !ACTIVE_REFUND_STATUSES.includes(refund.status)) continue;
        if (!refund.entryId) { orderWideRefunds += refund.amountCents; continue; }
        const categoryId = categoryByEntry.get(refund.entryId);
        if (categoryId) linkedRefunds.set(categoryId, (linkedRefunds.get(categoryId) ?? 0) + refund.amountCents);
      }
      // Owner decision (December 4, 2026): a whole-order refund is split across the order's entries by accepted charge.
      const orderShares = splitByWeight(orderWideRefunds, order.quote.lines.map((line) => line.totalCents));
      if (orderWideRefunds > 0 && orderShares.every((share) => share === 0)) unallocatedOrderRefunds += orderWideRefunds;
      order.quote.lines.forEach((line, index) => {
        for (const [scope, id] of [['purchase_day', line.dayId], ['purchase_race', line.raceId]]) {
          if (!id) continue;
          const key = `${scope}:${id}`;
          const row = allocations.get(key) ?? { scope, id, charges: 0, discounts: 0, refunds: 0, orderRefunds: 0 };
          row.charges += line.totalCents;
          row.discounts += line.discountCents;
          row.refunds += linkedRefunds.get(line.categoryId) ?? 0;
          row.orderRefunds += orderShares[index];
          allocations.set(key, row);
        }
      });
    }
    for (const { scope, id, charges, discounts, refunds, orderRefunds } of [...allocations.values()].sort((a, b) => a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id))) {
      add(scope, id, '', {
        confirmed_entry_charges: charges,
        confirmed_entry_discounts: discounts,
        linked_entry_refunds: refunds,
        entry_charges_less_linked_refunds: charges - refunds,
        allocated_order_refunds: orderRefunds,
        entry_charges_less_all_refunds: charges - refunds - orderRefunds,
      }, 'usd_cents');
    }
    if (unallocatedOrderRefunds > 0) add('event', eventId, '', { unallocated_order_refunds: unallocatedOrderRefunds }, 'usd_cents');

    // Safety check for the final reconciliation: value returned (cash refunds plus restored credit) must never exceed
    // what the order was accepted for. Checkout and refund guards prevent it; this surfaces any record that slipped by.
    const exceptions = orders.flatMap((order) => {
      const returned = order.refunds.filter((r) => !r.duplicateCharge && ACTIVE_REFUND_STATUSES.includes(r.status)).reduce((sum, r) => sum + r.amountCents, 0)
        + (order.creditAllocation?.restoredCents ?? 0);
      return returned > order.totalCents ? [{ id: order.id, excess: returned - order.totalCents }] : [];
    });
    add('event', eventId, '', { orders_returned_over_accepted: exceptions.length });
    for (const { id, excess } of exceptions.sort((a, b) => a.id.localeCompare(b.id))) add('order_exception', id, '', { returned_over_accepted: excess }, 'usd_cents');
  }
  return writeCsv(rows);
}

/**
 * Splits an amount across weights in proportion, rounding the running total to the cent so the parts sum exactly to
 * the amount and a re-split never drifts. Zero total weight puts nothing anywhere.
 */
export function splitByWeight(amount: number, weights: readonly number[]): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (amount === 0 || total <= 0) return weights.map(() => 0);
  let running = 0;
  let assigned = 0;
  return weights.map((weight) => {
    running += weight;
    // Integer half-up rounding of running * amount / total, so an exact half-cent is never lost to floating point.
    const share = Math.floor((2 * running * amount + total) / (2 * total)) - assigned;
    assigned += share;
    return share;
  });
}
