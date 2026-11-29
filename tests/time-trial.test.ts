import { describe, expect, it } from 'vitest';
import { configFromTemplate, newCategory } from '../src/shared/factory';
import type { Category, EventConfig, StartGroup } from '../src/shared/schema';
import { timeTrialStartTimes } from '../src/shared/timeTrial';
import { validateConfig } from '../src/shared/validation';

// Individual time trials (owner decisions, November 29, 2026): category order then registration time, an interval per
// start group from 10 to 300 seconds, and every TT start group needs a first start time and an interval.

function ttEvent() {
  const config: EventConfig = configFromTemplate({ name: 'Friday TT', template: 'road_race', startDate: '2027-04-16', timeZone: 'America/Los_Angeles', venue: '' });
  const race = config.races[0];
  race.discipline = 'time_trial';
  // Fixed ids, so the order of two groups set to the same time is known (ties go by id).
  const juniors: StartGroup = { id: 'sg-a-juniors', raceId: race.id, name: 'Juniors', startTime: '09:00', stagingTime: null, fieldLimit: null, intervalSeconds: 30 };
  const seniors: StartGroup = { id: 'sg-b-seniors', raceId: race.id, name: 'Seniors', startTime: '10:00', stagingTime: null, fieldLimit: null, intervalSeconds: 60 };
  config.startGroups.push(juniors, seniors);
  const cat = (name: string, sortOrder: number, startGroupId: string) => {
    const c: Category = { ...newCategory(config, race.id), name, sortOrder, startGroupId, timingCode: name.toUpperCase(), length: { kind: 'distance', distance: 10, unit: 'mi', laps: null, partialFinalLap: false } };
    config.categories.push(c);
    return c;
  };
  return { config, race, juniors, seniors, j1: cat('J15', 0, juniors.id), j2: cat('J17', 1, juniors.id), elite: cat('E3', 2, seniors.id) };
}

describe('time-trial start times', () => {
  it('orders by category schedule, then registration time, and spaces riders by the group interval', () => {
    const { config, race, j1, j2, elite } = ttEvent();
    const { times } = timeTrialStartTimes(config, race.id, [
      { entryId: 'e-j17-early', categoryId: j2.id, registeredAt: '2027-03-01T10:00:00Z' },
      { entryId: 'e-j15-late', categoryId: j1.id, registeredAt: '2027-03-05T10:00:00Z' },
      { entryId: 'e-j15-early', categoryId: j1.id, registeredAt: '2027-03-02T10:00:00Z' },
      { entryId: 'e-elite-2', categoryId: elite.id, registeredAt: '2027-03-04T10:00:00Z' },
      { entryId: 'e-elite-1', categoryId: elite.id, registeredAt: '2027-03-03T10:00:00Z' },
    ]);
    // J15 before J17 by schedule order, earliest registration first; 30 seconds apart from 09:00.
    expect(times.get('e-j15-early')).toBe('09:00:00');
    expect(times.get('e-j15-late')).toBe('09:00:30');
    expect(times.get('e-j17-early')).toBe('09:01:00');
    // The seniors' group runs from its own first start, 60 seconds apart.
    expect(times.get('e-elite-1')).toBe('10:00:00');
    expect(times.get('e-elite-2')).toBe('10:01:00');
  });

  it('compares registration instants, runs overlapping groups one rider at a time, and gives no time past midnight', () => {
    const { config, race, juniors, seniors, j1, elite } = ttEvent();
    // The same instant written two ways sorts as equal; the earlier instant wins even when written with an offset.
    const order = timeTrialStartTimes(config, race.id, [
      { entryId: 'later', categoryId: j1.id, registeredAt: '2027-03-01T10:00:00.500Z' },
      { entryId: 'earlier', categoryId: j1.id, registeredAt: '2027-03-01T02:00:00-08:00' },
    ]).times;
    expect([order.get('earlier'), order.get('later')]).toEqual(['09:00:00', '09:00:30']);

    // Both groups set to 09:00: the seniors follow on one juniors' interval after the juniors' last rider.
    seniors.startTime = '09:00';
    const both = timeTrialStartTimes(config, race.id, [
      { entryId: 'j-a', categoryId: j1.id, registeredAt: '2027-03-01T10:00:00Z' },
      { entryId: 'j-b', categoryId: j1.id, registeredAt: '2027-03-02T10:00:00Z' },
      { entryId: 's-a', categoryId: elite.id, registeredAt: '2027-03-01T10:00:00Z' },
    ]).times;
    expect(new Set(both.values()).size).toBe(3);
    expect(both.get('s-a')).toBe('09:01:00');
    // A later configured start holds when the previous group has finished: no needless delay.
    seniors.startTime = '09:02';
    expect(timeTrialStartTimes(config, race.id, [
      { entryId: 'j-a', categoryId: j1.id, registeredAt: '2027-03-01T10:00:00Z' },
      { entryId: 's-a', categoryId: elite.id, registeredAt: '2027-03-01T10:00:00Z' },
    ]).times.get('s-a')).toBe('09:02:00');

    // A group starting at 23:59 with a 60-second interval: the second rider would go after midnight and gets no time.
    juniors.startTime = '23:59';
    juniors.intervalSeconds = 60;
    seniors.startTime = '23:00';
    const late = timeTrialStartTimes(config, race.id, [
      { entryId: 'first', categoryId: j1.id, registeredAt: '2027-03-01T10:00:00Z' },
      { entryId: 'second', categoryId: j1.id, registeredAt: '2027-03-02T10:00:00Z' },
    ]);
    expect(late.times.get('first')).toBe('23:59:00');
    expect(late.times.has('second')).toBe(false);
    expect(late.pastMidnight).toEqual(['second']);
  });

  it('puts riders the organizer placed first, in that order, and the rest after by the default rule', () => {
    const { config, race, juniors, j1, j2 } = ttEvent();
    const entries = [
      { entryId: 'a', categoryId: j1.id, registeredAt: '2027-03-01T10:00:00Z' },
      { entryId: 'b', categoryId: j1.id, registeredAt: '2027-03-02T10:00:00Z' },
      { entryId: 'c', categoryId: j2.id, registeredAt: '2027-03-03T10:00:00Z' },
    ];
    // The organizer placed c then a; b was never placed, so it follows them.
    const { times } = timeTrialStartTimes(config, race.id, entries, new Map([[juniors.id, ['c', 'a', 'gone']]]));
    expect([times.get('c'), times.get('a'), times.get('b')]).toEqual(['09:00:00', '09:00:30', '09:01:00']);
  });

  it('gives no times outside a time trial or for a group without an interval', () => {
    const { config, race, juniors, j1 } = ttEvent();
    const entries = [{ entryId: 'e1', categoryId: j1.id, registeredAt: '2027-03-01T10:00:00Z' }];
    juniors.intervalSeconds = null;
    expect(timeTrialStartTimes(config, race.id, entries).times.size).toBe(0);
    juniors.intervalSeconds = 30;
    race.discipline = 'road_race';
    expect(timeTrialStartTimes(config, race.id, entries).times.size).toBe(0);
  });

  it('blocks publishing a TT start group without an interval, and warns about a TT category without a distance', () => {
    const { config, juniors, j2 } = ttEvent();
    juniors.intervalSeconds = null;
    j2.length = { kind: 'duration', minutes: 20, plusLaps: null };
    const issues = validateConfig(config, []);
    expect(issues.find((i) => i.key === `sg.${juniors.id}.interval`)?.level).toBe('error');
    expect(issues.find((i) => i.key === `cat.${j2.id}.length-kind`)?.level).toBe('warning');
  });
});
