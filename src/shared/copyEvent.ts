import { newId } from './factory';
import type { EventConfig } from './schema';

/**
 * Copies an event's setup as the starting draft of its next edition (product.md "Reusable organizer templates").
 *
 * Only the configuration is copied. Riders, entries, payments, signatures, bibs and check-ins live outside it and are
 * never copied. Every day, race, display group, start group, category, question, capacity pool and package gets a
 * fresh id, and every reference to one is remapped, so nothing in the copy points back at the source event.
 *
 * Season values are not carried over as approved: registration windows are cleared, and dates, times, price-change
 * dates, the rule-set season and the waiver version are kept only as starting values listed in `review`, which the
 * organizer works through before publishing. The normal publish validation still applies.
 */
export interface CopySource {
  eventId: string;
  /** The published version copied, or null when the source had never been published and its draft was copied. */
  version: number | null;
  eventName: string;
}

export function copyEventConfig(source: EventConfig, from: CopySource, name: string, copiedAt: string): EventConfig {
  const ids = new Map<string, string>();
  const fresh = (prefix: string) => (old: { id: string }) => ids.set(old.id, newId(prefix));
  source.days.forEach(fresh('day'));
  source.races.forEach(fresh('race'));
  source.displayGroups.forEach(fresh('grp'));
  source.startGroups.forEach(fresh('start'));
  source.capacityPools.forEach(fresh('pool'));
  source.registration.bundles.forEach(fresh('bundle'));
  for (const c of source.categories) {
    ids.set(c.id, newId('cat'));
    c.questions?.forEach(fresh('q'));
  }
  // Only id fields and the fields that reference them are rewritten, so ordinary text (a name, a description) is never
  // changed even if it happens to equal an id. Eligibility path ids are local to their category and stay as they are.
  const to = (old: string) => ids.get(old) ?? old;
  const toNullable = (old: string | null) => (old === null ? null : to(old));
  const config = structuredClone(source);
  for (const d of config.days) d.id = to(d.id);
  for (const r of config.races) Object.assign(r, { id: to(r.id), dayId: to(r.dayId) });
  for (const g of config.displayGroups) g.id = to(g.id);
  for (const s of config.startGroups) Object.assign(s, { id: to(s.id), raceId: to(s.raceId) });
  for (const c of config.categories) {
    Object.assign(c, { id: to(c.id), raceId: to(c.raceId), displayGroupId: toNullable(c.displayGroupId), startGroupId: toNullable(c.startGroupId) });
    for (const q of c.questions ?? []) q.id = to(q.id);
  }
  for (const p of config.capacityPools) {
    Object.assign(p, { id: to(p.id), memberCategoryIds: p.memberCategoryIds.map(to), memberStartGroupIds: p.memberStartGroupIds.map(to) });
  }
  for (const b of config.registration.bundles) Object.assign(b, { id: to(b.id), raceIds: b.raceIds.map(to) });
  for (const rate of config.registration.riderRates ?? []) {
    if (rate.categoryIds) rate.categoryIds = rate.categoryIds.map(to);
    for (const price of rate.racePrices) price.raceId = to(price.raceId);
  }

  config.event.name = name;
  for (const c of config.categories) c.registration = { opensAt: null, closesAt: null };

  const review = [
    'Race day dates are last edition’s. Set this edition’s dates.',
    'Registration windows were cleared. Set when each category opens and closes.',
    'Start and staging times are last edition’s. Confirm or change them.',
    ...(config.categories.some((c) => c.pricing.priceChanges.length > 0) ? ['Price-change dates are last edition’s. Set this edition’s dates.'] : []),
    `The rule set is for the ${config.ruleSet.season} season (${config.ruleSet.source || 'no source named'}). Confirm the rules and season.`,
    'Prices, limits, eligibility, packages and refund rules are copied as they were. Confirm each one for this edition.',
    'The waiver text and version are copied. If the waiver changes, give it a new version.',
  ];
  config.event.copiedFrom = { ...from, copiedAt, review };
  return config;
}
