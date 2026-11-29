import { buildBerkeleyOmniumEvent } from './berkeleyOmnium';
import { blankPath, newCategory, newId } from './factory';
import type { Category, EligibilityPath, EventConfig, StartGroup } from './schema';

/**
 * Category presets (product.md "Reusable organizer templates"): reusable categories an organizer picks for a race,
 * then arranges into separate starts or one shared start. The starting library is the Berkeley Omnium example's
 * fields, labeled as such. A preset is a starting point, never approved federation eligibility: every category added
 * from one is marked for review, which blocks publishing until an organizer confirms it.
 */
export const PRESET_SOURCE = { label: 'Berkeley Omnium example', season: 2026 } as const;

export interface CategoryPreset {
  /** Stable within the library: the field's code without its race prefix, e.g. `M35-34`. */
  key: string;
  name: string;
  /** The heading it sits under in the example (Masters, Juniors, Women, ...). */
  group: string;
  eligibility: Omit<EligibilityPath, 'id'>[];
  guardianRequired: boolean;
}

let library: CategoryPreset[] | null = null;

/** The Berkeley example prefixes field codes with RR- (road race) or CR- (criterium); presets drop it. */
const withoutRacePrefix = (code: string) => code.replace(/^(RR|CR)-/i, '');

/**
 * The preset library. One preset per field name, so the same masters preset serves a road race and a criterium.
 * Each call returns its own copy, so nothing a caller changes reaches the library or another draft.
 */
export function categoryPresets(): CategoryPreset[] {
  if (library) return structuredClone(library);
  const { config } = buildBerkeleyOmniumEvent();
  const groupName = (id: string | null) => config.displayGroups.find((g) => g.id === id)?.name ?? 'Other';
  const byName = new Map<string, CategoryPreset>();
  for (const c of config.categories) {
    if (byName.has(c.name)) continue;
    byName.set(c.name, {
      key: withoutRacePrefix(c.timingCode),
      name: c.name,
      group: groupName(c.displayGroupId),
      eligibility: c.eligibility.paths.map(({ id: _id, ...path }) => path),
      guardianRequired: c.eligibility.guardianRequired,
    });
  }
  library = [...byName.values()];
  return structuredClone(library);
}

export type StartChoice = { kind: 'separate' } | { kind: 'shared'; name: string };

export interface PresetPreview {
  /** Presets that would be added. */
  added: CategoryPreset[];
  /** Presets left out because a category with the same name or code is already in this race. Never merged. */
  alreadyInRace: CategoryPreset[];
}

export function previewPresets(config: EventConfig, raceId: string, keys: readonly string[]): PresetPreview {
  if (!config.races.some((r) => r.id === raceId)) throw new Error('Choose a race in this event before adding presets.');
  const inRace = config.categories.filter((c) => c.raceId === raceId);
  const names = new Set(inRace.map((c) => c.name.trim().toLowerCase()));
  // Codes are compared without the example's race prefix, so `RR-M35-34` and the `M35-34` preset are the same field.
  const codes = new Set(inRace.map((c) => withoutRacePrefix(c.timingCode.trim()).toLowerCase()).filter(Boolean));
  const chosen = categoryPresets().filter((p) => keys.includes(p.key));
  const taken = (p: CategoryPreset) => names.has(p.name.toLowerCase()) || codes.has(p.key.toLowerCase());
  return { added: chosen.filter((p) => !taken(p)), alreadyInRace: chosen.filter(taken) };
}

export const PRESET_REVIEW_REASON =
  `Added from the ${PRESET_SOURCE.label} (${PRESET_SOURCE.season} season). Confirm eligibility, price, length, field limit and registration window for this event.`;

/**
 * Adds the chosen presets to a race. `separate` gives each category its own start; `shared` puts them in one new start
 * where each keeps its own classification, scored separately. Prices, limits, windows and start times are left unset.
 */
export function applyPresets(config: EventConfig, raceId: string, keys: readonly string[], start: StartChoice): { config: EventConfig; preview: PresetPreview } {
  const preview = previewPresets(config, raceId, keys);
  let displayGroups = config.displayGroups;
  const groupId = (name: string) => {
    const found = displayGroups.find((g) => g.name === name);
    if (found) return found.id;
    const created = { id: newId('dg'), name, sortOrder: displayGroups.length ? Math.max(...displayGroups.map((g) => g.sortOrder)) + 1 : 0 };
    displayGroups = [...displayGroups, created];
    return created.id;
  };
  const newStart = (name: string): StartGroup => ({ id: newId('sg'), raceId, name, startTime: null, stagingTime: null, fieldLimit: null });
  const shared = start.kind === 'shared' && preview.added.length > 0 ? newStart(start.name) : null;
  const startGroups = shared ? [...config.startGroups, shared] : [...config.startGroups];
  const categories: Category[] = [...config.categories];
  for (const p of preview.added) {
    const own = shared ?? newStart(p.name);
    if (!shared) startGroups.push(own);
    const base = newCategory({ ...config, categories }, raceId);
    categories.push({
      ...base,
      name: p.name,
      timingCode: p.key,
      displayGroupId: groupId(p.group),
      eligibility: { paths: p.eligibility.map((path) => ({ ...blankPath(), ...structuredClone(path) })), organizerReview: false, guardianRequired: p.guardianRequired },
      startGroupId: own.id,
      classifications: [{ code: p.key, label: p.name }],
      needsReview: true,
      reviewReason: PRESET_REVIEW_REASON,
    });
  }
  return { config: { ...config, displayGroups, startGroups, categories }, preview };
}
