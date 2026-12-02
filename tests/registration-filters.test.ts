import { describe, expect, it } from 'vitest';
import { filterToParams, isFilterActive, matchesRegistrationFilter, sortRegistrations } from '../src/shared/registrationFilters';

type Entry = Parameters<typeof matchesRegistrationFilter>[0]['entries'][number];
const done = [{ key: 'waiver', state: 'done' }, { key: 'license', state: 'needs_review' }] as Entry['readiness'];
const entry = (over: Partial<Entry> = {}): Entry => ({ dayId: 'sat', raceId: 'road', categoryId: 'rr-m35', status: 'confirmed', licenseReviewed: false, readiness: done, ...over });

const noBundle = { bundle: null };

describe('registration filters', () => {
  it('matches everything when no filter is set', () => {
    expect(isFilterActive({})).toBe(false);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [] }, {})).toBe(true);
  });

  it('matches an order when one entry meets every chosen condition', () => {
    const weekend = { status: 'confirmed', quote: noBundle, entries: [entry(), entry({ dayId: 'sun', raceId: 'crit', categoryId: 'cr-m35' })] };
    expect(matchesRegistrationFilter(weekend, { dayId: 'sun' })).toBe(true);
    expect(matchesRegistrationFilter(weekend, { dayId: 'sun', categoryId: 'cr-m35' })).toBe(true);
    expect(matchesRegistrationFilter(weekend, { dayId: 'sun', raceId: 'crit' })).toBe(true);
    expect(matchesRegistrationFilter(weekend, { dayId: 'sun', raceId: 'road' })).toBe(false);
    // Conditions apply to the same entry, not across entries.
    expect(matchesRegistrationFilter(weekend, { dayId: 'sun', categoryId: 'rr-m35' })).toBe(false);
  });

  it('groups held and confirmed as active, and never shows a released hold under a status', () => {
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ status: 'held' })] }, { entryStatus: 'active' })).toBe(true);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ status: 'withdrawn' })] }, { entryStatus: 'active' })).toBe(false);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ status: 'withdrawn' })] }, { entryStatus: 'withdrawn' })).toBe(true);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ status: 'cancelled' })] }, { entryStatus: 'cancelled' })).toBe(true);
    for (const entryStatus of ['active', 'withdrawn', 'cancelled'] as const) {
      expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ status: 'released' })] }, { entryStatus })).toBe(false);
    }
  });

  it('finds a missing waiver or guardian signature, but not a license review alone', () => {
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry()] }, { missingWaiver: true })).toBe(false);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ readiness: [{ key: 'waiver', state: 'missing' }] })] }, { missingWaiver: true })).toBe(true);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ readiness: [{ key: 'waiver', state: 'done' }, { key: 'guardian', state: 'missing' }] })] }, { missingWaiver: true })).toBe(true);
  });

  it('filters paid active entries awaiting license review on the selected day', () => {
    const order = { status: 'confirmed', quote: noBundle, entries: [
      entry(), entry({ dayId: 'sun', licenseReviewed: true }), entry({ dayId: 'sun', status: 'withdrawn' }),
    ] };
    expect(matchesRegistrationFilter(order, { dayId: 'sat', needsLicenseReview: true })).toBe(true);
    expect(matchesRegistrationFilter(order, { dayId: 'sun', needsLicenseReview: true })).toBe(false);
    expect(matchesRegistrationFilter({ ...order, status: 'held' }, { needsLicenseReview: true })).toBe(false);
    expect(filterToParams({ needsLicenseReview: true }).toString()).toBe('needsLicenseReview=1');
  });

  it('sorts deterministically, never treats a sort as a filter, and leaves the default sort out of the address', () => {
    const order = (id: string, orderNumber: string, createdAt: string, lastName: string, firstName = 'Ana') => ({ id, orderNumber, createdAt, rider: { firstName, lastName } });
    const orders = [
      order('o1', 'R-002', '2026-11-01T10:00:00Z', 'zhou'),
      order('o2', 'R-001', '2026-11-02T10:00:00Z', 'Álvarez'),
      order('o3', 'R-003', '2026-11-02T10:00:00Z', 'Zhou', 'Ben'),
    ];
    const ids = (sort?: Parameters<typeof sortRegistrations>[1]) => sortRegistrations(orders, sort).map((o) => o.id);
    // Same time: the order number breaks the tie.
    expect(ids()).toEqual(['o2', 'o3', 'o1']);
    expect(ids('oldest')).toEqual(['o1', 'o2', 'o3']);
    // Case and accents do not change the name order; the first name breaks a tie.
    expect(ids('name')).toEqual(['o2', 'o1', 'o3']);
    expect(ids('order')).toEqual(['o2', 'o1', 'o3']);
    expect(isFilterActive({ sort: 'name' })).toBe(false);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry({ status: 'withdrawn' })] }, { sort: 'name' })).toBe(true);
    expect(filterToParams({ sort: 'newest' }).toString()).toBe('');
    expect(filterToParams({ entryStatus: 'active', sort: 'name' }).toString()).toBe('entryStatus=active&sort=name');
  });

  it('finds orders bought with one package or with any package, and still applies the entry conditions', () => {
    const omnium = { bundle: { id: 'omnium' } };
    expect(isFilterActive({ bundle: 'any' })).toBe(true);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: omnium, entries: [entry()] }, { bundle: 'omnium' })).toBe(true);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: omnium, entries: [entry()] }, { bundle: 'any' })).toBe(true);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: omnium, entries: [entry()] }, { bundle: 'weekend' })).toBe(false);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: noBundle, entries: [entry()] }, { bundle: 'any' })).toBe(false);
    expect(matchesRegistrationFilter({ status: 'confirmed', quote: omnium, entries: [entry({ status: 'withdrawn' })] }, { bundle: 'omnium', entryStatus: 'active' })).toBe(false);
    expect(filterToParams({ bundle: 'omnium' }).toString()).toBe('bundle=omnium');
  });
});
