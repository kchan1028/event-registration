import { describe, expect, it } from 'vitest';
import { applyPresets, categoryPresets, PRESET_REVIEW_REASON, previewPresets } from '../src/shared/categoryPresets';
import { configFromTemplate } from '../src/shared/factory';
import { validateConfig } from '../src/shared/validation';

// Category presets (product.md "Reusable organizer templates"): the Berkeley example's fields as reusable categories,
// arranged into separate or shared starts, always marked for review.

const weekend = () => configFromTemplate({ name: 'Valley Weekend', template: 'weekend', startDate: '2027-05-01', timeZone: 'America/Los_Angeles', venue: '' });
const MASTERS = ['M35-34', 'M50-34'];

describe('category presets', () => {
  it('offers each Berkeley field once, grouped, with its eligibility and guardian rule', () => {
    const presets = categoryPresets();
    expect(new Set(presets.map((p) => p.name)).size).toBe(presets.length);
    expect(new Set(presets.map((p) => p.key)).size).toBe(presets.length);
    const m35 = presets.find((p) => p.key === 'M35-34')!;
    expect(m35).toMatchObject({ name: 'Masters 35+ 3/4', group: 'Masters', guardianRequired: false });
    expect(m35.eligibility[0]).toMatchObject({ licenseCategories: ['3', '4'], minAge: 35 });
    expect(presets.filter((p) => p.group === 'Juniors').every((p) => p.guardianRequired)).toBe(true);
  });

  it('uses the same two masters presets for separate road race starts and a shared criterium start', () => {
    const start = weekend();
    const [rr, crit] = start.races;
    const afterRr = applyPresets(start, rr.id, MASTERS, { kind: 'separate' }).config;
    const done = applyPresets(afterRr, crit.id, MASTERS, { kind: 'shared', name: 'Masters 35+/50+ 3/4' }).config;

    const rrCats = done.categories.filter((c) => c.raceId === rr.id);
    const critCats = done.categories.filter((c) => c.raceId === crit.id);
    expect(rrCats.map((c) => c.name)).toEqual(['Masters 35+ 3/4', 'Masters 50+ 3/4']);
    expect(critCats.map((c) => c.name)).toEqual(['Masters 35+ 3/4', 'Masters 50+ 3/4']);
    // Road race: one start each. Criterium: one shared start, each category still its own classification.
    expect(new Set(rrCats.map((c) => c.startGroupId)).size).toBe(2);
    expect(new Set(critCats.map((c) => c.startGroupId)).size).toBe(1);
    expect(done.startGroups.find((s) => s.id === critCats[0].startGroupId)).toMatchObject({ raceId: crit.id, name: 'Masters 35+/50+ 3/4', fieldLimit: null, startTime: null });
    expect(critCats.map((c) => c.classifications[0].code)).toEqual(['M35-34', 'M50-34']);
    // Fresh ids everywhere: no two categories share an id or an eligibility path id.
    expect(new Set(done.categories.map((c) => c.id)).size).toBe(4);
    expect(new Set(done.categories.flatMap((c) => c.eligibility.paths.map((p) => p.id))).size).toBe(4);
    // Nothing is carried over as approved: unpriced, no limit, no window, and marked for review, which blocks publishing.
    for (const c of done.categories) {
      expect(c).toMatchObject({ needsReview: true, reviewReason: PRESET_REVIEW_REASON, cap: null, registration: { opensAt: null, closesAt: null } });
      expect(c.pricing.baseCents).toBe(0);
    }
    expect(validateConfig(done, []).filter((i) => i.level === 'error' && i.key.endsWith('.review'))).toHaveLength(4);
    // One Masters heading, reused for both races.
    expect(done.displayGroups.filter((g) => g.name === 'Masters')).toHaveLength(1);
  });

  it('never merges: a preset already in the race is left out and reported', () => {
    const start = weekend();
    const rr = start.races[0];
    const once = applyPresets(start, rr.id, ['M35-34'], { kind: 'separate' }).config;
    const preview = previewPresets(once, rr.id, MASTERS);
    expect(preview.alreadyInRace.map((p) => p.key)).toEqual(['M35-34']);
    expect(preview.added.map((p) => p.key)).toEqual(['M50-34']);
    const twice = applyPresets(once, rr.id, MASTERS, { kind: 'shared', name: 'Shared' });
    expect(twice.config.categories.filter((c) => c.name === 'Masters 35+ 3/4')).toHaveLength(1);
    expect(twice.config.categories).toHaveLength(2);
    // A renamed category that keeps the example's prefixed code is still the same field.
    const renamed = structuredClone(start);
    renamed.categories = [{ ...once.categories[0], name: 'Older masters 3/4', timingCode: 'RR-M35-34' }];
    expect(previewPresets(renamed, rr.id, ['M35-34']).alreadyInRace.map((p) => p.key)).toEqual(['M35-34']);
    // Nothing left to add: no empty shared start is created.
    const none = applyPresets(twice.config, rr.id, MASTERS, { kind: 'shared', name: 'Empty' });
    expect(none.config.startGroups.some((s) => s.name === 'Empty')).toBe(false);
  });

  it('gives every use its own copy and refuses a race that is not in the event', () => {
    const start = weekend();
    const rr = start.races[0];
    const done = applyPresets(start, rr.id, MASTERS, { kind: 'separate' }).config;
    // Editing one category's eligibility in place changes neither the other category nor the library.
    done.categories[0].eligibility.paths[0].licenseCategories.push('5');
    expect(done.categories[1].eligibility.paths[0].licenseCategories).not.toContain('5');
    expect(categoryPresets().find((p) => p.key === 'M35-34')!.eligibility[0].licenseCategories).toEqual(['3', '4']);
    const again = applyPresets(start, rr.id, ['M35-34'], { kind: 'separate' }).config;
    expect(again.categories[0].eligibility.paths[0].licenseCategories).toEqual(['3', '4']);
    categoryPresets()[0].name = 'Changed';
    expect(categoryPresets()[0].name).not.toBe('Changed');

    // The returned preview does not share lists with the categories it added.
    const applied = applyPresets(start, rr.id, ['M35-34'], { kind: 'separate' });
    applied.config.categories[0].eligibility.paths[0].licenseCategories.push('5');
    expect(applied.preview.added[0].eligibility[0].licenseCategories).toEqual(['3', '4']);

    expect(() => previewPresets(start, 'race_missing', MASTERS)).toThrow(/Choose a race/);
    expect(() => applyPresets(start, 'race_missing', MASTERS, { kind: 'separate' })).toThrow(/Choose a race/);
  });
});
