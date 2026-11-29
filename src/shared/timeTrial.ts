import type { EventConfig } from './schema';

/**
 * Individual time-trial start times (product.md "Omnium and stage-race setup", owner decisions November 29, 2026).
 * Riders go one at a time. Each start group runs from its own first start time; within it, riders are ordered by the
 * category schedule, then by when they registered (earliest first). Each rider starts at the group's first start time
 * plus their position times the group's interval. Team time trials are not supported.
 */
export interface TimeTrialEntry {
  entryId: string;
  categoryId: string;
  /** When the order was placed, ISO 8601. */
  registeredAt: string;
}

/** Start time per entry as `HH:MM:SS`, for the entries in one time-trial race whose start group has a time and interval. */
export function timeTrialStartTimes(config: EventConfig, raceId: string, entries: readonly TimeTrialEntry[]): Map<string, string> {
  const times = new Map<string, string>();
  const race = config.races.find((r) => r.id === raceId);
  if (race?.discipline !== 'time_trial') return times;
  const categories = new Map(config.categories.map((c) => [c.id, c]));
  for (const group of config.startGroups.filter((g) => g.raceId === raceId)) {
    if (!group.startTime || !group.intervalSeconds) continue;
    const riders = entries
      .filter((e) => categories.get(e.categoryId)?.startGroupId === group.id)
      .sort((a, b) =>
        categories.get(a.categoryId)!.sortOrder - categories.get(b.categoryId)!.sortOrder ||
        a.registeredAt.localeCompare(b.registeredAt) ||
        (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0),
      );
    const [h, m] = group.startTime.split(':').map(Number);
    const first = (h * 60 + m) * 60;
    riders.forEach((e, i) => times.set(e.entryId, clock(first + i * group.intervalSeconds!)));
  }
  return times;
}

const clock = (seconds: number) =>
  [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
