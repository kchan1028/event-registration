import type { EventConfig } from './schema';

/**
 * Individual time-trial start times (product.md "Omnium and stage-race setup", owner decisions November 29, 2026).
 * Riders go one at a time. Within a start group, riders are ordered by the category schedule, then by when they
 * registered (earliest first), and spaced by the group's interval from its first start time. Team time trials are not supported.
 */
export interface TimeTrialEntry {
  entryId: string;
  categoryId: string;
  /** When the order was placed, ISO 8601. */
  registeredAt: string;
}

export interface TimeTrialSchedule {
  /** Start time per entry as `HH:MM:SS` on the race day. */
  times: Map<string, string>;
  /** Entries whose turn would fall after midnight: they get no time, so the organizer can move a start earlier. */
  pastMidnight: string[];
}

const DAY = 24 * 60 * 60;

/**
 * Start times for the entries in one time-trial race. One rider goes at a time across the whole race: start groups run
 * in start-time order. A group's configured start holds when it is later than the previous rider's start; otherwise its
 * riders follow on one interval (the previous group's) after that rider. Groups without a start time or interval are
 * left out.
 */
export function timeTrialStartTimes(
  config: EventConfig,
  raceId: string,
  entries: readonly TimeTrialEntry[],
  /** The organizer's own order per start group id: listed entries go first in this order, the rest follow by default. */
  manualOrder: ReadonlyMap<string, readonly string[]> = new Map(),
): TimeTrialSchedule {
  const schedule: TimeTrialSchedule = { times: new Map(), pastMidnight: [] };
  const race = config.races.find((r) => r.id === raceId);
  if (race?.discipline !== 'time_trial') return schedule;
  const categories = new Map(config.categories.map((c) => [c.id, c]));
  const groups = config.startGroups
    .filter((g) => g.raceId === raceId && g.startTime && g.intervalSeconds)
    .sort((a, b) => a.startTime!.localeCompare(b.startTime!) || (a.id < b.id ? -1 : 1));
  let lastStart: number | null = null;
  let lastInterval = 0;
  for (const group of groups) {
    const interval = group.intervalSeconds!;
    const placed = new Map((manualOrder.get(group.id) ?? []).map((id, i) => [id, i]));
    const rank = (e: TimeTrialEntry) => placed.get(e.entryId) ?? Number.MAX_SAFE_INTEGER;
    const riders = entries
      .filter((e) => categories.get(e.categoryId)?.startGroupId === group.id)
      .sort((a, b) =>
        rank(a) - rank(b) ||
        categories.get(a.categoryId)!.sortOrder - categories.get(b.categoryId)!.sortOrder ||
        Date.parse(a.registeredAt) - Date.parse(b.registeredAt) ||
        (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0),
      );
    const [h, m] = group.startTime!.split(':').map(Number);
    const configured = (h * 60 + m) * 60;
    let next: number = lastStart === null || configured > lastStart ? configured : lastStart + lastInterval;
    for (const e of riders) {
      if (next >= DAY) schedule.pastMidnight.push(e.entryId);
      else schedule.times.set(e.entryId, clock(next));
      lastStart = next;
      lastInterval = interval;
      next += interval;
    }
  }
  return schedule;
}

const clock = (seconds: number) =>
  [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
