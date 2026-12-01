import { isResearchExample } from './researchExamples';
import { distinctRiders, poolCategoryIds, startGroupCategoryIds } from './capacity';
import type { EventConfig, CapacityEntry } from './schema';

export type IssueLevel = 'error' | 'warning';
export type IssueTarget =
  | { kind: 'event' }
  | { kind: 'race'; id: string }
  | { kind: 'category'; id: string }
  | { kind: 'startGroup'; id: string }
  | { kind: 'pool'; id: string };

export interface Issue {
  key: string;
  level: IssueLevel;
  message: string;
  target: IssueTarget;
}

/**
 * Pre-publication checks. Errors block publishing; warnings must be
 * acknowledged. The same function runs in the browser preview and on the
 * server, so the organizer and the API never disagree.
 */
export function validateConfig(config: EventConfig, entries: readonly CapacityEntry[] = []): Issue[] {
  const issues: Issue[] = [];
  const add = (level: IssueLevel, key: string, message: string, target: IssueTarget) => issues.push({ key, level, message, target });

  const active = config.categories.filter((c) => c.status !== 'archived');
  const raceById = new Map(config.races.map((r) => [r.id, r]));
  const dayById = new Map(config.days.map((d) => [d.id, d]));
  const sgById = new Map(config.startGroups.map((g) => [g.id, g]));
  const dgIds = new Set(config.displayGroups.map((g) => g.id));

  const researchOnly = isResearchExample(config);
  if (researchOnly && (!config.event.isDemo || config.races.length > 0 || config.categories.length > 0 || config.startGroups.length > 0 || config.capacityPools.length > 0 || config.registration.bundles.length > 0)) {
    add('error', 'event.research-only', 'A research example must be a demo with no races, categories, starts, capacity pools, or packages.', { kind: 'event' });
  }
  if (!researchOnly && config.races.length === 0) add('error', 'event.no-races', 'Add at least one race.', { kind: 'event' });
  if (!researchOnly && active.length === 0) add('error', 'event.no-categories', 'Add at least one registration category.', { kind: 'event' });

  const eventYear = Number(config.days[0]?.date.slice(0, 4));
  if (!config.ruleSet.source.trim()) {
    add('warning', 'event.ruleset-source', 'Record the source of the eligibility rules (for example, the federation rulebook edition) so next season does not reuse them silently.', { kind: 'event' });
  }
  if (config.ruleSet.season !== eventYear) {
    add('warning', 'event.ruleset-season', `Eligibility rules are recorded for ${config.ruleSet.season}, but the event is in ${eventYear}. Review them before reuse.`, { kind: 'event' });
  }

  for (const race of config.races) {
    if (!dayById.has(race.dayId)) add('error', `race.${race.id}.day`, `${race.name} is not assigned to a race day.`, { kind: 'race', id: race.id });
    if (!active.some((c) => c.raceId === race.id)) add('warning', `race.${race.id}.empty`, `${race.name} has no categories yet.`, { kind: 'race', id: race.id });
  }

  // Start groups
  for (const sg of config.startGroups) {
    const race = raceById.get(sg.raceId);
    const members = startGroupCategoryIds(config, sg.id);
    const label = sg.name || 'Unnamed start group';
    if (!race) add('error', `sg.${sg.id}.race`, `${label} belongs to a race that no longer exists.`, { kind: 'startGroup', id: sg.id });
    if (!sg.name.trim()) add('error', `sg.${sg.id}.name`, 'A start group needs a name.', { kind: 'startGroup', id: sg.id });
    if (!sg.startTime) add('error', `sg.${sg.id}.time`, `${label} needs a start time.`, { kind: 'startGroup', id: sg.id });
    // Time trials send riders one at a time, so each start group needs the gap between riders.
    if (race?.discipline === 'time_trial' && !sg.intervalSeconds) {
      add('error', `sg.${sg.id}.interval`, `${label} needs the seconds between riders (10 to 300) for the time trial.`, { kind: 'startGroup', id: sg.id });
    }
    if (members.length === 0) add('warning', `sg.${sg.id}.empty`, `${label} has no categories.`, { kind: 'startGroup', id: sg.id });
    if (sg.stagingTime && sg.startTime && sg.stagingTime > sg.startTime) {
      add('error', `sg.${sg.id}.staging`, `${label}: staging time is after the start time.`, { kind: 'startGroup', id: sg.id });
    }
    if (sg.fieldLimit !== null) {
      const used = distinctRiders(entries, members).size;
      if (sg.fieldLimit < used) add('error', `sg.${sg.id}.below-entries`, `${label}: field limit ${sg.fieldLimit} is below the ${used} riders already entered.`, { kind: 'startGroup', id: sg.id });
    }
    // Two categories in one start group must not share a classification code: that would merge their scoring.
    const seen = new Map<string, string>();
    for (const cid of members) {
      const cat = active.find((c) => c.id === cid)!;
      for (const k of cat.classifications) {
        if (!k.code.trim()) continue;
        const other = seen.get(k.code);
        if (other && other !== cat.id) {
          add('error', `sg.${sg.id}.class.${k.code}`, `${label}: two categories use classification code ${k.code}. Each category in a shared start keeps its own classification.`, { kind: 'startGroup', id: sg.id });
        }
        seen.set(k.code, cat.id);
      }
    }
  }
  const byRaceTime = new Map<string, string[]>();
  for (const sg of config.startGroups) {
    if (!sg.startTime) continue;
    const k = `${sg.raceId}@${sg.startTime}`;
    byRaceTime.set(k, [...(byRaceTime.get(k) ?? []), sg.name || 'Unnamed']);
  }
  for (const [k, names] of byRaceTime) {
    if (names.length > 1) {
      const raceId = k.split('@')[0];
      add('warning', `race.${raceId}.same-start.${k}`, `${names.length} start groups start at the same time in the same race: ${names.map((n) => `“${n}”`).join(', ')}.`, { kind: 'race', id: raceId });
    }
  }

  // Categories
  const codesByRace = new Map<string, Map<string, string>>();
  for (const cat of active) {
    const t = { kind: 'category', id: cat.id } as const;
    const name = cat.name.trim() || 'Unnamed category';
    const race = raceById.get(cat.raceId);
    if (!cat.name.trim()) add('error', `cat.${cat.id}.name`, 'A category needs a name.', t);
    if (!race) add('error', `cat.${cat.id}.race`, `${name} belongs to a race that no longer exists.`, t);
    if (cat.needsReview) add('error', `cat.${cat.id}.review`, `${name}: ${cat.reviewReason || 'review inherited settings.'}`, t);
    if (cat.displayGroupId && !dgIds.has(cat.displayGroupId)) add('error', `cat.${cat.id}.dg`, `${name} points to a display group that no longer exists.`, t);

    if (!cat.timingCode.trim()) add('error', `cat.${cat.id}.code`, `${name} needs a short timing code.`, t);
    else {
      const codes = codesByRace.get(cat.raceId) ?? new Map<string, string>();
      const dupe = codes.get(cat.timingCode.trim().toUpperCase());
      if (dupe) add('error', `cat.${cat.id}.code-dupe`, `${name} uses timing code ${cat.timingCode}, already used by ${dupe} in this race.`, t);
      codes.set(cat.timingCode.trim().toUpperCase(), name);
      codesByRace.set(cat.raceId, codes);
    }

    if (!cat.startGroupId) add('error', `cat.${cat.id}.sg`, `${name} is not in a start group, so it has no start time.`, t);
    else {
      const sg = sgById.get(cat.startGroupId);
      if (!sg) add('error', `cat.${cat.id}.sg-missing`, `${name} points to a start group that no longer exists.`, t);
      else if (sg.raceId !== cat.raceId) add('error', `cat.${cat.id}.sg-race`, `${name} is in a start group from a different race.`, t);
      else if (cat.cap !== null && sg.fieldLimit !== null && cat.cap > sg.fieldLimit) {
        add('warning', `cat.${cat.id}.cap-over-field`, `${name}: category cap ${cat.cap} is higher than the start group's field limit ${sg.fieldLimit}, so it can never be reached.`, t);
      }
    }

    const filled = cat.classifications.filter((k) => k.code.trim());
    if (filled.length === 0) add('error', `cat.${cat.id}.class`, `${name} needs a classification code for the timer.`, t);
    if (filled.length > 1 && !cat.dualScoringApproved) {
      add('error', `cat.${cat.id}.dual`, `${name} has ${filled.length} classifications. Dual scoring must be explicitly approved.`, t);
    }

    if (cat.length.kind === 'unset') add('error', `cat.${cat.id}.length`, `${name} needs a race length (distance, laps, or duration).`, t);
    else if (race?.discipline === 'road_race' && cat.length.kind === 'duration') {
      add('warning', `cat.${cat.id}.length-kind`, `${name} is a road race measured by time, which is unusual.`, t);
    } else if (race?.discipline === 'time_trial' && cat.length.kind !== 'distance') {
      add('warning', `cat.${cat.id}.length-kind`, `${name} is a time trial; set its distance.`, t);
    }

    const paths = cat.eligibility.paths;
    if (paths.length === 0) add('warning', `cat.${cat.id}.open`, `${name} has no eligibility rules, so every rider qualifies.`, t);
    paths.forEach((p, i) => {
      const pl = paths.length > 1 ? ` (path ${i + 1})` : '';
      if (p.minAge !== null && p.maxAge !== null && p.minAge > p.maxAge) add('error', `cat.${cat.id}.age.${p.id}`, `${name}${pl}: minimum age is above maximum age.`, t);
      if (p.licenseTypes.length === 0) add('error', `cat.${cat.id}.lictype.${p.id}`, `${name}${pl}: no license type is allowed.`, t);
      if (!p.collegiateRequired && p.collegiateDivisions.length > 0) add('warning', `cat.${cat.id}.coll.${p.id}`, `${name}${pl}: collegiate divisions are set but collegiate eligibility is not required.`, t);
      const empty = p.licenseCategories.length === 0 && p.minAge === null && p.maxAge === null && p.genderClass === 'any' && !p.collegiateRequired && p.licenseTypes.length === 2;
      if (empty) add('warning', `cat.${cat.id}.empty-path.${p.id}`, `${name}${pl}: this eligibility path has no conditions, so every rider qualifies.`, t);
    });

    const { opensAt, closesAt } = cat.registration;
    if (!opensAt || !closesAt) add('warning', `cat.${cat.id}.window`, `${name} has no registration ${!opensAt ? 'opening' : 'closing'} time.`, t);
    if (opensAt && closesAt && opensAt >= closesAt) add('error', `cat.${cat.id}.window-order`, `${name}: registration closes before it opens.`, t);
    const sg = cat.startGroupId ? sgById.get(cat.startGroupId) : undefined;
    const day = race ? dayById.get(race.dayId) : undefined;
    if (closesAt && sg?.startTime && day && closesAt > `${day.date}T${sg.startTime}`) {
      add('warning', `cat.${cat.id}.window-late`, `${name}: registration closes after the race starts.`, t);
    }
    for (const pc of cat.pricing.priceChanges) {
      if (day && pc.effectiveFrom > day.date) add('warning', `cat.${cat.id}.price-late.${pc.effectiveFrom}`, `${name}: a price change on ${pc.effectiveFrom} is after race day.`, t);
    }

    if (cat.cap !== null) {
      const used = distinctRiders(entries, [cat.id]).size;
      if (cat.cap < used) add('error', `cat.${cat.id}.below-entries`, `${name}: cap ${cat.cap} is below the ${used} riders already entered.`, t);
    }

    if (cat.addendum && (!cat.addendum.title.trim() || !cat.addendum.text.trim())) add('error', `cat.${cat.id}.addendum`, `${name}: the waiver addendum needs a title and text.`, t);
    if (cat.bibRange) {
      if (cat.bibRange.first > cat.bibRange.last) add('error', `cat.${cat.id}.bib-range`, `${name}: bib range starts at ${cat.bibRange.first}, after it ends at ${cat.bibRange.last}.`, t);
      const overlap = active.find((o) => o.id !== cat.id && o.bibRange && o.bibRange.first <= cat.bibRange!.last && cat.bibRange!.first <= o.bibRange.last);
      if (overlap && cat.id < overlap.id) add('warning', `cat.${cat.id}.bib-overlap`, `${name}: bib range overlaps ${overlap.name || 'another category'}. Riders in both share one pool of numbers.`, t);
    }
    for (const q of cat.questions ?? []) {
      if (!q.label.trim()) add('error', `cat.${cat.id}.q-label.${q.id}`, `${name}: a rider question has no wording.`, t);
      if (q.options.length === 1) add('warning', `cat.${cat.id}.q-one-option.${q.id}`, `${name}: question "${q.label}" has only one answer to choose.`, t);
    }
  }

  for (const rate of config.registration.riderRates ?? []) {
    if (new Set(rate.racePrices.map((p) => p.raceId)).size !== rate.racePrices.length) add('error', 'event.rider-rate-duplicate', 'A rider rate repeats a race price.', { kind: 'event' });
    if (rate.racePrices.some((p) => !raceById.has(p.raceId))) {
      add('warning', 'event.rider-rate-reference', 'A rider price references a missing race and is ignored.', { kind: 'event' });
    }
  }
  // Registration settings: bundles, rider policies
  for (const b of config.registration.bundles) {
    const t = { kind: 'event' } as const;
    const label = b.name || 'Unnamed bundle';
    if (!b.name.trim()) add('error', `bundle.${b.id}.name`, 'A bundle needs a name.', t);
    if (new Set(b.raceIds).size < 2) add('error', `bundle.${b.id}.races`, `${label} must include at least two different races.`, t);
    if (b.raceIds.some((id) => !raceById.has(id))) add('error', `bundle.${b.id}.race-missing`, `${label} includes a race that no longer exists.`, t);
    for (const [index, combination] of (b.categoryCombinations ?? []).entries()) {
      const races = new Set(combination.map((id) => active.find((category) => category.id === id)?.raceId));
      if (combination.length !== b.raceIds.length || races.size !== combination.length || b.raceIds.some((id) => !races.has(id))) {
        add('error', `bundle.${b.id}.combination.${index}`, `${label} category combination ${index + 1} must contain one category from every included race.`, t);
      }
    }
    if (b.priceCents === null && b.discountCents === 0) add('warning', `bundle.${b.id}.zero`, `${label} has no discount, so riders gain nothing from it.`, t);
  }
  if (!config.registration.waiverText.trim()) add('warning', 'event.waiver', 'No waiver text is set, so riders will see an empty waiver step.', { kind: 'event' });
  const refundDays = config.registration.refundRules?.tiers.map((t) => t.daysBefore) ?? [];
  if (new Set(refundDays).size !== refundDays.length) add('error', 'event.refund-steps', 'Two refund steps have the same number of days. Give each step a different deadline.', { kind: 'event' });
  if (!config.registration.refundRules && !config.registration.refundPolicy.trim()) add('warning', 'event.refund', 'No refund policy is set. Riders should see it before they pay.', { kind: 'event' });

  // Capacity pools
  for (const pool of config.capacityPools) {
    const t = { kind: 'pool', id: pool.id } as const;
    const label = pool.name || 'Unnamed capacity pool';
    const members = poolCategoryIds(config, pool.id);
    if (!pool.name.trim()) add('error', `pool.${pool.id}.name`, 'A capacity pool needs a name.', t);
    if (members.length < 2) add('warning', `pool.${pool.id}.members`, `${label} covers ${members.length === 0 ? 'no categories' : 'only one category'}. A shared limit needs at least two.`, t);
    const caps = members.map((id) => active.find((c) => c.id === id)?.cap ?? null);
    if (members.length > 0 && caps.every((c) => c !== null)) {
      const sum = (caps as number[]).reduce((a, b) => a + b, 0);
      if (pool.limit >= sum) add('warning', `pool.${pool.id}.never-binds`, `${label}: limit ${pool.limit} is not below the combined category caps (${sum}), so it never applies.`, t);
    }
    const used = distinctRiders(entries, members).size;
    if (pool.limit < used) add('error', `pool.${pool.id}.below-entries`, `${label}: limit ${pool.limit} is below the ${used} riders already entered.`, t);
  }

  return issues;
}

export function countIssues(issues: readonly Issue[]): { errors: number; warnings: number } {
  return { errors: issues.filter((i) => i.level === 'error').length, warnings: issues.filter((i) => i.level === 'warning').length };
}
