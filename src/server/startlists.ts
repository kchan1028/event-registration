import { cancellationExportState, cancellationExportFilename, type CancellationExportState } from './cancellationClosure';
import { timeTrialStartTimes } from '../shared/timeTrial';
import { bibScopeKey } from '../shared/checkin';
import { newId } from '../shared/factory';
import { formatLength } from '../shared/format';
import type { EventConfig } from '../shared/schema';
import { diffRows, sortRows, toCsv, type StartListRow } from '../shared/startlist';
import type { Db } from './db';
import type { Identity } from './identity';
import type { Orders } from './orders';
import { eventLock, HttpError, type Repo } from './repo';

/** A name as a lowercase file-name part: letters and digits joined by hyphens, at most 40 characters. */
export function slug(name: string, fallback: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || fallback;
}

/**
 * Start lists per race from confirmed entries, with timestamped snapshots and a
 * sample CSV for the timer. Test entries are never exported (product.md 1a):
 * they live in their own table and are not orders, so they never appear here.
 */
export function createStartLists(db: Db, repo: Repo, orders: Orders, clock: () => Date, identity: Identity) {
  const nowIso = () => clock().toISOString();
  const NOT_PUBLISHED = 'Publish the event first. Start lists come from the published schedule.';

  function requireRace(config: EventConfig, raceId: string) {
    const race = config.races.find((r) => r.id === raceId);
    if (!race) throw new HttpError(404, 'That race is not part of the published schedule.');
    return race;
  }

  /** Everything the rows of any race need, read once per request: the published schedule, bib settings, confirmed orders, bibs, and check-ins. */
  async function load(eventId: string) {
    const { config, version } = await repo.getPublished(eventId, NOT_PUBLISHED);
    const settings = await repo.bibSettings(eventId);
    const bibs = await db.all<{ order_id: string; bib: number; scope: string }>(`SELECT order_id, bib, scope FROM bib_assignments WHERE event_id = $1 AND released_at IS NULL`, [eventId]);
    const checkIns = await db.all<{ order_id: string; day_id: string }>(`SELECT order_id, day_id FROM check_ins WHERE event_id = $1`, [eventId]);
    const confirmed = (await orders.listOrders(eventId)).filter((o) => o.status === 'confirmed');
    const riderKey = await identity.keyOf(eventId); // linked orders are one rider: same rider ID, bib, and check-in
    // Orders whose omnium nomination an organizer accepted in their latest review.
    const accepted = new Set((await db.all<{ order_id: string }>(
      `SELECT order_id FROM (
         SELECT DISTINCT ON (r.order_id) r.order_id, r.decision FROM omnium_nomination_reviews r JOIN orders o ON o.id = r.order_id
         WHERE o.event_id = $1 ORDER BY r.order_id, r.seq DESC
       ) latest WHERE decision = 'accepted'`,
      [eventId],
    )).map((r) => r.order_id));
    // The organizer's own time-trial start orders, per start group.
    const manualOrder = new Map((await db.all<{ start_group_id: string; entry_ids: string[] }>(
      `SELECT start_group_id, entry_ids FROM time_trial_start_orders WHERE event_id = $1`, [eventId],
    )).map((r) => [r.start_group_id, r.entry_ids]));
    return { config, version, settings, bibs, checkIns, confirmed, riderKey, accepted, manualOrder };
  }
  type Loaded = Awaited<ReturnType<typeof load>>;

  /** Current rows for one race: confirmed orders only; released or cancelled entries drop out. */
  function currentRows({ config, settings, bibs, checkIns, confirmed, riderKey, accepted, manualOrder }: Loaded, raceId: string): StartListRow[] {
    const race = requireRace(config, raceId);
    const day = config.days.find((d) => d.id === race.dayId);
    const scope = bibScopeKey(settings, race.dayId);
    const activeBibs = new Map(bibs.filter((r) => r.scope === scope).map((r) => [r.order_id, r.bib]));
    const checkedInIds = new Set(checkIns.filter((r) => r.day_id === race.dayId).map((r) => r.order_id));
    const rows: StartListRow[] = [];
    const categoryOf = new Map<string, string>();
    for (const o of confirmed) {
      for (const e of o.entries) {
        if (e.status !== 'confirmed') continue;
        const cat = config.categories.find((c) => c.id === e.categoryId);
        if (!cat || cat.raceId !== raceId) continue;
        const sg = config.startGroups.find((g) => g.id === cat.startGroupId);
        categoryOf.set(e.id, cat.id);
        rows.push({
          entryId: e.id,
          riderId: riderKey(o.id),
          raceId,
          raceName: race.name,
          raceDate: day?.date ?? '',
          startGroup: sg?.name ?? '',
          startGroupId: sg?.id ?? '',
          startTime: sg?.startTime ?? null,
          classificationCode: cat.classifications[0]?.code || cat.timingCode || '',
          categoryName: cat.name,
          raceLength: formatLength(cat.length),
          bib: activeBibs.get(riderKey(o.id)) ?? null,
          firstName: o.rider.firstName,
          lastName: o.rider.lastName,
          team: o.rider.team,
          licenseNumber: o.rider.licenseNumber ?? '',
          racingAge: o.rider.racingAge,
          competitionClass: o.rider.competitionClass ?? '',
          licenseStatus: e.licenseReviewed ? 'reviewed' : 'needs_review',
          checkedIn: checkedInIds.has(riderKey(o.id)),
          overallCode: accepted.has(o.id) && o.quote.bundle?.omnium?.categoryIds.includes(e.categoryId) ? o.quote.bundle.omnium.code : '',
        });
      }
    }
    // A time trial sends riders one at a time, so each row gets the rider's own start time instead of the group's.
    if (race.discipline === 'time_trial') {
      const registeredAt = new Map(confirmed.flatMap((o) => o.entries.map((e) => [e.id, o.createdAt] as const)));
      const { times, pastMidnight } = timeTrialStartTimes(config, raceId, rows.map((r) => ({ entryId: r.entryId, categoryId: categoryOf.get(r.entryId)!, registeredAt: registeredAt.get(r.entryId)! })), manualOrder);
      for (const r of rows) r.startTime = times.get(r.entryId) ?? null;
      // Rows in schedule order, riders past midnight last in their scheduled order, so the list shows the real order
      // even for riders without a time. Riders in a group without a time or interval follow in the usual order.
      const position = new Map([...times.keys(), ...pastMidnight].map((id, i) => [id, i]));
      const usual = sortRows(rows);
      return usual.sort((a, b) => (position.get(a.entryId) ?? Infinity) - (position.get(b.entryId) ?? Infinity) || usual.indexOf(a) - usual.indexOf(b));
    }
    return sortRows(rows);
  }

  type SnapRow = { id: string; version: number; published_version: number; rows_json: StartListRow[]; created_at: string };
  const snapRows = (eventId: string, raceId: string) =>
    db.all<SnapRow>(`SELECT id, version, published_version, rows_json, created_at FROM start_list_snapshots WHERE event_id = $1 AND race_id = $2 ORDER BY version`, [eventId, raceId]);

  function snapshotSummaries(snaps: SnapRow[]) {
    return snaps.map((s, i) => {
      const rows = s.rows_json;
      const prev = i > 0 ? snaps[i - 1].rows_json : null;
      return { version: s.version, createdAt: s.created_at, publishedVersion: s.published_version, riders: rows.length, changesFromPrevious: prev ? diffRows(prev, rows) : null };
    });
  }

  /** The race's current lock: the most recent one, pointing at the snapshot that was sent. */
  async function currentLock(eventId: string, raceId: string): Promise<{ snapshotVersion: number; lockedAt: string } | null> {
    const row = await db.get<{ snapshot_version: number; locked_at: string }>(
      `SELECT snapshot_version, locked_at FROM start_list_locks WHERE event_id = $1 AND race_id = $2 ORDER BY locked_at DESC, seq DESC LIMIT 1`,
      [eventId, raceId],
    );
    return row ? { snapshotVersion: row.snapshot_version, lockedAt: row.locked_at } : null;
  }

  return {
    /** Every race with its current rows, the latest snapshot, and what changed since it. */
    async overview(eventId: string) {
      const loaded = await load(eventId);
      const { config, version } = loaded;
      const races = [];
      for (const race of config.races) {
        const rows = currentRows(loaded, race.id);
        const snaps = await snapRows(eventId, race.id);
        const last = snaps.at(-1);
        const lock = await currentLock(eventId, race.id);
        const lockedSnap = lock ? snaps.find((s) => s.version === lock.snapshotVersion) : undefined;
        races.push({
          /** Locked list sent to the timer; later changes are revisions against it, never blocked. */
          lock,
          changesSinceLock: lockedSnap ? diffRows(lockedSnap.rows_json, rows) : null,
          raceId: race.id,
          raceName: race.name,
          /** An individual time trial: before the lock, its riders can be moved within their start group. */
          timeTrial: race.discipline === 'time_trial',
          date: config.days.find((d) => d.id === race.dayId)?.date ?? '',
          rows,
          snapshots: snapshotSummaries(snaps).reverse(),
          changesSinceLastSnapshot: last ? diffRows(last.rows_json, rows) : null,
        });
      }
      return {
        eventId,
        eventName: config.event.name,
        isDemo: config.event.isDemo,
        publishedVersion: version,
        races,
      };
    },

    /**
     * Saves the organizer's start order for one time-trial start group, before the race's start list is locked: the
     * listed confirmed entries go first in this order, and any entry not listed follows in the default order. Each entry
     * may appear once.
     */
    async setTimeTrialOrder(eventId: string, raceId: string, startGroupId: string, entryIds: string[], accountId: string, expectedOrder?: string[]) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const loaded = await load(eventId);
        const race = requireRace(loaded.config, raceId);
        if (race.discipline !== 'time_trial') throw new HttpError(409, 'Only a time trial has a rider-by-rider start order.');
        // Owner decision: the order can be changed before the start list is locked. After that, riders see the locked
        // times, so a new order would contradict what was sent.
        if (await currentLock(eventId, raceId)) throw new HttpError(409, 'This start list is locked, so the start order can no longer change. Riders have the locked times.');
        const group = loaded.config.startGroups.find((g) => g.id === startGroupId && g.raceId === raceId);
        if (!group) throw new HttpError(404, 'That start group is not in this race.');
        // Checked first: the order the organizer's screen showed (riders and positions) must still be the current one, so
        // a stale screen, including one with a rider who has since withdrawn or moved, gets 409 and reloads.
        // The order the organizer's screen showed must still be the current one, so a stale screen cannot undo someone
        // else's move.
        if (expectedOrder) {
          const now = currentRows(loaded, raceId).filter((r) => r.startGroupId === startGroupId).map((r) => r.entryId);
          if (now.join() !== expectedOrder.join()) throw new HttpError(409, 'The start order changed since you loaded it. The list has been reloaded; make your move again.');
        }
        if (new Set(entryIds).size !== entryIds.length) throw new HttpError(400, 'Each rider can appear once in the start order.');
        const inGroup = new Set(loaded.confirmed.flatMap((o) => o.entries)
          .filter((e) => e.status === 'confirmed' && loaded.config.categories.find((c) => c.id === e.categoryId)?.startGroupId === group.id)
          .map((e) => e.id));
        if (entryIds.some((id) => !inGroup.has(id))) throw new HttpError(400, 'The start order can list only confirmed riders in this start group.');
        await db.run(
          `INSERT INTO time_trial_start_orders (event_id, start_group_id, entry_ids, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (event_id, start_group_id) DO UPDATE SET entry_ids = EXCLUDED.entry_ids, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
          [eventId, startGroupId, JSON.stringify(entryIds), accountId, clock().toISOString()],
        );
        return currentRows({ ...loaded, manualOrder: new Map([...loaded.manualOrder, [startGroupId, entryIds]]) }, raceId);
      });
    },

    /**
     * Lock a race's start list: save a snapshot of the current list and record the lock against it. For a time trial,
     * each start group's order is also frozen as locked (owner decision: fixed after the first lock), so a rider who
     * registers later goes at the end of their group instead of moving ahead of riders who already have their times.
     */
    async lock(eventId: string, raceId: string, accountId: string) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const snap = await this.snapshot(eventId, raceId, null);
        const t = nowIso();
        const loaded = await load(eventId);
        if (requireRace(loaded.config, raceId).discipline === 'time_trial') {
          const byGroup = new Map<string, string[]>();
          for (const r of currentRows(loaded, raceId)) {
            if (!r.startGroupId) continue;
            byGroup.set(r.startGroupId, [...(byGroup.get(r.startGroupId) ?? []), r.entryId]);
          }
          for (const [startGroupId, entryIds] of byGroup) {
            await db.run(
              `INSERT INTO time_trial_start_orders (event_id, start_group_id, entry_ids, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (event_id, start_group_id) DO UPDATE SET entry_ids = EXCLUDED.entry_ids, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
              [eventId, startGroupId, JSON.stringify(entryIds), accountId, t],
            );
          }
        }
        await db.run(`INSERT INTO start_list_locks (id, event_id, race_id, snapshot_version, locked_at) VALUES ($1, $2, $3, $4, $5)`, [newId('lock'), eventId, raceId, snap.version, t]);
        return { ...snap, lockedAt: t };
      });
    },

    async snapshot(eventId: string, raceId: string, reassignmentId: string | null) {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        const loaded = await load(eventId);
        const { version } = loaded;
        const rows = currentRows(loaded, raceId);
        const max = await db.get<{ v: number | null }>(`SELECT MAX(version) AS v FROM start_list_snapshots WHERE event_id = $1 AND race_id = $2`, [eventId, raceId]);
        const next = (max?.v ?? 0) + 1;
        await db.run(`INSERT INTO start_list_snapshots (id, event_id, race_id, version, published_version, rows_json, created_at, reassignment_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
          newId('sls'),
          eventId,
          raceId,
          next,
          version,
          JSON.stringify(rows),
          nowIso(),
          reassignmentId,
        ]);
        return { version: next, riders: rows.length };
      });
    },

    /** CSV for one race, current or a saved snapshot. All races in one file when raceId is "all". */
    async csv(eventId: string, raceId: string, snapshotVersion: number | null): Promise<{ filename: string; body: string; cancellation: CancellationExportState; historical: boolean }> {
      return db.transaction(async () => {
        await db.lock(eventLock(eventId));
        if (snapshotVersion !== null && raceId === 'all') throw new HttpError(400, 'Snapshots are saved per race. Download a race to get a snapshot.');
        const published = await repo.getPublished(eventId, NOT_PUBLISHED);
        const cancellation = await cancellationExportState(db, eventId, published.config, raceId === 'all' ? undefined : raceId);
        const file = (filename: string, body: string) => ({ filename: cancellationExportFilename(filename, cancellation, snapshotVersion !== null), body, cancellation, historical: snapshotVersion !== null });
        if (snapshotVersion !== null) {
          const race = requireRace(published.config, raceId);
          const snap = (await snapRows(eventId, raceId)).find((s) => s.version === snapshotVersion);
          if (!snap) throw new HttpError(404, 'That snapshot does not exist.');
          return file(`${slug(race.name, 'race')}-v${snapshotVersion}-SAMPLE.csv`, toCsv(snap.rows_json));
        }
        const loaded = await load(eventId);
        if (raceId === 'all') {
          const rows = loaded.config.races.flatMap((r) => currentRows(loaded, r.id));
          return file(`${slug(loaded.config.event.name, 'race')}-all-races-SAMPLE.csv`, toCsv(rows));
        }
        const race = requireRace(loaded.config, raceId);
        return file(`${slug(race.name, 'race')}-current-SAMPLE.csv`, toCsv(currentRows(loaded, raceId)));
      });
    },
  };
}

export type StartLists = ReturnType<typeof createStartLists>;
