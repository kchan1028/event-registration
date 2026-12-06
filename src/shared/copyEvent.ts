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
  /** The organization template the copy came from, when it came from one. */
  template?: { id: string; name: string; version: number };
}

export function copyEventConfig(source: EventConfig, from: CopySource, name: string, copiedAt: string): EventConfig {
  // One map per kind of part, so a race and a category that happen to share an id cannot be confused, and every
  // reference is resolved against the kind of part it points to. Only id fields and references are rewritten, so
  // ordinary text (a name, a description) is never changed. Eligibility path ids are local to their category and stay.
  const mapOf = (prefix: string, items: { id: string }[]) => {
    const map = new Map(items.map((x) => [x.id, newId(prefix)]));
    return (old: string) => map.get(old) ?? old;
  };
  const day = mapOf('day', source.days);
  const race = mapOf('race', source.races);
  const group = mapOf('grp', source.displayGroups);
  const start = mapOf('start', source.startGroups);
  const category = mapOf('cat', source.categories);
  const pool = mapOf('pool', source.capacityPools);
  const bundle = mapOf('bundle', source.registration.bundles);
  const config = structuredClone(source);
  for (const d of config.days) d.id = day(d.id);
  for (const r of config.races) Object.assign(r, { id: race(r.id), dayId: day(r.dayId) });
  for (const g of config.displayGroups) g.id = group(g.id);
  for (const s of config.startGroups) Object.assign(s, { id: start(s.id), raceId: race(s.raceId) });
  for (const c of config.categories) {
    Object.assign(c, {
      id: category(c.id),
      raceId: race(c.raceId),
      displayGroupId: c.displayGroupId === null ? null : group(c.displayGroupId),
      startGroupId: c.startGroupId === null ? null : start(c.startGroupId),
    });
    // Nothing else in the configuration refers to a question, so each simply gets a fresh id.
    for (const q of c.questions ?? []) q.id = newId('q');
  }
  for (const p of config.capacityPools) {
    Object.assign(p, { id: pool(p.id), memberCategoryIds: p.memberCategoryIds.map(category), memberStartGroupIds: p.memberStartGroupIds.map(start) });
  }
  for (const b of config.registration.bundles) {
    Object.assign(b, { id: bundle(b.id), raceIds: b.raceIds.map(race) });
    if (b.categoryCombinations) b.categoryCombinations = b.categoryCombinations.map((ids) => ids.map(category));
  }
  for (const rate of config.registration.riderRates ?? []) {
    if (rate.categoryIds) rate.categoryIds = rate.categoryIds.map(category);
    for (const price of rate.racePrices) price.raceId = race(price.raceId);
  }

  config.event.name = name;
  delete config.event.supportEmail;
  // A read-only research example's copy is an ordinary draft the organizer can build on.
  delete config.event.researchOnly;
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
